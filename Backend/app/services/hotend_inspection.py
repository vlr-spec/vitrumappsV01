"""Transactional read/write service for the ``hotend.*`` Hourly Inspection schema.

Reads and writes strictly against existing DB-developer-created tables:
- ``hotend.shift_reports``
- ``hotend.hourly_reports``
- ``hotend.hourly_cavities``
- ``hotend.hourly_defects``
- ``hotend.machine_cavity_config``

Master lookups use existing read-only master tables (no master inserts or fake IDs):
- ``hpr.employee_master``
- ``hpr.defect_master``
- ``production.machine_master``
- ``production.bottle_master``
"""

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, time as dtime, timezone
from decimal import Decimal, InvalidOperation
import logging
import re
import threading
import time
from typing import Any, Optional

from fastapi import HTTPException, status
from sqlalchemy import BigInteger, DateTime, Integer, MetaData, String, Table, Time, and_, func, inspect, or_, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.auth import AuthUser
from app.models.employee import EmployeeMaster
from app.models.machine import MachineMaster
from app.models.product import BottleMaster
from app.models.push_notification import (
    HotendHourlyCavity,
    HotendHourlyDefect,
    HotendHourlyReport,
    HotendMachineCavityConfig,
    HotendShiftReport,
)
from app.models.quality import DefectMaster
from app.schemas.push_notification import (
    HourlyHotEndLoadResponse,
    HourlyHotEndRangeEntryResponse,
    HourlyHotEndRangeResponse,
    HourlyHotEndRangeShiftStaffResponse,
    HourlyHotEndSaveRequest,
    HourlyHotEndSaveResponse,
    HourlyHotEndShiftStaffResponse,
    HourlyHotEndSlotEntryResponse,
    QualityHourlyChangeoverItemResponse,
    QualityHourlyChangeoverSaveRequest,
    QualityHourlyChangeoverSaveResponse,
    QualityHourlyHotEndHydrateEntry,
    QualityHourlyHotEndHydrateResponse,
    QualityHourlyHotEndHydrateStaff,
    QualityHourlyHotEndPriorMouldItem,
    QualityHourlyHotEndSaveRequest,
    QualityHourlyHotEndSaveResponse,
)
from app.services.hotend_realtime import (
    get_seq_snapshot,
    next_slot_seq,
    publish_hourly_hotend_update,
)
from app.services.hotend_slots import (
    IST_TZ,
    canonical_ui_slot_key,
    format_ist_time_hhmm,
    format_ui_slot,
    parse_ist_time_input,
    parse_ui_slot,
    shift_for_slot_order,
)

logger = logging.getLogger(__name__)

_CAVITY_ALIASES: dict[str, str] = {
    "F": "F",
    "FRONT": "F",
    "M": "M",
    "MIDDLE": "M",
    "R": "R",
    "REAR": "R",
}

_SHIFT_RE = re.compile(r"^(?:shift\s*)?([123])\b", re.IGNORECASE)

_STAFF_ROLES: tuple[tuple[str, str, str], ...] = (
    ("production_shift_incharge", "production_shift_incharge_id", "Production Shift Incharge"),
    ("qa_executive", "qa_executive_id", "Q.A. Executive"),
    ("hot_end_checker", "hot_end_checker_id", "Hot End Checker"),
    ("machine_operator", "machine_operator_id", "Machine Operator"),
)

MISSING_STAFF_ERROR_MSG = (
    "Staff names are missing. Select all four staff "
    "(Production Shift Incharge, Q.A. Executive, Hot End Checker, Machine Operator) from the list."
)

_MAX_WEIGHT = Decimal("99999999.99")
_MASTER_CACHE_TTL_SEC = 60.0
_CACHE_LOCK = threading.Lock()
_MACHINE_LIMITS_CACHE: dict[str, tuple[float, dict[int, tuple[int, set[str]]]]] = {}
_DEFECTS_CACHE: dict[str, tuple[float, dict[str, int]]] = {}
_EMPLOYEES_CACHE: dict[str, tuple[float, tuple[dict[str, str], dict[str, str], dict[str, str], set[str], dict[str, str]]]] = {}
_CHANGEOVER_TABLE_CACHE: dict[str, Optional[Table]] = {}


def _cache_bind_key(db: Session) -> str:
    bind = db.get_bind()
    url = getattr(bind, "url", None)
    return str(url) if url is not None else str(id(bind))


def invalidate_hotend_master_cache(kind: Optional[str] = None) -> None:
    """Clear short-TTL master caches (all buckets or ``'defects'`` / ``'machines'`` / ``'employees'``)."""
    with _CACHE_LOCK:
        if kind in (None, "machines"):
            _MACHINE_LIMITS_CACHE.clear()
        if kind in (None, "defects"):
            _DEFECTS_CACHE.clear()
        if kind in (None, "employees"):
            _EMPLOYEES_CACHE.clear()
        if kind is None:
            _CHANGEOVER_TABLE_CACHE.clear()


@dataclass(frozen=True)
class _CleanCavityRow:
    section_no: int
    cavity_position: str
    mould_no: Optional[str]
    weight: Optional[Decimal]
    defect_ids: tuple[int, ...]
    remark: Optional[str]


def _parse_shift_no(raw_shift: int | str) -> int:
    if isinstance(raw_shift, bool):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Shift must be 1, 2, or 3.",
        )
    if isinstance(raw_shift, int):
        if raw_shift in (1, 2, 3):
            return raw_shift
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Shift must be 1, 2, or 3.",
        )
    cleaned = str(raw_shift or "").strip()
    m = _SHIFT_RE.match(cleaned)
    if not m:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid shift '{raw_shift}'. Expected 1, 2, or 3.",
        )
    return int(m.group(1))


def _normalize_cavity_code(raw_cavity: str, section_no: int) -> str:
    code = _CAVITY_ALIASES.get(str(raw_cavity or "").strip().upper())
    if not code:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid cavity '{raw_cavity}' for Section {section_no}.",
        )
    return code


def _parse_optional_weight(raw_weight: Optional[str], section_no: int, cavity_code: str) -> Optional[Decimal]:
    cleaned = str(raw_weight or "").strip()
    if not cleaned:
        return None
    try:
        value = Decimal(cleaned)
    except InvalidOperation as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Weight for Section {section_no} Cavity {cavity_code} must be greater than 0 or blank.",
        ) from exc
    if not value.is_finite() or value <= Decimal("0"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Weight for Section {section_no} Cavity {cavity_code} must be greater than 0 or blank.",
        )
    if value > _MAX_WEIGHT:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Weight for Section {section_no} Cavity {cavity_code} exceeds maximum allowed value.",
        )
    return value


def _format_weight(value: Optional[Decimal]) -> str:
    if value is None:
        return ""
    text = f"{value:f}"
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text


def _load_employees_lookup(
    db: Session,
    *,
    force_refresh: bool = False,
) -> tuple[dict[str, str], dict[str, str], dict[str, str], set[str], dict[str, str]]:
    cache_key = _cache_bind_key(db)
    now = time.monotonic()
    if not force_refresh:
        with _CACHE_LOCK:
            cached = _EMPLOYEES_CACHE.get(cache_key)
            if cached and cached[0] > now:
                return cached[1]

    employees = db.query(
        EmployeeMaster.employee_id,
        EmployeeMaster.employee_name,
        EmployeeMaster.is_active,
    ).all()
    active_by_id: dict[str, str] = {}
    active_by_id_ci: dict[str, str] = {}
    active_by_name_ci: dict[str, str] = {}
    all_ids: set[str] = set()
    name_by_id: dict[str, str] = {}

    for raw_emp_id, raw_emp_name, is_active in employees:
        emp_id = (raw_emp_id or "").strip()
        if not emp_id:
            continue
        all_ids.add(emp_id)
        emp_name_clean = raw_emp_name or ""
        name_by_id[emp_id] = emp_name_clean
        if is_active:
            active_by_id[emp_id] = emp_id
            active_by_id_ci[emp_id.lower()] = emp_id
            emp_name = emp_name_clean.strip().lower()
            if emp_name and emp_name not in active_by_name_ci:
                active_by_name_ci[emp_name] = emp_id

    bundle = (active_by_id, active_by_id_ci, active_by_name_ci, all_ids, name_by_id)
    with _CACHE_LOCK:
        _EMPLOYEES_CACHE[cache_key] = (now + _MASTER_CACHE_TTL_SEC, bundle)
    return bundle


def _resolve_shift_staff(db: Session, body: Any, allow_missing: bool = False) -> tuple[dict[str, str], dict[str, str]]:
    active_by_id, active_by_id_ci, active_by_name_ci, all_ids, name_by_id = _load_employees_lookup(db)
    staff_src = getattr(body, "staff", None)

    resolved: dict[str, Optional[str]] = {}
    missing_labels: list[str] = []
    refreshed_on_miss = False

    def _find_emp_id(raw_id: str, raw_name: str) -> Optional[str]:
        if raw_id:
            return active_by_id.get(raw_id) or active_by_id_ci.get(raw_id.lower())
        return (
            active_by_name_ci.get(raw_name.lower())
            or active_by_id.get(raw_name)
            or active_by_id_ci.get(raw_name.lower())
        )

    for name_field, id_field, label in _STAFF_ROLES:
        raw_id = ((getattr(body, id_field, None) or (getattr(staff_src, id_field, None) if staff_src else None)) or "").strip()
        raw_name = ((getattr(body, name_field, None) or (getattr(staff_src, name_field, None) if staff_src else None)) or "").strip()

        if not raw_id and not raw_name:
            resolved[name_field] = None
            missing_labels.append(label)
            continue

        matched_emp_id = _find_emp_id(raw_id, raw_name)
        if matched_emp_id is None and not refreshed_on_miss:
            active_by_id, active_by_id_ci, active_by_name_ci, all_ids, name_by_id = _load_employees_lookup(
                db, force_refresh=True
            )
            refreshed_on_miss = True
            matched_emp_id = _find_emp_id(raw_id, raw_name)

        if matched_emp_id is None:
            if raw_id:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Unknown or inactive {label} ID '{raw_id}'. Select staff from the list.",
                )
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unknown or inactive {label} '{raw_name}'. Select staff from the list.",
            )
        resolved[name_field] = matched_emp_id

    if missing_labels:
        if settings.REQUIRE_ALL_STAFF and not allow_missing:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"All four staff roles are required. Missing: {', '.join(missing_labels)}.",
            )
        unassigned_id = (settings.UNASSIGNED_EMPLOYEE_ID or "").strip()
        if not unassigned_id or unassigned_id not in all_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=MISSING_STAFF_ERROR_MSG,
            )
        for field_name, emp_id in list(resolved.items()):
            if emp_id is None:
                resolved[field_name] = unassigned_id

    unassigned_id = (settings.UNASSIGNED_EMPLOYEE_ID or "").strip()
    display_names: dict[str, str] = {}
    ids_out: dict[str, str] = {}
    for k, v in resolved.items():
        emp_id = str(v)
        ids_out[k] = emp_id
        display_names[k] = "" if (unassigned_id and emp_id == unassigned_id) else name_by_id.get(emp_id, emp_id)

    return ids_out, display_names


def _load_defect_name_map(db: Session, *, force_refresh: bool = False) -> dict[str, int]:
    cache_key = _cache_bind_key(db)
    now = time.monotonic()
    if not force_refresh:
        with _CACHE_LOCK:
            cached = _DEFECTS_CACHE.get(cache_key)
            if cached and cached[0] > now:
                return cached[1]

    defect_rows = db.query(DefectMaster).filter(DefectMaster.is_active == True).all()  # noqa: E712
    by_name_ci: dict[str, int] = {}
    for defect in defect_rows:
        cleaned = (defect.defect_name or "").strip().lower()
        if cleaned and cleaned not in by_name_ci:
            by_name_ci[cleaned] = int(defect.defect_id)

    with _CACHE_LOCK:
        _DEFECTS_CACHE[cache_key] = (now + _MASTER_CACHE_TTL_SEC, by_name_ci)
    return by_name_ci


def _resolve_defects(db: Session, requested_names: list[str]) -> dict[str, int]:
    if not requested_names:
        return {}

    by_name_ci = _load_defect_name_map(db)
    missing = [name for name in requested_names if name.strip().lower() not in by_name_ci]
    if missing:
        by_name_ci = _load_defect_name_map(db, force_refresh=True)

    unknown: list[str] = []
    mapping: dict[str, int] = {}
    for name in requested_names:
        defect_id = by_name_ci.get(name.strip().lower())
        if defect_id is None:
            unknown.append(name)
        else:
            mapping[name] = defect_id

    if unknown:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unknown defect name(s): {', '.join(unknown)}",
        )
    return mapping


def _load_machine_limits(db: Session, machine_no: int) -> tuple[int, set[str]]:
    cache_key = _cache_bind_key(db)
    now = time.monotonic()
    with _CACHE_LOCK:
        cached = _MACHINE_LIMITS_CACHE.get(cache_key)
        if cached and cached[0] > now and machine_no in cached[1]:
            return cached[1][machine_no]

    machine = db.query(MachineMaster).filter(MachineMaster.machine_no == machine_no).first()
    if machine is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Machine {machine_no} was not found in machine master.",
        )

    cavity_rows = (
        db.query(HotendMachineCavityConfig)
        .filter(
            HotendMachineCavityConfig.machine_no == machine_no,
            HotendMachineCavityConfig.is_active == True,  # noqa: E712
        )
        .all()
    )
    allowed_cavities = {
        (row.cavity_position or "").strip().upper()
        for row in cavity_rows
        if (row.cavity_position or "").strip()
    }
    if not allowed_cavities:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"No active cavity configuration found for Machine {machine_no}.",
        )
    limits = (int(machine.max_section), allowed_cavities)
    with _CACHE_LOCK:
        existing = _MACHINE_LIMITS_CACHE.get(cache_key)
        bucket = dict(existing[1]) if (existing and existing[0] > now) else {}
        bucket[machine_no] = limits
        _MACHINE_LIMITS_CACHE[cache_key] = (now + _MASTER_CACHE_TTL_SEC, bucket)
    return limits


@dataclass(frozen=True)
class _SlotCommitResult:
    saved_rows: int
    date_iso: str
    machine_no: int
    shift_no: int
    ui_slot_key: str
    canonical_range_label: str
    slot_order: int
    seq: int
    updated_at: str
    rows_out: list[dict[str, Any]]
    changed_keys: dict[str, bool]
    staff_display: dict[str, str]
    product_name: str
    elapsed_ms: float


def _execute_slot_save_transaction(
    db: Session,
    *,
    machine_no: int,
    inspection_date: date,
    shift_raw: int | str,
    hour_slot_raw: str,
    product_raw: Optional[str],
    rows_payload: list[Any],
    staff_source: Any,
    user: AuthUser,
    client_id: Optional[str] = None,
) -> _SlotCommitResult:
    """Validate and persist one Hourly Hotend Inspection slot in a single DB transaction."""
    started = time.perf_counter()
    shift_no = _parse_shift_no(shift_raw)
    try:
        parsed_slot = parse_ui_slot(hour_slot_raw, inspection_date)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    max_section, allowed_cavities = _load_machine_limits(db, machine_no)

    staged_rows: list[tuple[int, str, Optional[str], Optional[Decimal], list[str], Optional[str]]] = []
    unique_defect_names: list[str] = []
    seen_defects: set[str] = set()

    for row in rows_payload:
        if row.section < 1 or row.section > max_section:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Section {row.section} is out of range (1..{max_section}) for Machine {machine_no}.",
            )
        cavity_code = _normalize_cavity_code(row.cavity, row.section)
        if cavity_code not in allowed_cavities:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Cavity '{cavity_code}' is not configured for Machine {machine_no}.",
            )
        weight_val = _parse_optional_weight(row.weight, row.section, cavity_code)
        touched_flag = getattr(row, "mould_touched", None)
        cleaned_mould = (row.mould or "").strip()
        if touched_flag is True:
            mould_val = cleaned_mould  # preserve "" for explicit clear vs None for untouched carry-forward
        elif touched_flag is False:
            mould_val = None
        else:
            mould_val = cleaned_mould or None
        remark_val = (row.remark or "").strip() or None
        defect_names = row.normalized_defects()
        for name in defect_names:
            if name not in seen_defects:
                seen_defects.add(name)
                unique_defect_names.append(name)
        staged_rows.append((row.section, cavity_code, mould_val, weight_val, defect_names, remark_val))

    defect_id_by_name = _resolve_defects(db, unique_defect_names)
    resolved_staff, staff_display = _resolve_shift_staff(db, staff_source)

    populated_by_key: dict[tuple[int, str], _CleanCavityRow] = {}
    populated_names_by_key: dict[tuple[int, str], list[str]] = {}
    for section_no, cavity_code, mould_val, weight_val, defect_names, remark_val in staged_rows:
        if mould_val is None and weight_val is None and remark_val is None and not defect_names:
            continue
        defect_ids = tuple(dict.fromkeys(defect_id_by_name[name] for name in defect_names))
        populated_by_key[(section_no, cavity_code)] = _CleanCavityRow(
            section_no=section_no,
            cavity_position=cavity_code,
            mould_no=mould_val,
            weight=weight_val,
            defect_ids=defect_ids,
            remark=remark_val,
        )
        populated_names_by_key[(section_no, cavity_code)] = defect_names

    product_name = (product_raw or "").strip() or None
    bottle_id: Optional[int] = None
    if product_name:
        bottle = (
            db.query(BottleMaster)
            .filter(func.lower(func.trim(BottleMaster.bottle_name)) == product_name.lower())
            .first()
        )
        if bottle is not None:
            bottle_id = int(bottle.bottle_id)

    try:
        shift_report = (
            db.query(HotendShiftReport)
            .filter(
                HotendShiftReport.machine_no == machine_no,
                HotendShiftReport.production_date == inspection_date,
                HotendShiftReport.shift_no == shift_no,
            )
            .first()
        )
        if shift_report is None:
            shift_report = HotendShiftReport(
                machine_no=machine_no,
                production_date=inspection_date,
                shift_no=shift_no,
                production_shift_incharge=resolved_staff["production_shift_incharge"],
                qa_executive=resolved_staff["qa_executive"],
                hotend_checker=resolved_staff["hot_end_checker"],
                machine_operator=resolved_staff["machine_operator"],
                report_status="DRAFT",
            )
            db.add(shift_report)
            db.flush()
        else:
            shift_report.production_shift_incharge = resolved_staff["production_shift_incharge"]
            shift_report.qa_executive = resolved_staff["qa_executive"]
            shift_report.hotend_checker = resolved_staff["hot_end_checker"]
            shift_report.machine_operator = resolved_staff["machine_operator"]

        hourly_report = (
            db.query(HotendHourlyReport)
            .filter(
                HotendHourlyReport.shift_report_id == shift_report.shift_report_id,
                HotendHourlyReport.slot_order == parsed_slot.slot_order,
                HotendHourlyReport.changeover_seq == parsed_slot.changeover_seq,
            )
            .first()
        )
        if hourly_report is None:
            hourly_report = HotendHourlyReport(
                shift_report_id=shift_report.shift_report_id,
                slot_order=parsed_slot.slot_order,
                slot_start_time=parsed_slot.slot_start_time,
                changeover_seq=parsed_slot.changeover_seq,
                job_id=None,
                bottle_id=bottle_id,
                product_name=product_name,
            )
            db.add(hourly_report)
            db.flush()
        else:
            hourly_report.slot_start_time = parsed_slot.slot_start_time
            hourly_report.bottle_id = bottle_id
            hourly_report.product_name = product_name

        existing_cavities = {
            (cav.section_no, cav.cavity_position): cav
            for cav in db.query(HotendHourlyCavity)
            .filter(HotendHourlyCavity.hourly_report_id == hourly_report.hourly_report_id)
            .all()
        }
        previous_slot_moulds = {
            key: cav.mould_no
            for key, cav in existing_cavities.items()
            if cav.mould_no is not None
        }
        prior_mould_by_key: dict[tuple[int, str], str] = {}
        touched_keys = [key for key, clean in populated_by_key.items() if clean.mould_no is not None]
        if touched_keys:
            prior_rows = (
                db.query(
                    HotendHourlyCavity.section_no,
                    HotendHourlyCavity.cavity_position,
                    HotendHourlyCavity.mould_no,
                )
                .join(HotendHourlyReport, HotendHourlyCavity.hourly_report_id == HotendHourlyReport.hourly_report_id)
                .join(HotendShiftReport, HotendHourlyReport.shift_report_id == HotendShiftReport.shift_report_id)
                .filter(
                    HotendShiftReport.machine_no == machine_no,
                    HotendHourlyCavity.mould_no.isnot(None),
                    or_(
                        HotendShiftReport.production_date < inspection_date,
                        and_(
                            HotendShiftReport.production_date == inspection_date,
                            or_(
                                HotendHourlyReport.slot_order < parsed_slot.slot_order,
                                and_(
                                    HotendHourlyReport.slot_order == parsed_slot.slot_order,
                                    HotendHourlyReport.changeover_seq < parsed_slot.changeover_seq,
                                ),
                            ),
                        ),
                    ),
                )
                .order_by(
                    HotendShiftReport.production_date.desc(),
                    HotendHourlyReport.slot_order.desc(),
                    HotendHourlyReport.changeover_seq.desc(),
                )
                .all()
            )
            for p_sec, p_cav, p_mould in prior_rows:
                pk = (int(p_sec), str(p_cav))
                if pk not in prior_mould_by_key:
                    prior_mould_by_key[pk] = p_mould or ""
        existing_cavity_ids = [int(cav.hourly_cavity_id) for cav in existing_cavities.values()]

        existing_defects_by_cavity: dict[int, dict[int, HotendHourlyDefect]] = defaultdict(dict)
        if existing_cavity_ids:
            for hdef in (
                db.query(HotendHourlyDefect)
                .filter(HotendHourlyDefect.hourly_cavity_id.in_(existing_cavity_ids))
                .all()
            ):
                existing_defects_by_cavity[int(hdef.hourly_cavity_id)][int(hdef.defect_id)] = hdef

        cleared_cavity_ids = [
            int(cav.hourly_cavity_id)
            for key, cav in existing_cavities.items()
            if key not in populated_by_key
        ]
        if cleared_cavity_ids:
            db.query(HotendHourlyDefect).filter(
                HotendHourlyDefect.hourly_cavity_id.in_(cleared_cavity_ids)
            ).delete(synchronize_session=False)
            db.query(HotendHourlyCavity).filter(
                HotendHourlyCavity.hourly_cavity_id.in_(cleared_cavity_ids)
            ).delete(synchronize_session=False)

        pending_new_cavities: list[tuple[HotendHourlyCavity, tuple[int, ...]]] = []
        target_defects_for_existing: list[tuple[int, tuple[int, ...]]] = []

        for key, clean in populated_by_key.items():
            existing_cav = existing_cavities.get(key)
            if existing_cav is None:
                cav = HotendHourlyCavity(
                    hourly_report_id=hourly_report.hourly_report_id,
                    section_no=clean.section_no,
                    cavity_position=clean.cavity_position,
                    mould_no=clean.mould_no,
                    weight=clean.weight,
                    remark=clean.remark,
                )
                db.add(cav)
                pending_new_cavities.append((cav, clean.defect_ids))
            else:
                existing_cav.mould_no = clean.mould_no
                existing_cav.weight = clean.weight
                existing_cav.remark = clean.remark
                target_defects_for_existing.append((int(existing_cav.hourly_cavity_id), clean.defect_ids))

        if pending_new_cavities:
            db.flush()

        defect_pk_ids_to_delete: list[int] = []
        for cavity_id, target_ids in target_defects_for_existing:
            current_map = existing_defects_by_cavity.get(cavity_id, {})
            target_set = set(target_ids)
            for existing_defect_id, defect_row in current_map.items():
                if existing_defect_id not in target_set:
                    defect_pk_ids_to_delete.append(int(defect_row.hourly_defect_id))
            for did in target_ids:
                if did not in current_map:
                    db.add(HotendHourlyDefect(hourly_cavity_id=cavity_id, defect_id=did))

        if defect_pk_ids_to_delete:
            db.query(HotendHourlyDefect).filter(
                HotendHourlyDefect.hourly_defect_id.in_(defect_pk_ids_to_delete)
            ).delete(synchronize_session=False)

        for new_cav, target_ids in pending_new_cavities:
            for did in target_ids:
                db.add(HotendHourlyDefect(hourly_cavity_id=new_cav.hourly_cavity_id, defect_id=did))

        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.exception(
            "[HourlySave] failed for user=%s machine=%s date=%s shift=%s slot=%s",
            user.employee_id,
            machine_no,
            inspection_date,
            shift_no,
            hour_slot_raw,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to save hourly hotend inspection: {exc}",
        ) from exc

    date_iso = inspection_date.isoformat()
    ui_slot_key = canonical_ui_slot_key(
        parsed_slot.slot_order,
        parsed_slot.slot_start_time,
        parsed_slot.changeover_seq,
    )
    seq = next_slot_seq(date_iso, machine_no, ui_slot_key)
    updated_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    rows_out = [
        {
            "section": clean.section_no,
            "cavity": clean.cavity_position,
            "mould": clean.mould_no or "",
            "mouldTouched": clean.mould_no is not None,
            "weight": _format_weight(clean.weight),
            "defects": populated_names_by_key.get((clean.section_no, clean.cavity_position), []),
            "remark": clean.remark or "",
        }
        for _, clean in sorted(populated_by_key.items(), key=lambda kv: (kv[0][0], kv[0][1]))
    ]
    changed_keys: dict[str, bool] = {}
    for key, clean in populated_by_key.items():
        if clean.mould_no is None:
            continue
        prev_val = previous_slot_moulds.get(key)
        if prev_val is None:
            prev_val = prior_mould_by_key.get(key, "")
        if clean.mould_no != (prev_val or ""):
            changed_keys[f"{clean.section_no}-{clean.cavity_position}"] = True
    staff_camel = {
        "productionShiftIncharge": staff_display["production_shift_incharge"],
        "qaExecutive": staff_display["qa_executive"],
        "hotEndChecker": staff_display["hot_end_checker"],
        "machineOperator": staff_display["machine_operator"],
    }
    publish_hourly_hotend_update(
        date_iso=date_iso,
        machine_id=machine_no,
        hour_slot=ui_slot_key,
        seq=seq,
        client_id=client_id,
        updated_at=updated_at,
        payload={
            "shift": shift_no,
            "product": product_name or "",
            "staff": staff_camel,
            "rows": rows_out,
            "changedKeys": changed_keys,
        },
    )

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    logger.info(
        "[HourlySave] user=%s machine=%s date=%s shift=%s slot=%s(order=%s) received=%d saved_rows=%d seq=%d elapsed_ms=%.1f",
        user.employee_id,
        machine_no,
        inspection_date,
        shift_no,
        parsed_slot.canonical_label,
        parsed_slot.slot_order,
        len(rows_payload),
        len(populated_by_key),
        seq,
        elapsed_ms,
    )
    return _SlotCommitResult(
        saved_rows=len(populated_by_key),
        date_iso=date_iso,
        machine_no=machine_no,
        shift_no=shift_no,
        ui_slot_key=ui_slot_key,
        canonical_range_label=parsed_slot.canonical_label,
        slot_order=parsed_slot.slot_order,
        seq=seq,
        updated_at=updated_at,
        rows_out=rows_out,
        changed_keys=changed_keys,
        staff_display=staff_camel,
        product_name=product_name or "",
        elapsed_ms=elapsed_ms,
    )


def save_hourly_hot_end_to_hotend(
    db: Session,
    body: HourlyHotEndSaveRequest,
    user: AuthUser,
) -> HourlyHotEndSaveResponse:
    """Validate and persist one Hourly Hotend Inspection slot in a single transaction."""
    res = _execute_slot_save_transaction(
        db,
        machine_no=body.machine_no,
        inspection_date=body.date,
        shift_raw=body.shift,
        hour_slot_raw=body.hour_slot,
        product_raw=body.product,
        rows_payload=body.rows,
        staff_source=body,
        user=user,
    )
    notification_warning = "notifications paused" if not settings.ENABLE_PUSH_NOTIFICATIONS else None
    msg = (
        f"Saved {res.saved_rows} rows (notifications paused)"
        if not settings.ENABLE_PUSH_NOTIFICATIONS
        else f"Saved {res.saved_rows} rows"
    )
    return HourlyHotEndSaveResponse(
        ok=True,
        saved_rows=res.saved_rows,
        alerted_defects_count=0,
        notified_users_count=0,
        notified_users=[],
        unreachable_recipients=[],
        used_fallback=False,
        notification_failed=False,
        notification_warning=notification_warning,
        staff_saved=True,
        staff_warning=None,
        message=msg,
    )


def upsert_quality_hourly_hotend_slot(
    db: Session,
    body: QualityHourlyHotEndSaveRequest,
    user: AuthUser,
) -> QualityHourlyHotEndSaveResponse:
    """Transactional upsert for ``PUT /api/quality/hourly-hotend`` + live broadcast."""
    res = _execute_slot_save_transaction(
        db,
        machine_no=body.machine_no,
        inspection_date=body.report_date,
        shift_raw=body.shift,
        hour_slot_raw=body.hour_slot,
        product_raw=body.product,
        rows_payload=body.rows,
        staff_source=body,
        user=user,
        client_id=body.client_id,
    )
    return QualityHourlyHotEndSaveResponse(
        ok=True,
        saved_rows=res.saved_rows,
        date=body.report_date,
        machineId=body.machine_no,
        hourSlot=res.ui_slot_key,
        seq=res.seq,
        updatedAt=res.updated_at,
        changedKeys=res.changed_keys,
        message=f"Saved {res.saved_rows} rows",
    )


def _load_hotend_range_batched(
    db: Session,
    from_date: date,
    to_date: date,
    machine_no: Optional[int] = None,
) -> tuple[list[HourlyHotEndRangeEntryResponse], list[HourlyHotEndRangeShiftStaffResponse]]:
    started = time.perf_counter()
    shift_query = db.query(HotendShiftReport).filter(
        HotendShiftReport.production_date >= from_date,
        HotendShiftReport.production_date <= to_date,
    )
    if machine_no is not None:
        shift_query = shift_query.filter(HotendShiftReport.machine_no == machine_no)

    shift_reports = shift_query.order_by(
        HotendShiftReport.production_date.asc(),
        HotendShiftReport.machine_no.asc(),
        HotendShiftReport.shift_no.asc(),
    ).all()

    if not shift_reports:
        logger.info(
            "[HourlyLoadRange] from=%s to=%s machine=%s shifts=0 entries=0 elapsed_ms=%.1f",
            from_date,
            to_date,
            machine_no,
            (time.perf_counter() - started) * 1000.0,
        )
        return [], []

    shift_by_id = {int(sr.shift_report_id): sr for sr in shift_reports}
    staff_emp_ids: set[str] = set()
    for sr in shift_reports:
        for attr in (
            "production_shift_incharge",
            "qa_executive",
            "hotend_checker",
            "machine_operator",
        ):
            val = (getattr(sr, attr) or "").strip()
            if val:
                staff_emp_ids.add(val)

    emp_name_by_id: dict[str, str] = {}
    if staff_emp_ids:
        for emp_id, emp_name in (
            db.query(EmployeeMaster.employee_id, EmployeeMaster.employee_name)
            .filter(EmployeeMaster.employee_id.in_(staff_emp_ids))
            .all()
        ):
            emp_name_by_id[(emp_id or "").strip()] = emp_name or ""

    unassigned_id = (settings.UNASSIGNED_EMPLOYEE_ID or "").strip()

    def _display_staff(emp_id: str) -> str:
        cleaned = (emp_id or "").strip()
        if not cleaned or (unassigned_id and cleaned == unassigned_id):
            return ""
        return emp_name_by_id.get(cleaned, cleaned)

    shift_staff_out = [
        HourlyHotEndRangeShiftStaffResponse(
            date=sr.production_date,
            machine_no=sr.machine_no,
            shift=sr.shift_no,
            production_shift_incharge=_display_staff(sr.production_shift_incharge),
            qa_executive=_display_staff(sr.qa_executive),
            hot_end_checker=_display_staff(sr.hotend_checker),
            machine_operator=_display_staff(sr.machine_operator),
        )
        for sr in shift_reports
    ]

    hourly_reports = (
        db.query(HotendHourlyReport)
        .filter(HotendHourlyReport.shift_report_id.in_(list(shift_by_id.keys())))
        .all()
    )
    if not hourly_reports:
        logger.info(
            "[HourlyLoadRange] from=%s to=%s machine=%s shifts=%d entries=0 elapsed_ms=%.1f",
            from_date,
            to_date,
            machine_no,
            len(shift_reports),
            (time.perf_counter() - started) * 1000.0,
        )
        return [], shift_staff_out

    hourly_by_id = {int(hr.hourly_report_id): hr for hr in hourly_reports}
    cavities = (
        db.query(HotendHourlyCavity)
        .filter(HotendHourlyCavity.hourly_report_id.in_(list(hourly_by_id.keys())))
        .all()
    )
    if not cavities:
        logger.info(
            "[HourlyLoadRange] from=%s to=%s machine=%s shifts=%d entries=0 elapsed_ms=%.1f",
            from_date,
            to_date,
            machine_no,
            len(shift_reports),
            (time.perf_counter() - started) * 1000.0,
        )
        return [], shift_staff_out

    cavity_ids = [int(c.hourly_cavity_id) for c in cavities]
    defects_by_cavity_id: dict[int, list[str]] = defaultdict(list)
    defect_rows = (
        db.query(HotendHourlyDefect.hourly_cavity_id, DefectMaster.defect_name)
        .join(DefectMaster, HotendHourlyDefect.defect_id == DefectMaster.defect_id)
        .filter(HotendHourlyDefect.hourly_cavity_id.in_(cavity_ids))
        .order_by(DefectMaster.defect_sr.asc(), HotendHourlyDefect.hourly_defect_id.asc())
        .all()
    )
    for cav_id, defect_name in defect_rows:
        if defect_name:
            defects_by_cavity_id[int(cav_id)].append(defect_name)

    def _entry_sort_key(cav: HotendHourlyCavity) -> tuple:
        hr = hourly_by_id[int(cav.hourly_report_id)]
        sr = shift_by_id[int(hr.shift_report_id)]
        return (
            sr.production_date,
            sr.machine_no,
            hr.slot_order,
            hr.changeover_seq,
            cav.section_no,
            cav.cavity_position,
        )

    entries_out: list[HourlyHotEndRangeEntryResponse] = []
    for cav in sorted(cavities, key=_entry_sort_key):
        hr = hourly_by_id[int(cav.hourly_report_id)]
        sr = shift_by_id[int(hr.shift_report_id)]
        entries_out.append(
            HourlyHotEndRangeEntryResponse(
                date=sr.production_date,
                machine_no=sr.machine_no,
                hour_slot=format_ui_slot(hr.slot_order, hr.slot_start_time, hr.changeover_seq),
                shift=str(sr.shift_no),
                section=cav.section_no,
                cavity=cav.cavity_position,
                mould=cav.mould_no or "",
                weight=_format_weight(cav.weight),
                defects=defects_by_cavity_id.get(int(cav.hourly_cavity_id), []),
                remark=cav.remark or "",
            )
        )

    logger.info(
        "[HourlyLoadRange] from=%s to=%s machine=%s shifts=%d entries=%d elapsed_ms=%.1f",
        from_date,
        to_date,
        machine_no,
        len(shift_reports),
        len(entries_out),
        (time.perf_counter() - started) * 1000.0,
    )
    return entries_out, shift_staff_out


def load_hourly_hot_end_range(
    db: Session,
    from_date: date,
    to_date: date,
) -> HourlyHotEndRangeResponse:
    entries, shift_staff = _load_hotend_range_batched(db, from_date, to_date, machine_no=None)
    return HourlyHotEndRangeResponse(
        from_date=from_date,
        to_date=to_date,
        entries=entries,
        shift_staff=shift_staff,
    )


def load_hourly_hot_end_single(
    db: Session,
    inspection_date: date,
    machine_no: int,
) -> HourlyHotEndLoadResponse:
    range_entries, range_staff = _load_hotend_range_batched(
        db,
        inspection_date,
        inspection_date,
        machine_no=machine_no,
    )
    return HourlyHotEndLoadResponse(
        date=inspection_date,
        machine_no=machine_no,
        entries=[
            HourlyHotEndSlotEntryResponse(
                hour_slot=item.hour_slot,
                shift=item.shift,
                section=item.section,
                cavity=item.cavity,
                mould=item.mould,
                weight=item.weight,
                defects=item.defects,
                remark=item.remark,
            )
            for item in range_entries
        ],
        shift_staff=[
            HourlyHotEndShiftStaffResponse(
                shift=item.shift,
                production_shift_incharge=item.production_shift_incharge,
                qa_executive=item.qa_executive,
                hot_end_checker=item.hot_end_checker,
                machine_operator=item.machine_operator,
            )
            for item in range_staff
        ],
    )


def _get_job_changeovers_table(db: Session) -> Optional[Table]:
    """Reflect existing ``hotend.job_changeovers`` without modifying any DB schema."""
    bind = db.get_bind()
    cache_key = _cache_bind_key(db)
    with _CACHE_LOCK:
        if cache_key in _CHANGEOVER_TABLE_CACHE:
            return _CHANGEOVER_TABLE_CACHE[cache_key]

    schema = settings.hotend_schema or None
    insp = inspect(bind)
    if not insp.has_table("job_changeovers", schema=schema):
        with _CACHE_LOCK:
            _CHANGEOVER_TABLE_CACHE[cache_key] = None
        return None

    table = Table("job_changeovers", MetaData(), autoload_with=bind, schema=schema)
    with _CACHE_LOCK:
        _CHANGEOVER_TABLE_CACHE[cache_key] = table
    return table


def _pick_col(table: Table, candidates: tuple[str, ...]):
    cols_ci = {c.name.lower(): c for c in table.columns}
    for name in candidates:
        col = cols_ci.get(name.lower())
        if col is not None:
            return col
    return None


def _coerce_time_for_col(col: Any, hhmm: str, t_val: dtime, dt_val: datetime) -> Any:
    if isinstance(col.type, DateTime):
        return dt_val
    if isinstance(col.type, Time):
        return t_val
    if isinstance(col.type, String) and col.type.length and len(hhmm) > col.type.length:
        return hhmm[: col.type.length]
    return hhmm


def _truncate_for_col(col: Any, value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    if isinstance(col.type, String) and col.type.length and len(value) > col.type.length:
        return value[: col.type.length]
    return value


def _load_hotend_changeovers_batched(
    db: Session,
    dates: list[date],
    shift_reports: list[HotendShiftReport],
) -> list[QualityHourlyChangeoverItemResponse]:
    table = _get_job_changeovers_table(db)
    if table is None or not dates:
        return []

    c_date = _pick_col(table, ("production_date", "report_date", "changeover_date", "inspection_date", "date"))
    c_machine = _pick_col(table, ("machine_no", "machine_id", "machine"))
    c_shift_rep = _pick_col(table, ("shift_report_id",))
    c_shift_no = _pick_col(table, ("shift_no", "shift"))
    c_end = _pick_col(table, ("end_job_time", "end_time", "job_end_time"))
    c_new_job = _pick_col(
        table,
        ("new_job", "new_job_bottle", "new_product", "new_product_name", "product_name", "bottle_name", "to_product"),
    )
    c_bottle_id = _pick_col(table, ("bottle_id", "new_bottle_id"))
    c_mould = _pick_col(table, ("mould_set_no", "mould_set", "mold_set_no"))
    c_start = _pick_col(table, ("start_time", "new_job_start_time", "job_start_time", "start_job_time"))
    c_product = _pick_col(
        table,
        ("product", "old_product", "current_product", "previous_product", "old_product_name", "from_product"),
    )
    c_active_job = _pick_col(table, ("active_job_id", "job_id", "job_code"))

    shift_by_id = {int(sr.shift_report_id): sr for sr in shift_reports}
    stmt = select(table)
    if c_date is not None:
        stmt = stmt.where(c_date.in_(dates))
    elif c_shift_rep is not None:
        if not shift_by_id:
            return []
        stmt = stmt.where(c_shift_rep.in_(list(shift_by_id.keys())))
    else:
        return []

    rows = db.execute(stmt).mappings().all()
    if not rows:
        return []

    bottle_ids: set[int] = set()
    if c_bottle_id is not None:
        for row in rows:
            bid = row.get(c_bottle_id.name)
            if isinstance(bid, int):
                bottle_ids.add(bid)
    bottle_name_by_id: dict[int, str] = {}
    if bottle_ids:
        for bid, bname in db.query(BottleMaster.bottle_id, BottleMaster.bottle_name).filter(
            BottleMaster.bottle_id.in_(list(bottle_ids))
        ).all():
            bottle_name_by_id[int(bid)] = bname or ""

    out: list[QualityHourlyChangeoverItemResponse] = []
    for row in rows:
        sr = shift_by_id.get(int(row[c_shift_rep.name])) if (c_shift_rep is not None and row.get(c_shift_rep.name) is not None) else None
        row_date = row.get(c_date.name) if c_date is not None else (sr.production_date if sr else None)
        if isinstance(row_date, datetime):
            row_date = row_date.date()
        row_machine = row.get(c_machine.name) if c_machine is not None else (sr.machine_no if sr else None)
        if row_date is None or row_machine is None:
            continue
        raw_shift = row.get(c_shift_no.name) if c_shift_no is not None else (sr.shift_no if sr else None)
        new_job_val = (row.get(c_new_job.name) if c_new_job is not None else None) or ""
        if not new_job_val and c_bottle_id is not None and row.get(c_bottle_id.name) is not None:
            new_job_val = bottle_name_by_id.get(int(row[c_bottle_id.name]), "")

        out.append(
            QualityHourlyChangeoverItemResponse(
                date=row_date,
                machineId=int(row_machine),
                shift=int(raw_shift) if raw_shift is not None else None,
                endJobTime=format_ist_time_hhmm(row.get(c_end.name) if c_end is not None else None),
                newJobBottle=str(new_job_val),
                mouldSetNo=str((row.get(c_mould.name) if c_mould is not None else None) or ""),
                newJobStartTime=format_ist_time_hhmm(row.get(c_start.name) if c_start is not None else None),
                activeJobId=str((row.get(c_active_job.name) if c_active_job is not None else None) or ""),
                product=str((row.get(c_product.name) if c_product is not None else None) or ""),
            )
        )
    return out


def hydrate_quality_hourly_hotend(
    db: Session,
    requested_dates: list[date],
) -> QualityHourlyHotEndHydrateResponse:
    """Single batched hydration across requested dates for entries, staff, changeovers & seq."""
    started = time.perf_counter()
    unique_dates = sorted(set(requested_dates))
    if not unique_dates:
        return QualityHourlyHotEndHydrateResponse(dates=[], entries=[], shiftStaff=[], changeovers=[], seqByKey={})

    shift_reports = (
        db.query(HotendShiftReport)
        .filter(HotendShiftReport.production_date.in_(unique_dates))
        .order_by(
            HotendShiftReport.production_date.asc(),
            HotendShiftReport.machine_no.asc(),
            HotendShiftReport.shift_no.asc(),
        )
        .all()
    )

    entries_out: list[QualityHourlyHotEndHydrateEntry] = []
    shift_staff_out: list[QualityHourlyHotEndHydrateStaff] = []

    if shift_reports:
        shift_by_id = {int(sr.shift_report_id): sr for sr in shift_reports}
        _, _, _, _, emp_name_by_id = _load_employees_lookup(db)
        unassigned_id = (settings.UNASSIGNED_EMPLOYEE_ID or "").strip()

        def _display_staff(emp_id: str) -> str:
            cleaned = (emp_id or "").strip()
            if not cleaned or (unassigned_id and cleaned == unassigned_id):
                return ""
            return emp_name_by_id.get(cleaned, cleaned)

        shift_staff_out = [
            QualityHourlyHotEndHydrateStaff(
                date=sr.production_date,
                machineId=sr.machine_no,
                shift=sr.shift_no,
                productionShiftIncharge=_display_staff(sr.production_shift_incharge),
                qaExecutive=_display_staff(sr.qa_executive),
                hotEndChecker=_display_staff(sr.hotend_checker),
                machineOperator=_display_staff(sr.machine_operator),
            )
            for sr in shift_reports
        ]

        hourly_reports = (
            db.query(HotendHourlyReport)
            .filter(HotendHourlyReport.shift_report_id.in_(list(shift_by_id.keys())))
            .all()
        )
        if hourly_reports:
            hourly_by_id = {int(hr.hourly_report_id): hr for hr in hourly_reports}
            cavities = (
                db.query(HotendHourlyCavity)
                .filter(HotendHourlyCavity.hourly_report_id.in_(list(hourly_by_id.keys())))
                .all()
            )
            if cavities:
                cavity_ids = [int(c.hourly_cavity_id) for c in cavities]
                defects_by_cavity_id: dict[int, list[str]] = defaultdict(list)
                defect_rows = (
                    db.query(HotendHourlyDefect.hourly_cavity_id, DefectMaster.defect_name)
                    .join(DefectMaster, HotendHourlyDefect.defect_id == DefectMaster.defect_id)
                    .filter(HotendHourlyDefect.hourly_cavity_id.in_(cavity_ids))
                    .order_by(DefectMaster.defect_sr.asc(), HotendHourlyDefect.hourly_defect_id.asc())
                    .all()
                )
                for cav_id, defect_name in defect_rows:
                    if defect_name:
                        defects_by_cavity_id[int(cav_id)].append(defect_name)

                def _sort_cav(cav: HotendHourlyCavity) -> tuple:
                    hr = hourly_by_id[int(cav.hourly_report_id)]
                    sr = shift_by_id[int(hr.shift_report_id)]
                    return (
                        sr.production_date,
                        sr.machine_no,
                        hr.slot_order,
                        hr.changeover_seq,
                        cav.section_no,
                        cav.cavity_position,
                    )

                for cav in sorted(cavities, key=_sort_cav):
                    hr = hourly_by_id[int(cav.hourly_report_id)]
                    sr = shift_by_id[int(hr.shift_report_id)]
                    entries_out.append(
                        QualityHourlyHotEndHydrateEntry(
                            date=sr.production_date,
                            machineId=sr.machine_no,
                            hourSlot=canonical_ui_slot_key(hr.slot_order, hr.slot_start_time, hr.changeover_seq),
                            shift=str(sr.shift_no),
                            section=cav.section_no,
                            cavity=cav.cavity_position,
                            mould=cav.mould_no or "",
                            mouldTouched=cav.mould_no is not None,
                            weight=_format_weight(cav.weight),
                            defects=defects_by_cavity_id.get(int(cav.hourly_cavity_id), []),
                            remark=cav.remark or "",
                            product=hr.product_name or "",
                        )
                    )

    prior_moulds_out: list[QualityHourlyHotEndPriorMouldItem] = []
    min_date = unique_dates[0]
    prior_cav_rows = (
        db.query(
            HotendShiftReport.production_date,
            HotendShiftReport.machine_no,
            HotendHourlyReport.slot_order,
            HotendHourlyReport.slot_start_time,
            HotendHourlyReport.changeover_seq,
            HotendHourlyCavity.section_no,
            HotendHourlyCavity.cavity_position,
            HotendHourlyCavity.mould_no,
        )
        .join(HotendHourlyReport, HotendHourlyCavity.hourly_report_id == HotendHourlyReport.hourly_report_id)
        .join(HotendShiftReport, HotendHourlyReport.shift_report_id == HotendShiftReport.shift_report_id)
        .filter(
            HotendShiftReport.production_date < min_date,
            HotendHourlyCavity.mould_no.isnot(None),
        )
        .order_by(
            HotendShiftReport.production_date.desc(),
            HotendHourlyReport.slot_order.desc(),
            HotendHourlyReport.changeover_seq.desc(),
        )
        .all()
    )
    seen_prior_keys: set[tuple[int, int, str]] = set()
    for p_date, p_machine, p_order, p_start, p_cseq, p_sec, p_cav, p_mould in prior_cav_rows:
        pk = (int(p_machine), int(p_sec), str(p_cav))
        if pk in seen_prior_keys:
            continue
        seen_prior_keys.add(pk)
        prior_moulds_out.append(
            QualityHourlyHotEndPriorMouldItem(
                date=p_date,
                machineId=int(p_machine),
                hourSlot=canonical_ui_slot_key(p_order, p_start, p_cseq),
                section=int(p_sec),
                cavity=str(p_cav),
                mould=p_mould or "",
                mouldTouched=True,
            )
        )

    changeovers_out = _load_hotend_changeovers_batched(db, unique_dates, shift_reports)
    date_isos = [d.isoformat() for d in unique_dates]
    seq_by_key = get_seq_snapshot(date_isos)

    logger.info(
        "[QualityHotendHydrate] dates=%s entries=%d prior_moulds=%d staff=%d changeovers=%d elapsed_ms=%.1f",
        date_isos,
        len(entries_out),
        len(prior_moulds_out),
        len(shift_staff_out),
        len(changeovers_out),
        (time.perf_counter() - started) * 1000.0,
    )
    return QualityHourlyHotEndHydrateResponse(
        dates=unique_dates,
        entries=entries_out,
        priorMoulds=prior_moulds_out,
        shiftStaff=shift_staff_out,
        changeovers=changeovers_out,
        seqByKey=seq_by_key,
    )


def upsert_quality_hourly_changeover(
    db: Session,
    body: QualityHourlyChangeoverSaveRequest,
    user: AuthUser,
) -> QualityHourlyChangeoverSaveResponse:
    """Persist one job changeover into existing ``hotend.job_changeovers`` and broadcast."""
    _load_machine_limits(db, body.machine_no)
    try:
        end_t, end_dt, end_hhmm = parse_ist_time_input(body.end_job_time, body.report_date)
        start_t, start_dt, start_hhmm = parse_ist_time_input(body.start_time, body.report_date)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    if start_dt <= end_dt:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Start Time must be after End Job time within the 7 AM - 6 AM production day.",
        )

    shift_no: int
    if body.shift is not None and str(body.shift).strip() != "":
        shift_no = _parse_shift_no(body.shift)
    else:
        parsed_end_slot = parse_ui_slot(f"{end_dt.hour % 12 or 12} {'PM' if end_dt.hour >= 12 else 'AM'}", body.report_date)
        shift_no = shift_for_slot_order(parsed_end_slot.slot_order)

    new_job_clean = body.new_job.strip()
    mould_set_clean = body.mould_set_no.strip()
    product_clean = (body.product or "").strip() or None
    active_job_clean = (body.active_job_id or "").strip() or None

    bottle_id: Optional[int] = None
    bottle = (
        db.query(BottleMaster)
        .filter(func.lower(func.trim(BottleMaster.bottle_name)) == new_job_clean.lower())
        .first()
    )
    if bottle is not None:
        bottle_id = int(bottle.bottle_id)

    table = _get_job_changeovers_table(db)
    if table is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="hotend.job_changeovers table is not available on this database connection.",
        )

    c_date = _pick_col(table, ("production_date", "report_date", "changeover_date", "inspection_date", "date"))
    c_machine = _pick_col(table, ("machine_no", "machine_id", "machine"))
    c_shift_rep = _pick_col(table, ("shift_report_id",))
    c_shift_no = _pick_col(table, ("shift_no", "shift"))
    c_end = _pick_col(table, ("end_job_time", "end_time", "job_end_time"))
    c_new_job = _pick_col(
        table,
        ("new_job", "new_job_bottle", "new_product", "new_product_name", "product_name", "bottle_name", "to_product"),
    )
    c_bottle_id = _pick_col(table, ("bottle_id", "new_bottle_id"))
    c_mould = _pick_col(table, ("mould_set_no", "mould_set", "mold_set_no"))
    c_start = _pick_col(table, ("start_time", "new_job_start_time", "job_start_time", "start_job_time"))
    c_product = _pick_col(
        table,
        ("product", "old_product", "current_product", "previous_product", "old_product_name", "from_product"),
    )
    c_active_job = _pick_col(table, ("active_job_id", "job_id", "job_code"))
    c_updated_by = _pick_col(table, ("updated_by",))
    c_created_by = _pick_col(table, ("created_by",))
    c_updated_at = _pick_col(table, ("updated_at",))
    c_created_at = _pick_col(table, ("created_at",))

    try:
        shift_report: Optional[HotendShiftReport] = None
        if c_shift_rep is not None:
            shift_report = (
                db.query(HotendShiftReport)
                .filter(
                    HotendShiftReport.machine_no == body.machine_no,
                    HotendShiftReport.production_date == body.report_date,
                    HotendShiftReport.shift_no == shift_no,
                )
                .first()
            )
            if shift_report is None:
                unassigned_id = (settings.UNASSIGNED_EMPLOYEE_ID or "").strip()
                fallback_emp = unassigned_id or user.employee_id
                shift_report = HotendShiftReport(
                    machine_no=body.machine_no,
                    production_date=body.report_date,
                    shift_no=shift_no,
                    production_shift_incharge=fallback_emp,
                    qa_executive=fallback_emp,
                    hotend_checker=fallback_emp,
                    machine_operator=fallback_emp,
                    report_status="DRAFT",
                )
                db.add(shift_report)
                db.flush()

        where_clauses = []
        if c_date is not None and c_machine is not None:
            where_clauses.extend([c_date == body.report_date, c_machine == body.machine_no])
        elif c_shift_rep is not None and shift_report is not None:
            where_clauses.append(c_shift_rep == shift_report.shift_report_id)
        else:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Unsupported hotend.job_changeovers key columns.",
            )

        existing = db.execute(select(table).where(and_(*where_clauses))).mappings().first()
        now_ist = datetime.now(IST_TZ)

        values: dict[str, Any] = {}
        if c_date is not None:
            values[c_date.name] = body.report_date
        if c_machine is not None:
            values[c_machine.name] = body.machine_no
        if c_shift_rep is not None and shift_report is not None:
            values[c_shift_rep.name] = shift_report.shift_report_id
        if c_shift_no is not None:
            values[c_shift_no.name] = shift_no
        if c_end is not None:
            values[c_end.name] = _coerce_time_for_col(c_end, end_hhmm, end_t, end_dt)
        if c_start is not None:
            values[c_start.name] = _coerce_time_for_col(c_start, start_hhmm, start_t, start_dt)
        if c_new_job is not None:
            values[c_new_job.name] = _truncate_for_col(c_new_job, new_job_clean)
        if c_bottle_id is not None and bottle_id is not None:
            values[c_bottle_id.name] = bottle_id
        if c_mould is not None:
            values[c_mould.name] = _truncate_for_col(c_mould, mould_set_clean)
        if c_product is not None and product_clean is not None:
            values[c_product.name] = _truncate_for_col(c_product, product_clean)
        if c_active_job is not None and active_job_clean is not None:
            if isinstance(c_active_job.type, (Integer, BigInteger)):
                if active_job_clean.isdigit():
                    values[c_active_job.name] = int(active_job_clean)
            else:
                values[c_active_job.name] = _truncate_for_col(c_active_job, active_job_clean)
        if c_updated_by is not None:
            values[c_updated_by.name] = _truncate_for_col(c_updated_by, user.employee_id)
        if c_updated_at is not None:
            values[c_updated_at.name] = now_ist

        if existing is not None:
            pk_cols = list(table.primary_key.columns)
            update_where = (
                [pk_col == existing[pk_col.name] for pk_col in pk_cols]
                if pk_cols
                else where_clauses
            )
            db.execute(table.update().where(and_(*update_where)).values(**values))
        else:
            if c_created_by is not None:
                values[c_created_by.name] = _truncate_for_col(c_created_by, user.employee_id)
            if c_created_at is not None:
                values[c_created_at.name] = now_ist
            db.execute(table.insert().values(**values))

        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.exception(
            "[ChangeoverSave] failed for user=%s machine=%s date=%s",
            user.employee_id,
            body.machine_no,
            body.report_date,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to save job changeover: {exc}",
        ) from exc

    date_iso = body.report_date.isoformat()
    seq = next_slot_seq(date_iso, body.machine_no, "__changeover__")
    updated_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    co_item = QualityHourlyChangeoverItemResponse(
        date=body.report_date,
        machineId=body.machine_no,
        shift=shift_no,
        endJobTime=end_hhmm,
        newJobBottle=new_job_clean,
        mouldSetNo=mould_set_clean,
        newJobStartTime=start_hhmm,
        activeJobId=active_job_clean or "",
        product=product_clean or "",
    )
    publish_hourly_hotend_update(
        date_iso=date_iso,
        machine_id=body.machine_no,
        hour_slot="__changeover__",
        seq=seq,
        client_id=body.client_id,
        updated_at=updated_at,
        payload={"changeover": co_item.model_dump(mode="json")},
    )
    return QualityHourlyChangeoverSaveResponse(
        ok=True,
        date=body.report_date,
        machineId=body.machine_no,
        seq=seq,
        updatedAt=updated_at,
        changeover=co_item,
        message=f"Saved job changeover for Machine {body.machine_no}",
    )
