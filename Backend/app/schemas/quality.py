# pyrefly: ignore [missing-import]
from pydantic import BaseModel, Field, field_validator, model_validator
from typing import List, Optional, Dict, Union
from datetime import date, time, datetime

# --- Defect Master Schemas ---

class DefectMasterBase(BaseModel):
    defect_type: str = Field(..., description="Defect category from the master table (e.g. Critical, Major, Minor, Other, or a future category)")
    defect_sr: int
    defect_name: str
    is_active: bool = True

class DefectMasterCreate(DefectMasterBase):
    pass

class DefectMasterUpdate(BaseModel):
    defect_type: Optional[str] = None
    defect_sr: Optional[int] = None
    defect_name: Optional[str] = None
    is_active: Optional[bool] = None

class DefectMasterResponse(DefectMasterBase):
    defect_id: int

    class Config:
        from_attributes = True

# --- Quality Daily Aggregate Schemas ---

class QualityHourlyEntrySchema(BaseModel):
    # entry_id / report_id are echoed back by the client for convenience only —
    # the backend identifies rows by (machine_no, production_time) and takes the
    # report from production_date. They are optional so a row the frontend
    # invented locally (blank slot, "+" copy) never fails validation with a 422
    # that would abort the whole save.
    entry_id: Optional[Union[int, str]] = None
    report_id: Optional[Union[int, str]] = None
    machine_no: int
    shift_id: int
    production_time: str
    bottle_id: Optional[int] = None
    weight_front: Optional[float] = None
    weight_middle: Optional[float] = None
    weight_rear: Optional[float] = None
    weight_avg: Optional[float] = None
    speed_per_min: Optional[float] = None
    packing_category: Union[List[str], str, None] = None
    packing_size: Optional[int] = None
    cartons: Optional[int] = None
    # TYPE 2 packaging entry — independent of the TYPE 1 fields above.
    packing_category_2: Union[List[str], str, None] = None
    packing_size_2: Optional[int] = None
    cartons_2: Optional[int] = None
    # TYPE 3 packaging entry — independent of the TYPE 1/2 fields above.
    packing_category_3: Union[List[str], str, None] = None
    packing_size_3: Optional[int] = None
    cartons_3: Optional[int] = None
    bottles_in_nos: Optional[int] = None
    efficiency_percentage: Optional[float] = None
    weight_efficiency: Optional[float] = None
    sqc: Optional[int] = None
    qc_hold: Optional[int] = None
    num: Optional[int] = None
    remarks: Optional[str] = None
    defect_ids: List[str] = []
    job_id: Optional[str] = None
    # Logical grouping identifier for manual-split time segments (e.g. "SG001").
    # Echoed/persisted only — never influences job, scheduling or calculation logic.
    split_group_id: Optional[str] = None
    # Row lock status of this hourly row (hourly_production.is_locked).
    # Read-only through this schema: the daily save never writes it (only the
    # dedicated lock endpoint does), so a client cannot unlock a row by simply
    # echoing is_locked = false in a save payload.
    is_locked: Optional[bool] = False
    # Persisted flags for "without name" export split and Type 3 "sample" split.
    # Optional on request so partial payloads preserve existing DB values.
    without_name: Optional[bool] = None
    sample: Optional[bool] = None
    # Actual start/end labels ("3:00 PM" / "3:40 PM") of the period this hourly
    # row covers. The frontend sends them whenever a Layer Out Time adjustment
    # shifts the interval away from the default order-derived one. They are
    # persisted WITHOUT any schema change by embedding the interval's real
    # duration into the row's own production_time timestamp (see
    # save_daily_quality / get_daily_quality) and returned on reads so the
    # adjusted timeline — and the Layer Out minutes reconstructed from it —
    # survives Save → Refresh → Reload.
    period_start: Optional[str] = None
    period_end: Optional[str] = None

    @model_validator(mode="before")
    @classmethod
    def _coerce_without_name_alias(cls, data):
        """Accept legacy ``no_name_export`` alias when ``without_name`` is omitted."""
        if isinstance(data, dict) and data.get("without_name") is None and "no_name_export" in data:
            copied = dict(data)
            copied["without_name"] = copied.get("no_name_export")
            return copied
        return data

    @field_validator("packing_category", "packing_category_2", "packing_category_3")
    @classmethod
    def _validate_packing_category_length(cls, value):
        """Ensure joined packing categories fit VARCHAR(100)."""
        if value is None:
            return None
        if isinstance(value, list):
            joined = ", ".join(str(x).strip() for x in value if str(x).strip())
        else:
            joined = str(value).strip()
        if len(joined) > 100:
            raise ValueError("packing_category must be at most 100 characters")
        return value

    @field_validator(
        "bottle_id",
        "packing_size",
        "cartons",
        "packing_size_2",
        "cartons_2",
        "packing_size_3",
        "cartons_3",
        "bottles_in_nos",
        "sqc",
        "qc_hold",
        "num",
        mode="before",
    )
    @classmethod
    def _whole_number(cls, value):
        """Coerce integer columns before validation.

        The grid uses free numeric inputs, so a keystroke like "12.5" arrives as
        a fractional float. Rejecting it with a 422 would abort the WHOLE day's
        save (every row is one request), so whole-number columns are truncated
        here instead. Genuinely non-numeric input is still reported as a
        validation error rather than being silently stored.
        """
        if value is None or value == "":
            return None
        if isinstance(value, bool):
            return int(value)
        if isinstance(value, int):
            return value
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise ValueError("must be a whole number")
        if number != number or number in (float("inf"), float("-inf")):
            raise ValueError("must be a whole number")
        return int(number)

class QualityShiftAssignmentSchema(BaseModel):
    supervisor: str
    executive: str

class QualityDailyRequest(BaseModel):
    production_date: str
    hourly: Dict[str, Dict[str, QualityHourlyEntrySchema]]
    shift_assignments: Dict[str, QualityShiftAssignmentSchema]
    # Explicitly deleted row keys (machine -> list of time labels): manual
    # split rows and rows removed with the "-" button. The frontend drops the
    # key locally and the backend drops the DB row here so the delete persists
    # after Save/Refresh/reload; only the listed keys are deleted and Job IDs
    # of every other row are untouched.
    deleted_splits: Optional[Dict[str, List[str]]] = None
    # Optional row locks to apply in the same transaction after saving the
    # provided hourly entries. Used to combine a row edit save + lock into one
    # request (machine -> list of production_time labels to lock). Only rows
    # present in this day's report after the save are affected.
    lock_times: Optional[Dict[str, List[str]]] = None
    # Client tab/session identifier used to suppress self-echo over SSE sync.
    client_id: Optional[str] = None

class QualityDailyResponse(BaseModel):
    hourly: Dict[str, Dict[str, QualityHourlyEntrySchema]]
    shift_assignments: Dict[str, QualityShiftAssignmentSchema]
    continuation: Optional[Dict[str, Dict[str, QualityHourlyEntrySchema]]] = None

class QualityRowLockRequest(BaseModel):
    """Lock/unlock exactly ONE hourly row (POST /api/production/quality/daily/lock/).

    This is the only API allowed to write hourly_production.is_locked, and it
    touches nothing else on the row: one request persists one checkbox. The
    row is addressed the same way the grid identifies it — production date +
    machine + time-of-day label — so no entry_id has to be known by the client.
    """
    production_date: str
    machine_no: int
    production_time: str
    is_locked: bool
    # Client tab/session identifier used to suppress self-echo over SSE sync.
    client_id: Optional[str] = None

class QualityRowLockResponse(BaseModel):
    """Confirmation of the persisted lock state for the one row requested."""
    entry_id: Optional[Union[int, str]] = None
    machine_no: int
    production_time: str
    is_locked: bool

class QualityJobRowSchema(BaseModel):
    """One machine + Job ID row of the job-wise production summary.

    job_start_time / job_end_time carry the PRODUCTION date together with the
    job's start/end clock time: a slot between 12:00 AM and 8:59 AM belongs to
    the previous production date, so its date part is that production date,
    never the next calendar day.

    job_start_time is the start of the PERIOD the segment's first hourly entry
    covers — the previous displayed key of that machine's production-timeline
    grid, manual splits included — exactly the start the Quality Table's Time
    column shows for the same row (9:00 AM for a first entry in 9:00–10:00 AM,
    12:35 PM for a first entry in 12:35–1:00 PM), never a shift start, the
    report date or a rounded hour.
    """
    machine_no: int
    job_id: str
    bottle_id: Optional[int] = None
    job_start_time: datetime
    job_end_time: Optional[datetime] = None
    status: str = ""
    # All remarks of this machine + Job ID, read from the hourly production
    # rows and grouped machine-wise and job-wise into one cell: a numbered
    # (1., 2., 3., …) newline-separated list in production-timeline order, with
    # each remark's text preserved exactly as entered. None/blank when the job
    # has no remarks.
    remarks: Optional[str] = None
    # Cumulative ACTUAL produced bottles (stored bottles_in_nos — TYPE 1 +
    # TYPE 2 combined) through the selected report date. Never the packed
    # TYPE 1 carton quantity, and never filtered/prorated by the display-only
    # Date/Time of Starting.
    production_units: int = 0

