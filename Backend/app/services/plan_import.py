import calendar
import difflib
import io
import math
import re
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from typing import Any, Dict, List, Optional, Set, Tuple

import openpyxl
from fastapi import HTTPException
from sqlalchemy import tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.holiday import HolidayMaster
from app.models.job import (
    JobMaster,
    JobPackaging,
    PlanImportFlag,
    ProductionJob,
    generate_next_job_id,
)
from app.models.machine import MachineMaster
from app.models.product import BottleConfiguration, BottleMaster
from app.schemas.job import PlanImportResolution

# Trailing span limit for the last named cell on a machine (includes named day)
TRAILING_SPAN_DAYS = 3
# Empty rows threshold between a named cell and the next non-empty cell on the same machine
LONG_GAP_EMPTY_ROWS = 10


def to_date(v: Any) -> Optional[date]:
    """Parse a date value from an Excel cell. Handles datetime, date, and common string formats."""
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    s = str(v or "").strip()
    for fmt in ("%d-%b-%y", "%d-%b-%Y", "%d/%m/%Y", "%d-%m-%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            pass
    return None


def compute_estimated_completion(
    plan_date: date,
    start_time_str: str = "07:00",
    quantity: Decimal = Decimal("0"),
    hourly_qty: Optional[Decimal] = None,
) -> datetime:
    """Compute estimated_completion datetime matching frontend buildRow & _buildCompletionTime.

    Replicates frontend logic in:
    - src/components/planning/ProductionPlanningPage.tsx (buildRow):
        hourlyQty = calcProductionMetrics(cut, wt, machineNo).totalQuantity / 24;
        segmentHours = hourlyQty > 0 ? entry.qty / hourlyQty : 0;
        startMins = startParts[0] * 60 + startParts[1];
        totalMins = startMins + (segmentHours * 60);
        roundedTotalMins = Math.round(totalMins);
        ch = Math.floor(roundedTotalMins / 60) % 24;
        cm = roundedTotalMins % 60;
        estCompletion = `${String(ch).padStart(2, '0')}:${String(cm).padStart(2, '0')}`;
    - src/services/planningRepository.ts (_buildCompletionTime):
        if (cTime < sTime) { dateObj.setDate(dateObj.getDate() + 1); }
        return `${y}-${m}-${d}T${cTime}:00`;

    For a full-day quantity starting at 07:00:
        segmentHours = 24.0, totalMins = 420 + 1440 = 1860,
        ch = Math.floor(1860 / 60) % 24 = 31 % 24 = 7, cm = 0 -> "07:00".
        "07:00" < "07:00" is False, so no rollover occurs and the result
        is plan_date at 07:00:00.
    """
    if hourly_qty is None:
        hourly_qty = quantity / Decimal("24") if quantity else Decimal("0")

    segment_hours = float(quantity / hourly_qty) if (hourly_qty and hourly_qty > 0) else 0.0

    start_parts = [int(p) for p in (start_time_str or "07:00").split(":")[:2]]
    start_mins = start_parts[0] * 60 + start_parts[1]
    total_mins = start_mins + (segment_hours * 60)

    rounded_total_mins = round(total_mins)
    ch = (math.floor(rounded_total_mins / 60)) % 24
    cm = rounded_total_mins % 60

    c_time_str = f"{ch:02d}:{cm:02d}"
    s_time_str = f"{start_parts[0]:02d}:{start_parts[1]:02d}"

    comp_date = plan_date
    if c_time_str < s_time_str:
        comp_date = plan_date + timedelta(days=1)

    return datetime.combine(comp_date, time(ch, cm, 0))


def normalize(s: Any) -> str:
    """Normalize string for bottle name matching (lowercase alphanumeric and @)."""
    return re.sub(r"[^a-z0-9@]", "", str(s or "").lower())


def close_matches(text: str, bottle_lookup: Dict[str, Any], n: int = 3) -> List[Dict[str, Any]]:
    """Generate up to n closest bottle suggestions for unmatched text (preview only).
    Returns: [{'bottle_id': int, 'name': str}, ...]
    """
    candidate_map: Dict[str, Dict[str, Any]] = {}
    for b in bottle_lookup.values():
        name = getattr(b, "bottle_name", None) or (b.get("name") if isinstance(b, dict) else str(b))
        bid = getattr(b, "bottle_id", getattr(b, "id", None)) or (b.get("bottle_id") if isinstance(b, dict) else None)
        if name and bid is not None and name not in candidate_map:
            candidate_map[name] = {"bottle_id": bid, "name": name}

    candidate_names = list(candidate_map.keys())
    if not candidate_names:
        return []

    # 1. Direct fuzzy match against original candidate names
    matches = difflib.get_close_matches(text, candidate_names, n=n, cutoff=0.4)
    if matches:
        return [candidate_map[m] for m in matches[:n]]

    # 2. Fuzzy match against normalized names and map back
    norm_text = normalize(text)
    norm_map = {normalize(name): name for name in candidate_names}
    norm_matches = difflib.get_close_matches(norm_text, list(norm_map.keys()), n=n, cutoff=0.4)
    return [candidate_map[norm_map[m]] for m in norm_matches[:n]]


def _find_grid_layout(ws) -> Optional[Tuple[int, int, Dict[int, int]]]:
    """Locate header row, date column, and Machine N column mapping.

    Returns (header_row, date_col, machine_cols) or None if no 'Machine N' header is found.
    """
    machine_cols: Dict[int, int] = {}
    header_row = None
    for row in ws.iter_rows(min_row=1, max_row=15):
        for c in row:
            m = re.fullmatch(r"machine\s*(\d+)", str(c.value or "").strip().lower())
            if m:
                machine_cols[int(m.group(1))] = c.column
        if machine_cols:
            header_row = row[0].row
            break
    if not machine_cols or header_row is None:
        return None

    # Date column = column in the header row whose text is "date" (default col 1 / A)
    date_col = 1
    for row in ws.iter_rows(min_row=header_row, max_row=header_row):
        for cell in row:
            if str(cell.value or "").strip().lower() == "date":
                date_col = cell.column
                break

    return header_row, date_col, machine_cols


def list_import_sheets(content: bytes) -> Dict[str, Any]:
    """Inspect all visible worksheets in an .xlsx workbook without accessing any database."""
    try:
        wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    except Exception as exc:
        raise ValueError(f"Failed to read Excel workbook: {str(exc)}")

    sheets_info: List[Dict[str, Any]] = []
    for ws in wb.worksheets:
        if ws.sheet_state != "visible":
            continue

        layout = _find_grid_layout(ws)
        looks_like_plan = layout is not None
        first_date_obj: Optional[date] = None
        last_date_obj: Optional[date] = None
        filled_cells = 0

        if layout is not None:
            header_row, date_col, machine_cols = layout
            col_indices = sorted(machine_cols.values())
            for r in ws.iter_rows(min_row=header_row + 1):
                date_val = r[date_col - 1].value if len(r) >= date_col else None
                plan_date = to_date(date_val)
                if not plan_date:
                    continue
                if first_date_obj is None or plan_date < first_date_obj:
                    first_date_obj = plan_date
                if last_date_obj is None or plan_date > last_date_obj:
                    last_date_obj = plan_date

                for col in col_indices:
                    raw = r[col - 1].value if len(r) >= col else None
                    if raw is not None and str(raw).strip() != "":
                        filled_cells += 1

        sheets_info.append({
            "name": ws.title,
            "looks_like_plan": looks_like_plan,
            "first_date": first_date_obj.isoformat() if first_date_obj else None,
            "last_date": last_date_obj.isoformat() if last_date_obj else None,
            "filled_cells": filled_cells,
        })

    visible_names = [s["name"] for s in sheets_info]
    active_name = ""
    if wb.active is not None and wb.active.sheet_state == "visible":
        active_name = wb.active.title
    elif visible_names:
        active_name = visible_names[0]

    return {
        "sheets": sheets_info,
        "active": active_name,
    }


def parse_plan_sheet(
    ws,
    bottle_lookup: Dict[str, Any],
    holidays: Optional[Dict[date, str]] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[str], Set[Tuple[date, int]]]:
    """Parse an openpyxl worksheet representing a production planning grid.

    Returns:
        Tuple of (valid_jobs, flags, warnings, seen_date_machine)
    """
    # 1) find header row + machine column blocks (do NOT hardcode column letters)
    layout = _find_grid_layout(ws)
    if layout is None:
        raise ValueError("Could not find 'Machine N' header cells")
    header_row, date_col, machine_cols = layout

    jobs: List[Dict[str, Any]] = []
    flags: List[Dict[str, Any]] = []
    warnings: List[str] = []
    seen_date_machine: Set[Tuple[date, int]] = set()

    for r in ws.iter_rows(min_row=header_row + 1):
        plan_date = to_date(r[date_col - 1].value)
        if not plan_date:
            continue  # blank / trailing / non-date rows

        for machine_no, col in sorted(machine_cols.items()):
            raw = r[col - 1].value
            if raw is None or str(raw).strip() == "":
                continue  # empty day: skip silently

            text = str(raw).strip()
            cell_key = (plan_date, machine_no)

            # Deduplication within the sheet
            if cell_key in seen_date_machine:
                warnings.append(
                    f"Duplicate entry for {plan_date} on Machine {machine_no}: kept first, skipped '{text}'"
                )
                continue
            seen_date_machine.add(cell_key)

            # Exact normalized match against bottle lookup
            bottle = bottle_lookup.get(normalize(text))
            if bottle is None:
                flags.append({
                    "plan_date": plan_date,
                    "machine_no": machine_no,
                    "original_text": text,
                    "suggestions": close_matches(text, bottle_lookup),
                    "reason": "not_found",
                })
                continue

            bottle_id = getattr(bottle, "bottle_id", getattr(bottle, "id", None))
            jobs.append({
                "plan_date": plan_date,
                "machine_no": machine_no,
                "bottle_id": bottle_id,
                "quantity": None,
                "original_text": text,
            })

            # Check for Sunday warning (weekday 6)
            if plan_date.weekday() == 6:
                warnings.append(f"{plan_date} is a Sunday: job on Machine {machine_no}")

            # Check for holiday warning
            if holidays and plan_date in holidays:
                h_name = holidays[plan_date]
                warnings.append(f"{plan_date} is a holiday ({h_name}): job on Machine {machine_no}")

    return jobs, flags, warnings, seen_date_machine


def build_bottle_lookup(db: Session) -> Dict[str, BottleMaster]:
    """Build normalized bottle name lookup from bottle_master table."""
    bottles = db.query(BottleMaster).all()
    return {normalize(b.bottle_name): b for b in bottles}


def build_holiday_lookup(db: Session) -> Dict[date, str]:
    """Build holiday map {holiday_date: holiday_name} from holiday_master table."""
    holidays = db.query(HolidayMaster).all()
    return {h.holiday_date: h.holiday_name for h in holidays}


def execute_plan_import(
    db: Session,
    content: bytes,
    dry_run: bool = True,
    mode: str = "skip",
    resolutions: Optional[List[Any]] = None,
    sheet_name: Optional[str] = None,
) -> Dict[str, Any]:
    """Parse, validate, and optionally persist planning jobs from an Excel (.xlsx) file.

    Args:
        db: SQLAlchemy database session.
        content: Raw bytes of the uploaded .xlsx file.
        dry_run: When True, validate only and make no database changes.
        mode: "skip" (default) or "overwrite" for existing jobs on (plan_date, machine_no).
        resolutions: Optional list of resolution objects or dicts for unmatched bottle cells.

    Returns:
        Summary report dict matching the required response schema.
    """
    # 1. Fixed set-based upfront queries (no queries in loops)
    all_bottles = db.query(BottleMaster).all()
    bottle_by_id = {b.bottle_id: b for b in all_bottles}
    bottle_lookup = {normalize(b.bottle_name): b for b in all_bottles}

    all_holidays = db.query(HolidayMaster).all()
    holiday_lookup = {h.holiday_date: h.holiday_name for h in all_holidays}

    all_configs = db.query(BottleConfiguration).all()
    configs_by_mb: Dict[Tuple[int, int], List[BottleConfiguration]] = {}
    for c in all_configs:
        configs_by_mb.setdefault((c.machine_no, c.bottle_id), []).append(c)
    for mb_key in configs_by_mb:
        configs_by_mb[mb_key].sort(key=lambda cfg: cfg.section, reverse=True)

    all_machines = db.query(MachineMaster).all()
    machines_by_no = {m.machine_no: m for m in all_machines}

    # 2. Validate resolutions if provided (using already loaded bottle masters)
    res_list: List[PlanImportResolution] = []
    if resolutions:
        for r in resolutions:
            if isinstance(r, PlanImportResolution):
                res_obj = r
            elif isinstance(r, dict):
                res_obj = PlanImportResolution(**r)
            else:
                res_obj = PlanImportResolution.model_validate(r)
            res_list.append(res_obj)

    if res_list:
        bottle_ids = {r.bottle_id for r in res_list}
        missing_ids = [bid for bid in bottle_ids if bid not in bottle_by_id]
        if missing_ids:
            bad_id = sorted(missing_ids)[0]
            raise HTTPException(
                status_code=422,
                detail=f"Invalid bottle_id {bad_id}: bottle does not exist in Bottle Master",
            )

    try:
        wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    except Exception as exc:
        raise ValueError(f"Failed to read Excel workbook: {str(exc)}")

    if sheet_name is not None:
        visible_sheets = {s.title: s for s in wb.worksheets if s.sheet_state == "visible"}
        if sheet_name not in visible_sheets:
            raise HTTPException(
                status_code=400,
                detail=f"Sheet '{sheet_name}' was not found in this file.",
            )
        ws = visible_sheets[sheet_name]
    else:
        ws = wb.active
        if ws is None:
            raise ValueError("Workbook contains no active worksheet")

    selected_sheet_name = ws.title

    raw_jobs, flags, warnings, non_empty_cells = parse_plan_sheet(ws, bottle_lookup, holiday_lookup)

    # Apply resolutions BEFORE job_id generation and configuration lookup
    resolved = {(r.plan_date, r.machine_no): r.bottle_id for r in res_list}
    remaining_flags = []
    resolved_count = 0
    flag_keys = {(f["plan_date"], f["machine_no"]) for f in flags}
    for f in flags:
        key = (f["plan_date"], f["machine_no"])
        if key in resolved:
            raw_jobs.append({
                "plan_date": f["plan_date"],
                "machine_no": f["machine_no"],
                "bottle_id": resolved[key],
                "quantity": None,
                "original_text": f.get("original_text", ""),
            })
            resolved_count += 1
        else:
            remaining_flags.append(f)
    unused = set(resolved) - flag_keys
    for d, m in sorted(unused):
        warnings.append(f"Ignored selection for {d} Machine {m}: cell was not unmatched in this file")
    raw_jobs.sort(key=lambda j: (j["machine_no"], j["plan_date"]))
    flags = remaining_flags

    # Separate jobs with and without valid machine configurations
    configurable_jobs: List[Dict[str, Any]] = []
    for j in raw_jobs:
        mb_key = (j["machine_no"], j["bottle_id"])
        available_cfgs = configs_by_mb.get(mb_key)
        if not available_cfgs:
            flags.append({
                "plan_date": j["plan_date"],
                "machine_no": j["machine_no"],
                "original_text": j["original_text"],
                "suggestions": [],
                "reason": "not_configured",
            })
            warnings.append(
                f"No bottle_configuration on Machine {j['machine_no']} for bottle '{j['original_text']}' on {j['plan_date']}"
            )
        else:
            j["config"] = available_cfgs[0]
            configurable_jobs.append(j)

    # Calculate spans for each configurable job.
    # If a named cell has a later non-empty cell on the same machine, the span runs to
    # the day before that next cell (bounded by month end).
    # If it has NO later non-empty cell, its span is limited to TRAILING_SPAN_DAYS (max 3 days).
    non_empty_dates_by_machine: Dict[int, List[date]] = {}
    for p_date, m_no in non_empty_cells:
        non_empty_dates_by_machine.setdefault(m_no, []).append(p_date)
    for m_no in non_empty_dates_by_machine:
        non_empty_dates_by_machine[m_no].sort()

    for j in configurable_jobs:
        m_no = j["machine_no"]
        p_date = j["plan_date"]
        m_dates = non_empty_dates_by_machine.get(m_no, [p_date])
        idx = m_dates.index(p_date) if p_date in m_dates else -1
        next_date = m_dates[idx + 1] if (idx >= 0 and idx + 1 < len(m_dates)) else None

        _, last_day = calendar.monthrange(p_date.year, p_date.month)
        month_end = date(p_date.year, p_date.month, last_day)

        trailing_end = min(p_date + timedelta(days=TRAILING_SPAN_DAYS - 1), month_end)
        capped_by_long_gap = False
        if next_date is not None:
            uncapped_end = min(next_date - timedelta(days=1), month_end)
            empty_rows = (uncapped_end - p_date).days
            if empty_rows >= LONG_GAP_EMPTY_ROWS:
                span_end = trailing_end
                capped_by_long_gap = True
            else:
                span_end = uncapped_end
        else:
            span_end = trailing_end

        span_days: List[date] = []
        curr_d = p_date
        while curr_d <= span_end:
            span_days.append(curr_d)
            curr_d += timedelta(days=1)
        if not span_days:
            span_days = [p_date]
        j["span_days"] = span_days

        if capped_by_long_gap:
            warnings.append(
                f"Machine {m_no}: '{j['original_text']}' on {p_date} fills only {len(span_days)} days (next name is on {next_date})"
            )

    # Load existing production_job rows covering the machines and date range in ONE set query
    all_span_keys: Set[Tuple[date, int]] = set()
    for j in configurable_jobs:
        for d in j["span_days"]:
            all_span_keys.add((d, j["machine_no"]))

    existing_rows_by_day: Dict[Tuple[date, int], List[ProductionJob]] = {}
    if all_span_keys:
        min_span_date = min(k[0] for k in all_span_keys)
        max_span_date = max(k[0] for k in all_span_keys)
        machines_in_sheet = list({k[1] for k in all_span_keys})
        existing_rows = db.query(ProductionJob).filter(
            ProductionJob.plan_date >= min_span_date,
            ProductionJob.plan_date <= max_span_date,
            ProductionJob.machine_no.in_(machines_in_sheet),
        ).all()
        for r in existing_rows:
            existing_rows_by_day.setdefault((r.plan_date, r.machine_no), []).append(r)

    jobs_by_machine: Dict[int, List[Dict[str, Any]]] = {}
    for j in configurable_jobs:
        jobs_by_machine.setdefault(j["machine_no"], []).append(j)

    imported_days_list: List[date] = []
    filled_days_count = 0
    overwritten_days_count = 0
    skipped_existing = 0
    all_cleared_cells: Set[Tuple[date, int]] = set()
    lost_row_job_ids: Set[int] = set()
    overwrite_packaging_keys_to_delete: List[Tuple[int, date, int, datetime]] = []
    overwrite_job_keys_to_delete: List[Tuple[date, int, datetime, int]] = []
    overwrite_update_mappings: List[Dict[str, Any]] = []
    overwrite_jobs_to_insert: List[ProductionJob] = []

    # Process jobs per machine in ascending sorted order (1, 2, 3, 4)
    for m_no in sorted(jobs_by_machine.keys()):
        m_jobs = sorted(jobs_by_machine[m_no], key=lambda item: item["plan_date"])

        for j in m_jobs:
            p_date = j["plan_date"]
            b_id = j["bottle_id"]
            cfg = j["config"]
            span_days = j["span_days"]

            machine = machines_by_no.get(m_no)
            gob = machine.gob_type if machine else (3 if m_no in (1, 4) else 2)
            speed = Decimal(str(cfg.speeds))
            weight = Decimal(str(cfg.weight))
            calculated_qty = speed * Decimal(gob) * Decimal(1440)
            calculated_draw = (calculated_qty * weight) / Decimal("1000000")
            hourly_qty = calculated_qty / Decimal("24")

            if mode == "skip":
                existing_named = existing_rows_by_day.get((p_date, m_no), [])
                if existing_named:
                    skipped_existing += len(span_days)
                    continue

                days_to_import: List[date] = [p_date]
                for gap_d in span_days[1:]:
                    existing_gap = existing_rows_by_day.get((gap_d, m_no), [])
                    if existing_gap:
                        warnings.append(
                            f"fill stopped at {gap_d} Machine {m_no}: a job already exists"
                        )
                        remaining_count = (span_days[-1] - gap_d).days + 1
                        skipped_existing += remaining_count
                        break
                    days_to_import.append(gap_d)

                resolved_job_id: Optional[int] = None
                if not dry_run:
                    resolved_job_id = generate_next_job_id(db, m_no)
                    try:
                        db.add(JobMaster(job_id=resolved_job_id))
                        db.flush()
                    except IntegrityError:
                        db.rollback()
                        raise HTTPException(
                            status_code=409,
                            detail=f"Job ID collision on Machine {m_no}: generated job_id {resolved_job_id} already exists in job_master",
                        )

                    jobs_to_add: List[ProductionJob] = []
                    for day_idx, d_day in enumerate(days_to_import):
                        is_fill = (day_idx > 0)
                        imported_days_list.append(d_day)
                        if is_fill:
                            filled_days_count += 1
                        all_cleared_cells.add((d_day, m_no))

                        start_dt = datetime.combine(d_day, time(7, 0))
                        est_comp = compute_estimated_completion(
                            plan_date=d_day,
                            start_time_str="07:00",
                            quantity=calculated_qty,
                            hourly_qty=hourly_qty,
                        )
                        new_job = ProductionJob(
                            job_id=resolved_job_id,
                            plan_date=d_day,
                            machine_no=m_no,
                            start_time=start_dt,
                            bottle_id=b_id,
                            section=cfg.section,
                            weight=weight,
                            speeds=speed,
                            quantity=calculated_qty,
                            draw=calculated_draw,
                            required_bottles=calculated_qty,
                            status="Planned",
                            estimated_completion=est_comp,
                            completion_time=None,
                        )
                        jobs_to_add.append(new_job)
                        existing_rows_by_day.setdefault((d_day, m_no), []).append(new_job)

                    db.add_all(jobs_to_add)
                    db.flush()
                else:
                    for day_idx, d_day in enumerate(days_to_import):
                        is_fill = (day_idx > 0)
                        imported_days_list.append(d_day)
                        if is_fill:
                            filled_days_count += 1
                        all_cleared_cells.add((d_day, m_no))

            else:  # mode == "overwrite"
                # Check named date for job_id reuse: same bottle_id and same section
                named_existing = existing_rows_by_day.get((p_date, m_no), [])
                resolved_job_id = None
                if len(named_existing) == 1:
                    r0 = named_existing[0]
                    if r0.status != "Completed" and r0.bottle_id == b_id and r0.section == cfg.section:
                        resolved_job_id = r0.job_id

                for day_idx, d_day in enumerate(span_days):
                    is_fill = (day_idx > 0)
                    existing_for_day = existing_rows_by_day.get((d_day, m_no), [])

                    # a. If ANY row has status "Completed": skip that day
                    if any(r.status == "Completed" for r in existing_for_day):
                        skipped_existing += 1
                        warnings.append(
                            f"completed job not overwritten on {d_day} Machine {m_no}"
                        )
                        continue

                    # Day is not skipped
                    imported_days_list.append(d_day)
                    all_cleared_cells.add((d_day, m_no))
                    if is_fill:
                        filled_days_count += 1
                    if existing_for_day:
                        overwritten_days_count += 1

                    if not dry_run:
                        if resolved_job_id is None:
                            resolved_job_id = generate_next_job_id(db, m_no)
                            try:
                                db.add(JobMaster(job_id=resolved_job_id))
                                db.flush()
                            except IntegrityError:
                                db.rollback()
                                raise HTTPException(
                                    status_code=409,
                                    detail=f"Job ID collision on Machine {m_no}: generated job_id {resolved_job_id} already exists in job_master",
                                )

                        est_comp = compute_estimated_completion(
                            plan_date=d_day,
                            start_time_str="07:00",
                            quantity=calculated_qty,
                            hourly_qty=hourly_qty,
                        )

                        # b. Existing row with SAME section as new row (same primary key -> bulk update)
                        if len(existing_for_day) == 1 and existing_for_day[0].section == cfg.section:
                            existing_row = existing_for_day[0]
                            old_job_id = existing_row.job_id
                            if old_job_id != resolved_job_id:
                                lost_row_job_ids.add(old_job_id)

                            if existing_row.bottle_id != b_id:
                                # e. Packaging: bottle changed -> collect key for set-based delete
                                overwrite_packaging_keys_to_delete.append(
                                    (old_job_id, d_day, m_no, existing_row.start_time)
                                )

                            overwrite_update_mappings.append({
                                "plan_date": existing_row.plan_date,
                                "machine_no": existing_row.machine_no,
                                "start_time": existing_row.start_time,
                                "section": existing_row.section,
                                "job_id": resolved_job_id,
                                "bottle_id": b_id,
                                "weight": weight,
                                "speeds": speed,
                                "quantity": calculated_qty,
                                "draw": calculated_draw,
                                "required_bottles": calculated_qty,
                                "estimated_completion": est_comp,
                                "changeover_minutes": 0,
                            })

                        # c. Otherwise (different section, or several rows -> set-based delete + insert)
                        elif existing_for_day:
                            for r in existing_for_day:
                                lost_row_job_ids.add(r.job_id)
                                overwrite_packaging_keys_to_delete.append(
                                    (r.job_id, r.plan_date, r.machine_no, r.start_time)
                                )
                                overwrite_job_keys_to_delete.append(
                                    (r.plan_date, r.machine_no, r.start_time, r.section)
                                )
                                if r in db:
                                    db.expunge(r)

                            start_dt = datetime.combine(d_day, time(7, 0))
                            new_job = ProductionJob(
                                job_id=resolved_job_id,
                                plan_date=d_day,
                                machine_no=m_no,
                                start_time=start_dt,
                                bottle_id=b_id,
                                section=cfg.section,
                                weight=weight,
                                speeds=speed,
                                quantity=calculated_qty,
                                draw=calculated_draw,
                                required_bottles=calculated_qty,
                                status="Planned",
                                estimated_completion=est_comp,
                                completion_time=None,
                            )
                            overwrite_jobs_to_insert.append(new_job)

                        # d. No existing row -> collect for batch insert
                        else:
                            start_dt = datetime.combine(d_day, time(7, 0))
                            new_job = ProductionJob(
                                job_id=resolved_job_id,
                                plan_date=d_day,
                                machine_no=m_no,
                                start_time=start_dt,
                                bottle_id=b_id,
                                section=cfg.section,
                                weight=weight,
                                speeds=speed,
                                quantity=calculated_qty,
                                draw=calculated_draw,
                                required_bottles=calculated_qty,
                                status="Planned",
                                estimated_completion=est_comp,
                                completion_time=None,
                            )
                            overwrite_jobs_to_insert.append(new_job)

    if not dry_run:
        try:
            # 1. Set-based deletes for replaced days (packaging first, then production_job, flush once)
            if overwrite_packaging_keys_to_delete:
                unique_pkg_keys = list(dict.fromkeys(overwrite_packaging_keys_to_delete))
                for chunk_start in range(0, len(unique_pkg_keys), 500):
                    chunk = unique_pkg_keys[chunk_start:chunk_start + 500]
                    db.query(JobPackaging).filter(
                        tuple_(
                            JobPackaging.job_id,
                            JobPackaging.plan_date,
                            JobPackaging.machine_no,
                            JobPackaging.start_time,
                        ).in_(chunk)
                    ).delete(synchronize_session=False)

            if overwrite_job_keys_to_delete:
                unique_job_keys = list(dict.fromkeys(overwrite_job_keys_to_delete))
                for chunk_start in range(0, len(unique_job_keys), 500):
                    chunk = unique_job_keys[chunk_start:chunk_start + 500]
                    db.query(ProductionJob).filter(
                        tuple_(
                            ProductionJob.plan_date,
                            ProductionJob.machine_no,
                            ProductionJob.start_time,
                            ProductionJob.section,
                        ).in_(chunk)
                    ).delete(synchronize_session=False)

            if overwrite_packaging_keys_to_delete or overwrite_job_keys_to_delete:
                db.flush()

            # 2. Bulk in-place updates (same section)
            if overwrite_update_mappings:
                for chunk_start in range(0, len(overwrite_update_mappings), 500):
                    chunk = overwrite_update_mappings[chunk_start:chunk_start + 500]
                    db.bulk_update_mappings(ProductionJob, chunk)
                db.flush()

            # 3. Batch insert new rows
            if overwrite_jobs_to_insert:
                db.add_all(overwrite_jobs_to_insert)
                db.flush()

            # 4. Set-based orphan job_master / job_packaging cleanup
            if lost_row_job_ids:
                lost_list = sorted(lost_row_job_ids)
                still_referenced_ids: Set[int] = set()
                for chunk_start in range(0, len(lost_list), 500):
                    chunk = lost_list[chunk_start:chunk_start + 500]
                    rows = (
                        db.query(ProductionJob.job_id)
                        .filter(ProductionJob.job_id.in_(chunk))
                        .distinct()
                        .all()
                    )
                    still_referenced_ids.update(r[0] for r in rows)
                orphan_job_ids = [jid for jid in lost_list if jid not in still_referenced_ids]
                if orphan_job_ids:
                    for chunk_start in range(0, len(orphan_job_ids), 500):
                        chunk = orphan_job_ids[chunk_start:chunk_start + 500]
                        db.query(JobPackaging).filter(
                            JobPackaging.job_id.in_(chunk)
                        ).delete(synchronize_session=False)
                        db.query(JobMaster).filter(
                            JobMaster.job_id.in_(chunk)
                        ).delete(synchronize_session=False)
                    db.flush()

            # 5. Exact flag clearing & re-insert for unresolved cells
            flag_cells = {(f["plan_date"], f["machine_no"]) for f in flags}
            pairs_to_clear = list(all_cleared_cells | flag_cells)
            if pairs_to_clear:
                for chunk_start in range(0, len(pairs_to_clear), 500):
                    chunk = pairs_to_clear[chunk_start:chunk_start + 500]
                    db.query(PlanImportFlag).filter(
                        tuple_(PlanImportFlag.plan_date, PlanImportFlag.machine_no).in_(chunk)
                    ).delete(synchronize_session=False)
                db.flush()

            if flags:
                db.add_all([
                    PlanImportFlag(
                        plan_date=f["plan_date"],
                        machine_no=f["machine_no"],
                        original_text=str(f["original_text"])[:100],
                    )
                    for f in flags
                ])

            db.commit()
        except IntegrityError as ie:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail=f"Database integrity error during plan import: {str(ie)}",
            )
        except Exception:
            db.rollback()
            raise
    else:
        # In dry-run mode, rollback any pending queries/session state to guarantee zero mutations
        db.rollback()

    if imported_days_list:
        imported_from = min(imported_days_list).isoformat()
        imported_to = max(imported_days_list).isoformat()
    else:
        imported_from = None
        imported_to = None

    flagged_cells = [
        {
            "plan_date": f["plan_date"].isoformat() if isinstance(f["plan_date"], date) else str(f["plan_date"]),
            "machine_no": f["machine_no"],
            "original_text": str(f["original_text"]),
            "suggestions": f["suggestions"],
            "reason": f.get("reason", "not_found"),
        }
        for f in flags
    ]

    return {
        "dry_run": dry_run,
        "imported": len(imported_days_list),
        "filled_days": filled_days_count,
        "overwritten_days": overwritten_days_count,
        "skipped_existing": skipped_existing,
        "flagged": len(flags),
        "resolved": resolved_count,
        "flagged_cells": flagged_cells,
        "warnings": warnings,
        "imported_from": imported_from,
        "imported_to": imported_to,
        "sheet_name": selected_sheet_name,
    }
