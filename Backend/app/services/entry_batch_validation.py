# pyrefly: ignore [missing-import]
from datetime import date, datetime
from typing import List, Optional, Tuple, Union

from fastapi import HTTPException
from pydantic import BaseModel, field_validator


def coerce_strict_int(value) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("must be an integer")
    if isinstance(value, float):
        if not value.is_integer():
            raise ValueError("must be an integer")
        return int(value)
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return None
        return int(stripped)
    return int(value)


def coerce_default_zero_int(value) -> int:
    parsed = coerce_strict_int(value)
    return 0 if parsed is None else parsed


def parse_ymd_date(value: Union[date, datetime, str], field_name: str) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value.strip():
        try:
            return datetime.strptime(value.strip(), "%Y-%m-%d").date()
        except ValueError:
            pass
    raise HTTPException(
        status_code=400,
        detail=f"Invalid {field_name} format, expected YYYY-MM-DD.",
    )


class EntryDayPayload(BaseModel):
    """One daily resorting row belonging to an entry_id batch."""

    id: Optional[Union[int, str]] = None
    resorting_date: Union[date, str]
    cartons: int
    ok_cartons: int = 0
    rejected_cartons: int = 0
    remarks: Optional[str] = None

    @field_validator("cartons", mode="before")
    @classmethod
    def parse_cartons(cls, value):
        parsed = coerce_strict_int(value)
        if parsed is None:
            raise ValueError("cartons is required")
        return parsed

    @field_validator("ok_cartons", "rejected_cartons", mode="before")
    @classmethod
    def parse_quantities(cls, value):
        return coerce_default_zero_int(value)


class ValidatedEntryDay:
    """Normalized daily entry ready for transactional persistence."""

    def __init__(
        self,
        *,
        row_id: Optional[Union[int, str]],
        resorting_date: date,
        cartons: int,
        ok_cartons: int,
        rejected_cartons: int,
        balance: int,
        remarks: Optional[str],
    ):
        self.row_id = row_id
        self.resorting_date = resorting_date
        self.cartons = cartons
        self.ok_cartons = ok_cartons
        self.rejected_cartons = rejected_cartons
        self.balance = balance
        self.remarks = remarks


def validate_entry_day_chain(
    days: List[EntryDayPayload],
    *,
    is_completed: bool,
) -> List[ValidatedEntryDay]:
    """Validate opening-carton waterfall and daily balance across an entry_id chain."""
    if not days:
        raise HTTPException(
            status_code=400,
            detail="At least one day row is required.",
        )

    validated: List[ValidatedEntryDay] = []
    expected_opening: Optional[int] = None

    for idx, day in enumerate(days):
        day_num = idx + 1
        resorting_date = parse_ymd_date(day.resorting_date, f"days[{idx}].resorting_date")
        cartons = int(day.cartons)
        ok_cartons = int(day.ok_cartons)
        rejected_cartons = int(day.rejected_cartons)

        if idx == 0:
            if cartons <= 0:
                raise HTTPException(
                    status_code=400,
                    detail="Day 1 cartons must be greater than 0.",
                )
        else:
            if cartons <= 0 or cartons != expected_opening:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Day {day_num} opening cartons ({cartons}) must equal "
                        f"day {day_num - 1} balance ({expected_opening})."
                    ),
                )

        if ok_cartons < 0 or rejected_cartons < 0:
            raise HTTPException(
                status_code=400,
                detail=f"Day {day_num} ok_cartons and rejected_cartons must be 0 or greater.",
            )

        if ok_cartons + rejected_cartons > cartons:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Day {day_num} ok_cartons + rejected_cartons ({ok_cartons} + "
                    f"{rejected_cartons}) cannot exceed cartons ({cartons})."
                ),
            )

        balance = cartons - ok_cartons - rejected_cartons
        expected_opening = balance

        trimmed_remarks = None if day.remarks is None else (str(day.remarks).strip() or None)
        validated.append(
            ValidatedEntryDay(
                row_id=day.id,
                resorting_date=resorting_date,
                cartons=cartons,
                ok_cartons=ok_cartons,
                rejected_cartons=rejected_cartons,
                balance=balance,
                remarks=trimmed_remarks,
            )
        )

    if is_completed and validated[-1].balance != 0:
        raise HTTPException(
            status_code=400,
            detail=(
                "Cannot mark entry as 'completed' while final day balance "
                f"({validated[-1].balance}) is greater than 0."
            ),
        )

    return validated


def validate_int_day_ids(
    days: List[ValidatedEntryDay],
    existing_ids: List[int],
) -> Tuple[List[Optional[int]], List[int]]:
    """Map day row IDs against existing numeric IDs in this entry_id and return deleted IDs."""
    existing_set = set(existing_ids)
    kept_ids: List[int] = []
    seen_ids = set()
    resolved_ids: List[Optional[int]] = []

    for idx, day in enumerate(days):
        raw_id = day.row_id
        if raw_id is None or (isinstance(raw_id, str) and not raw_id.strip()):
            resolved_ids.append(None)
            continue
        try:
            int_id = int(raw_id)
        except (TypeError, ValueError) as exc:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid numeric row id on days[{idx}]: {raw_id!r}.",
            ) from exc
        if int_id not in existing_set:
            raise HTTPException(
                status_code=404,
                detail=f"Row id {int_id} does not belong to this entry_id.",
            )
        if int_id in seen_ids:
            raise HTTPException(
                status_code=400,
                detail=f"Duplicate row id {int_id} in days payload.",
            )
        seen_ids.add(int_id)
        kept_ids.append(int_id)
        resolved_ids.append(int_id)

    deleted_ids = [eid for eid in existing_ids if eid not in seen_ids]
    return resolved_ids, deleted_ids
