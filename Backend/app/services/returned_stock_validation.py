# pyrefly: ignore [missing-import]
from datetime import date, datetime
from typing import Dict, Iterable, List, Optional, Tuple, Union

from fastapi import HTTPException

ALLOWED_STATUSES: Tuple[str, ...] = ("pending", "completed")
ALLOWED_LIST_STATUSES: Tuple[str, ...] = ("pending", "completed", "all")
BATCH_ID_MAX_LEN = 64
PACK_TYPE_MAX_LEN = 32

_CHECK_CONSTRAINT_MESSAGES: Dict[str, str] = {
    "returned_stock_headers_pack_size_check": "pack_size must be greater than 0.",
    "returned_stock_headers_cartons_check": "cartons must be greater than 0.",
    "returned_stock_headers_ok_cartons_check": "ok_cartons must be 0 or greater.",
    "returned_stock_headers_rejected_cartons_check": "rejected_cartons must be 0 or greater.",
    "chk_returned_stock_balance": (
        "ok_cartons + rejected_cartons cannot exceed cartons."
    ),
    "returned_stock_headers_status_check": "status must be 'pending' or 'completed'.",
}

_FK_CONSTRAINT_MESSAGES: Dict[str, str] = {
    "returned_stock_headers_bottle_id_fkey": (
        "bottle_id does not exist in production.bottle_master."
    ),
    "returned_stock_defects_defect_id_fkey": (
        "One or more defect_ids do not exist in hpr.defect_master."
    ),
    "returned_stock_defects_header_id_fkey": (
        "header_id does not exist in sqc.returned_stock_headers."
    ),
}

_UNIQUE_CONSTRAINT_MESSAGES: Dict[str, str] = {
    "returned_stock_defects_pkey": (
        "Duplicate defect_id for returned stock header."
    ),
}


def clean_optional_text(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    trimmed = str(value).strip()
    return trimmed or None


def parse_entry_date(value: Union[date, datetime, str], field_name: str = "entry_date") -> date:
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


def validate_status(value: Optional[str], *, default: Optional[str] = None) -> str:
    if value is None:
        if default is not None:
            return default
        raise HTTPException(status_code=400, detail="status must be 'pending' or 'completed'.")
    normalized = str(value).strip().lower()
    if normalized not in ALLOWED_STATUSES:
        raise HTTPException(status_code=400, detail="status must be 'pending' or 'completed'.")
    return normalized


def validate_list_status(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    normalized = str(value).strip().lower()
    if normalized not in ALLOWED_LIST_STATUSES:
        raise HTTPException(
            status_code=400,
            detail="status must be 'pending', 'completed', or 'all'.",
        )
    return None if normalized == "all" else normalized


def validate_required_varchar(value: Optional[str], field_name: str, max_len: int) -> str:
    cleaned = clean_optional_text(value)
    if not cleaned:
        raise HTTPException(status_code=400, detail=f"{field_name} is required.")
    if len(cleaned) > max_len:
        raise HTTPException(
            status_code=400,
            detail=f"{field_name} must be at most {max_len} characters.",
        )
    return cleaned


def validate_header_fields(
    *,
    batch_id: Optional[str],
    bottle_id: int,
    pack_size: int,
    pack_type: Optional[str],
    cartons: int,
    ok_cartons: int,
    rejected_cartons: int,
    remarks: Optional[str],
) -> Tuple[Optional[str], int, str, int, int, int, Optional[str]]:
    # Batch ID is optional: leave it blank when the operator has none.
    clean_batch_id = clean_optional_text(batch_id)
    if clean_batch_id and len(clean_batch_id) > BATCH_ID_MAX_LEN:
        raise HTTPException(
            status_code=400,
            detail=f"batch_id must be at most {BATCH_ID_MAX_LEN} characters.",
        )
    clean_pack_type = validate_required_varchar(pack_type, "pack_type", PACK_TYPE_MAX_LEN)
    if bottle_id <= 0:
        raise HTTPException(status_code=400, detail="bottle_id must be greater than 0.")
    if pack_size <= 0:
        raise HTTPException(status_code=400, detail="pack_size must be greater than 0.")
    if cartons <= 0:
        raise HTTPException(status_code=400, detail="cartons must be greater than 0.")
    if ok_cartons < 0:
        raise HTTPException(status_code=400, detail="ok_cartons must be 0 or greater.")
    if rejected_cartons < 0:
        raise HTTPException(status_code=400, detail="rejected_cartons must be 0 or greater.")
    if ok_cartons + rejected_cartons > cartons:
        raise HTTPException(
            status_code=400,
            detail="ok_cartons + rejected_cartons cannot exceed cartons.",
        )
    return (
        clean_batch_id,
        pack_size,
        clean_pack_type,
        cartons,
        ok_cartons,
        rejected_cartons,
        clean_optional_text(remarks),
    )


def deduplicate_defect_ids(defect_ids: Iterable[int]) -> List[int]:
    """Validate positive integers and remove duplicates while preserving order."""
    seen = set()
    unique_ids: List[int] = []
    for raw_id in defect_ids:
        defect_id = int(raw_id)
        if defect_id <= 0:
            raise HTTPException(
                status_code=400,
                detail="All defect_ids must be positive integers.",
            )
        if defect_id not in seen:
            seen.add(defect_id)
            unique_ids.append(defect_id)
    return unique_ids


def parse_defect_ids_query(raw_values: Optional[List[str]]) -> Optional[List[int]]:
    """Parse ``defect_ids`` query param supporting both repeated and comma-separated values."""
    if not raw_values:
        return None
    parsed: List[int] = []
    for entry in raw_values:
        for token in str(entry).split(","):
            stripped = token.strip()
            if not stripped:
                continue
            try:
                value = int(stripped)
            except ValueError as exc:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid defect_ids filter value: '{stripped}'.",
                ) from exc
            parsed.append(value)
    if not parsed:
        return None
    return deduplicate_defect_ids(parsed)


def map_db_error(exc: Exception) -> HTTPException:
    """Translate PostgreSQL IntegrityError / DataError (and SQLite equivalents) to 400/409."""
    orig = getattr(exc, "orig", exc)
    pgcode = getattr(orig, "pgcode", None) or getattr(orig, "sqlstate", None)
    diag = getattr(orig, "diag", None)
    constraint = getattr(diag, "constraint_name", None) if diag else None
    message = str(orig)

    if pgcode == "23514":
        detail = _CHECK_CONSTRAINT_MESSAGES.get(constraint or "")
        if not detail:
            for name, msg in _CHECK_CONSTRAINT_MESSAGES.items():
                if name in message:
                    detail = msg
                    break
        return HTTPException(
            status_code=400,
            detail=detail or "Value violates a database check constraint.",
        )

    if pgcode == "23503":
        detail = _FK_CONSTRAINT_MESSAGES.get(constraint or "")
        if not detail:
            for name, msg in _FK_CONSTRAINT_MESSAGES.items():
                if name in message:
                    detail = msg
                    break
        return HTTPException(
            status_code=400,
            detail=detail or "Referenced record does not exist.",
        )

    if pgcode == "23505":
        detail = _UNIQUE_CONSTRAINT_MESSAGES.get(constraint or "")
        if not detail:
            for name, msg in _UNIQUE_CONSTRAINT_MESSAGES.items():
                if name in message:
                    detail = msg
                    break
        return HTTPException(
            status_code=409,
            detail=detail or "Duplicate value violates a unique constraint.",
        )

    if pgcode in {"22001", "22003", "22P02", "23502"}:
        return HTTPException(status_code=400, detail=f"Invalid input value: {message}")

    lowered = message.lower()
    if "unique constraint failed" in lowered:
        return HTTPException(
            status_code=409,
            detail="Duplicate value violates a unique constraint.",
        )
    if "foreign key constraint failed" in lowered:
        return HTTPException(
            status_code=400,
            detail="Referenced record does not exist.",
        )
    if "check constraint failed" in lowered or "not null constraint failed" in lowered:
        return HTTPException(status_code=400, detail=f"Invalid input value: {message}")

    return HTTPException(status_code=400, detail=f"Database write failed: {message}")
