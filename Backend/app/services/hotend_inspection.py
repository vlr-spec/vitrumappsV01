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
from datetime import date
from decimal import Decimal, InvalidOperation
import logging
import re
import time
from typing import Optional

from fastapi import HTTPException, status
from sqlalchemy import func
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
)
from app.services.hotend_slots import format_ui_slot, parse_ui_slot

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


def _resolve_shift_staff(db: Session, body: HourlyHotEndSaveRequest) -> dict[str, str]:
    employees = db.query(EmployeeMaster).all()
    active_by_id: dict[str, EmployeeMaster] = {}
    active_by_id_ci: dict[str, EmployeeMaster] = {}
    active_by_name_ci: dict[str, EmployeeMaster] = {}
    all_ids: set[str] = set()

    for emp in employees:
        emp_id = (emp.employee_id or "").strip()
        if not emp_id:
            continue
        all_ids.add(emp_id)
        if emp.is_active:
            active_by_id[emp_id] = emp
            active_by_id_ci[emp_id.lower()] = emp
            emp_name = (emp.employee_name or "").strip().lower()
            if emp_name and emp_name not in active_by_name_ci:
                active_by_name_ci[emp_name] = emp

    resolved: dict[str, Optional[str]] = {}
    missing_labels: list[str] = []

    for name_field, id_field, label in _STAFF_ROLES:
        raw_id = (getattr(body, id_field) or "").strip()
        raw_name = (getattr(body, name_field) or "").strip()

        if not raw_id and not raw_name:
            resolved[name_field] = None
            missing_labels.append(label)
            continue

        matched_emp: Optional[EmployeeMaster] = None
        if raw_id:
            matched_emp = active_by_id.get(raw_id) or active_by_id_ci.get(raw_id.lower())
            if matched_emp is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Unknown or inactive {label} ID '{raw_id}'. Select staff from the list.",
                )
        else:
            matched_emp = (
                active_by_name_ci.get(raw_name.lower())
                or active_by_id.get(raw_name)
                or active_by_id_ci.get(raw_name.lower())
            )
            if matched_emp is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Unknown or inactive {label} '{raw_name}'. Select staff from the list.",
                )
        resolved[name_field] = matched_emp.employee_id

    if missing_labels:
        if settings.REQUIRE_ALL_STAFF:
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

    return {k: str(v) for k, v in resolved.items()}


def _resolve_defects(db: Session, requested_names: list[str]) -> dict[str, int]:
    if not requested_names:
        return {}

    defect_rows = db.query(DefectMaster).filter(DefectMaster.is_active == True).all()  # noqa: E712
    by_name_ci: dict[str, int] = {}
    for defect in defect_rows:
        cleaned = (defect.defect_name or "").strip().lower()
        if cleaned and cleaned not in by_name_ci:
            by_name_ci[cleaned] = int(defect.defect_id)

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
    return int(machine.max_section), allowed_cavities


def save_hourly_hot_end_to_hotend(
    db: Session,
    body: HourlyHotEndSaveRequest,
    user: AuthUser,
) -> HourlyHotEndSaveResponse:
    """Validate and persist one Hourly Hotend Inspection slot in a single transaction."""
    started = time.perf_counter()
    shift_no = _parse_shift_no(body.shift)
    try:
        parsed_slot = parse_ui_slot(body.hour_slot, body.date)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    max_section, allowed_cavities = _load_machine_limits(db, body.machine_no)

    staged_rows: list[tuple[int, str, Optional[str], Optional[Decimal], list[str], Optional[str]]] = []
    unique_defect_names: list[str] = []
    seen_defects: set[str] = set()

    for row in body.rows:
        if row.section < 1 or row.section > max_section:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Section {row.section} is out of range (1..{max_section}) for Machine {body.machine_no}.",
            )
        cavity_code = _normalize_cavity_code(row.cavity, row.section)
        if cavity_code not in allowed_cavities:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Cavity '{cavity_code}' is not configured for Machine {body.machine_no}.",
            )
        weight_val = _parse_optional_weight(row.weight, row.section, cavity_code)
        mould_val = (row.mould or "").strip() or None
        remark_val = (row.remark or "").strip() or None
        defect_names = row.normalized_defects()
        for name in defect_names:
            if name not in seen_defects:
                seen_defects.add(name)
                unique_defect_names.append(name)
        staged_rows.append((row.section, cavity_code, mould_val, weight_val, defect_names, remark_val))

    defect_id_by_name = _resolve_defects(db, unique_defect_names)
    resolved_staff = _resolve_shift_staff(db, body)

    populated_by_key: dict[tuple[int, str], _CleanCavityRow] = {}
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

    product_name = (body.product or "").strip() or None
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
                HotendShiftReport.machine_no == body.machine_no,
                HotendShiftReport.production_date == body.date,
                HotendShiftReport.shift_no == shift_no,
            )
            .first()
        )
        if shift_report is None:
            shift_report = HotendShiftReport(
                machine_no=body.machine_no,
                production_date=body.date,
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
            body.machine_no,
            body.date,
            shift_no,
            body.hour_slot,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to save hourly hotend inspection: {exc}",
        ) from exc

    saved_rows = len(populated_by_key)
    elapsed_ms = (time.perf_counter() - started) * 1000.0
    logger.info(
        "[HourlySave] user=%s machine=%s date=%s shift=%s slot=%s(order=%s) received=%d saved_rows=%d elapsed_ms=%.1f",
        user.employee_id,
        body.machine_no,
        body.date,
        shift_no,
        parsed_slot.canonical_label,
        parsed_slot.slot_order,
        len(body.rows),
        saved_rows,
        elapsed_ms,
    )

    notification_warning = "notifications paused" if not settings.ENABLE_PUSH_NOTIFICATIONS else None
    msg = (
        f"Saved {saved_rows} rows (notifications paused)"
        if not settings.ENABLE_PUSH_NOTIFICATIONS
        else f"Saved {saved_rows} rows"
    )
    return HourlyHotEndSaveResponse(
        ok=True,
        saved_rows=saved_rows,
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
