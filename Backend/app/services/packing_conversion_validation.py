# pyrefly: ignore [missing-import]
from datetime import date, datetime
from typing import Dict, Iterable, List, Optional, Tuple, Union

from fastapi import HTTPException

ALLOWED_STATUSES: Tuple[str, ...] = ("pending", "completed")
ALLOWED_LIST_STATUSES: Tuple[str, ...] = ("pending", "completed", "all")
BATCH_ID_MAX_LEN = 64
PACK_TYPE_MAX_LEN = 32

_CHECK_CONSTRAINT_MESSAGES: Dict[str, str] = {
    "packing_conversion_headers_pack_size_check": "pack_size must be greater than 0.",
    "packing_conversion_headers_cartons_check": "cartons must be greater than 0.",
    "packing_conversion_headers_status_check": "status must be 'pending' or 'completed'.",
    "packing_conversion_legs_leg_order_check": "leg_order must be 1 or greater.",
    "packing_conversion_legs_repack_size_check": "repack_size must be greater than 0.",
    "packing_conversion_legs_repack_cartons_check": "repack_cartons must be 0 or greater.",
    "packing_conversion_legs_ok_bottles_check": "ok_bottles must be 0 or greater.",
    "packing_conversion_legs_rejected_bottles_check": "rejected_bottles must be 0 or greater.",
    "chk_packing_conversion_leg_balance": (
        "ok_bottles + rejected_bottles cannot exceed repack_size * repack_cartons."
    ),
}

_FK_CONSTRAINT_MESSAGES: Dict[str, str] = {
    "packing_conversion_headers_bottle_id_fkey": (
        "bottle_id does not exist in production.bottle_master."
    ),
    "packing_conversion_legs_header_id_fkey": (
        "header_id does not exist in sqc.packing_conversion_headers."
    ),
}

_UNIQUE_CONSTRAINT_MESSAGES: Dict[str, str] = {
    "uq_packing_conversion_leg_order": (
        "leg_order must be unique within the same packing conversion header."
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
    entry_date: Union[date, datetime, str],
    batch_id: Optional[str],
    bottle_id: int,
    pack_size: int,
    pack_type: Optional[str],
    cartons: int,
    status_value: Optional[str],
    default_status: Optional[str] = "pending",
) -> dict:
    parsed_date = parse_entry_date(entry_date, "entry_date")
    # Batch ID is optional: leave it blank when the operator has none.
    cleaned_batch_id = clean_optional_text(batch_id) or ""
    if cleaned_batch_id and len(cleaned_batch_id) > BATCH_ID_MAX_LEN:
        raise HTTPException(
            status_code=400,
            detail=f"batch_id must be at most {BATCH_ID_MAX_LEN} characters.",
        )
    cleaned_pack_type = validate_required_varchar(pack_type, "pack_type", PACK_TYPE_MAX_LEN)

    if bottle_id <= 0:
        raise HTTPException(status_code=400, detail="bottle_id must be a positive integer.")
    if pack_size <= 0:
        raise HTTPException(status_code=400, detail="pack_size must be greater than 0.")
    if cartons <= 0:
        raise HTTPException(status_code=400, detail="cartons must be greater than 0.")

    normalized_status = validate_status(status_value, default=default_status)

    return {
        "entry_date": parsed_date,
        "batch_id": cleaned_batch_id,
        "bottle_id": int(bottle_id),
        "pack_size": int(pack_size),
        "pack_type": cleaned_pack_type,
        "cartons": int(cartons),
        "status": normalized_status,
    }


def validate_leg_fields(
    *,
    repack_size: int,
    repack_type: Optional[str],
    repack_cartons: int,
    ok_bottles: Optional[int],
    rejected_bottles: Optional[int],
    remark: Optional[str],
    leg_order: Optional[int],
    label: str = "leg",
) -> dict:
    cleaned_repack_type = validate_required_varchar(repack_type, "repack_type", PACK_TYPE_MAX_LEN)
    if repack_size <= 0:
        raise HTTPException(status_code=400, detail=f"{label}: repack_size must be greater than 0.")
    if repack_cartons < 0:
        raise HTTPException(
            status_code=400, detail=f"{label}: repack_cartons must be 0 or greater."
        )

    ok = 0 if ok_bottles is None else int(ok_bottles)
    rejected = 0 if rejected_bottles is None else int(rejected_bottles)
    if ok < 0:
        raise HTTPException(status_code=400, detail=f"{label}: ok_bottles must be 0 or greater.")
    if rejected < 0:
        raise HTTPException(
            status_code=400, detail=f"{label}: rejected_bottles must be 0 or greater."
        )

    repack_bottles = int(repack_size) * int(repack_cartons)
    if ok + rejected > repack_bottles:
        raise HTTPException(
            status_code=400,
            detail=(
                f"{label}: ok_bottles + rejected_bottles ({ok} + {rejected}) "
                f"cannot exceed repack_bottles ({repack_bottles})."
            ),
        )

    if leg_order is not None and int(leg_order) < 1:
        raise HTTPException(status_code=400, detail=f"{label}: leg_order must be 1 or greater.")

    return {
        "leg_order": int(leg_order) if leg_order is not None else None,
        "repack_size": int(repack_size),
        "repack_type": cleaned_repack_type,
        "repack_cartons": int(repack_cartons),
        "ok_bottles": ok,
        "rejected_bottles": rejected,
        "remark": clean_optional_text(remark),
    }


def resolve_leg_orders(legs: Iterable[dict], *, compact: bool = False) -> List[dict]:
    """Validate explicit leg_order values and assign/compact 1..N leg_order values."""
    leg_list = list(legs)
    seen_orders = set()
    for leg in leg_list:
        order = leg.get("leg_order")
        if order is not None:
            if order in seen_orders:
                raise HTTPException(
                    status_code=409,
                    detail=f"Duplicate leg_order {order} in legs payload.",
                )
            seen_orders.add(order)

    if compact:
        resolved: List[dict] = []
        for idx, leg in enumerate(leg_list, start=1):
            item = dict(leg)
            item["leg_order"] = idx
            resolved.append(item)
        return resolved

    next_order = 1
    resolved = []
    for leg in leg_list:
        item = dict(leg)
        if item.get("leg_order") is None:
            while next_order in seen_orders:
                next_order += 1
            item["leg_order"] = next_order
            seen_orders.add(next_order)
            next_order += 1
        resolved.append(item)
    return resolved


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
            detail="leg_order must be unique within the same packing conversion header.",
        )
    if "foreign key constraint failed" in lowered:
        return HTTPException(
            status_code=400,
            detail="Referenced record does not exist.",
        )
    if "check constraint failed" in lowered or "not null constraint failed" in lowered:
        return HTTPException(status_code=400, detail=f"Invalid input value: {message}")

    return HTTPException(status_code=400, detail=f"Database write failed: {message}")
