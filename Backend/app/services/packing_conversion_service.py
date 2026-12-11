# pyrefly: ignore [missing-import]
import logging
from datetime import date, datetime
from typing import List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session

from app.models.audit_log import AuditLog
from app.models.auth import AuthUser
from app.schemas.packing_conversion import (
    PackingConversionCreate,
    PackingConversionDeleteResponse,
    PackingConversionLegCreate,
    PackingConversionLegDeleteResponse,
    PackingConversionLegResponse,
    PackingConversionListResponse,
    PackingConversionResponse,
    PackingConversionStatusUpdate,
    PackingConversionUpdate,
)
from app.services import packing_conversion_repository as repo
from app.services.packing_conversion_validation import (
    map_db_error,
    parse_entry_date,
    resolve_leg_orders,
    validate_header_fields,
    validate_leg_fields,
    validate_list_status,
    validate_status,
)

logger = logging.getLogger(__name__)


def _iso_value(value) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return str(value)


def _user_bigint_id(current_user: AuthUser) -> Optional[int]:
    raw = (current_user.employee_id or "").strip()
    if raw and (raw.isdigit() or (raw.startswith("-") and raw[1:].isdigit())):
        return int(raw)
    return None


def _compute_waterfall_legs(
    source_bottles: int, leg_rows: List[dict]
) -> Tuple[List[PackingConversionLegResponse], int]:
    """Compute per-leg waterfall opening_bottles and remaining_source_bottles.

    DB ``balance_bottles`` is per-leg (``repack_bottles - ok_bottles - rejected_bottles``).
    Waterfall ``remaining_source_bottles`` starts at ``opening_1 = source_bottles`` and
    tracks ``opening_k - ok_bottles_k - rejected_bottles_k`` down the chain.
    """
    sorted_legs = sorted(leg_rows, key=lambda r: (int(r["leg_order"]), int(r["id"])))
    opening = int(source_bottles)
    responses: List[PackingConversionLegResponse] = []

    for row in sorted_legs:
        ok_b = int(row["ok_bottles"])
        rej_b = int(row["rejected_bottles"])
        remaining = opening - ok_b - rej_b
        responses.append(
            PackingConversionLegResponse(
                id=int(row["id"]),
                header_id=int(row["header_id"]),
                leg_order=int(row["leg_order"]),
                repack_size=int(row["repack_size"]),
                repack_type=str(row["repack_type"]),
                repack_cartons=int(row["repack_cartons"]),
                repack_bottles=int(row["repack_bottles"]),
                ok_bottles=ok_b,
                rejected_bottles=rej_b,
                balance_bottles=int(row["balance_bottles"]),
                opening_bottles=opening,
                remaining_source_bottles=remaining,
                remark=row["remark"],
            )
        )
        opening = remaining

    return responses, opening


def _build_detail_response(
    header_row: dict,
    leg_rows: List[dict],
    bottle_name: Optional[str],
) -> PackingConversionResponse:
    source_bottles = int(header_row["source_bottles"])
    legs, leaf_remaining = _compute_waterfall_legs(source_bottles, leg_rows)
    total_repack = sum(leg.repack_bottles for leg in legs)
    total_ok = sum(leg.ok_bottles for leg in legs)
    total_rejected = sum(leg.rejected_bottles for leg in legs)
    total_balance = sum(leg.balance_bottles for leg in legs)

    return PackingConversionResponse(
        id=int(header_row["id"]),
        entry_date=_iso_value(header_row["entry_date"]) or "",
        batch_id=str(header_row["batch_id"]),
        bottle_id=int(header_row["bottle_id"]),
        bottle_name=bottle_name,
        pack_size=int(header_row["pack_size"]),
        pack_type=str(header_row["pack_type"]),
        cartons=int(header_row["cartons"]),
        source_bottles=source_bottles,
        status=str(header_row["status"]),
        created_by=int(header_row["created_by"]) if header_row["created_by"] is not None else None,
        updated_by=int(header_row["updated_by"]) if header_row["updated_by"] is not None else None,
        created_at=_iso_value(header_row["created_at"]),
        updated_at=_iso_value(header_row["updated_at"]),
        leg_count=len(legs),
        repack_bottles=total_repack,
        ok_bottles=total_ok,
        rejected_bottles=total_rejected,
        balance_bottles=total_balance,
        unallocated_bottles=source_bottles - total_repack,
        leaf_remaining_bottles=leaf_remaining,
        legs=legs,
    )


def _validate_completed_transition(status_value: str, leg_rows: List[dict], source_bottles: int) -> None:
    if status_value != "completed":
        return
    if len(leg_rows) == 0:
        raise HTTPException(
            status_code=400,
            detail="Cannot mark packing conversion as 'completed' without at least one leg.",
        )
    _, leaf_remaining = _compute_waterfall_legs(source_bottles, leg_rows)
    if leaf_remaining > 0:
        raise HTTPException(
            status_code=400,
            detail=(
                "Finish the remaining balance before marking completed "
                f"(leaf_remaining_bottles={leaf_remaining})."
            ),
        )


def list_conversions(
    db: Session,
    *,
    entry_date: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    batch_id: Optional[str] = None,
    bottle_id: Optional[int] = None,
    pack_type: Optional[str] = None,
    search: Optional[str] = None,
    status_filter: Optional[str] = None,
    page: int = 1,
    page_size: Optional[int] = None,
) -> PackingConversionListResponse:
    parsed_entry_date = parse_entry_date(entry_date, "entry_date") if entry_date else None
    parsed_from = parse_entry_date(from_date, "from_date") if from_date else None
    parsed_to = parse_entry_date(to_date, "to_date") if to_date else None
    if parsed_from and parsed_to and parsed_from > parsed_to:
        raise HTTPException(
            status_code=400,
            detail="from_date must be less than or equal to to_date.",
        )

    cleaned_batch = batch_id.strip() if batch_id and batch_id.strip() else None
    cleaned_pack_type = pack_type.strip() if pack_type and pack_type.strip() else None
    cleaned_search = search.strip() if search and search.strip() else None
    normalized_status = validate_list_status(status_filter)

    raw_status = status_filter.strip().lower() if status_filter else None
    effective_page_size = page_size
    if effective_page_size is None and raw_status in {"completed", "all"}:
        effective_page_size = 50
    offset = (page - 1) * effective_page_size if effective_page_size is not None else 0

    header_rows, total = repo.list_headers(
        db,
        entry_date=parsed_entry_date,
        from_date=parsed_from,
        to_date=parsed_to,
        batch_id=cleaned_batch,
        bottle_id=bottle_id,
        pack_type=cleaned_pack_type,
        search=cleaned_search,
        status_value=normalized_status,
        limit=effective_page_size,
        offset=offset,
    )

    header_ids = [int(r["id"]) for r in header_rows]
    legs_by_header = repo.fetch_legs_for_headers(db, header_ids)

    items = [
        _build_detail_response(
            header_row,
            legs_by_header.get(int(header_row["id"]), []),
            header_row.get("bottle_name"),
        )
        for header_row in header_rows
    ]
    return PackingConversionListResponse(
        items=items,
        total=total,
        page=page,
        page_size=effective_page_size,
    )


def get_conversion(db: Session, conversion_id: int) -> PackingConversionResponse:
    header = repo.fetch_header_by_id(db, conversion_id)
    if not header:
        raise HTTPException(status_code=404, detail="Packing conversion not found.")
    legs = repo.fetch_legs_for_header(db, conversion_id)
    return _build_detail_response(header, legs, header.get("bottle_name"))


def create_conversion(
    db: Session,
    payload: PackingConversionCreate,
    current_user: AuthUser,
) -> PackingConversionResponse:
    header_data = validate_header_fields(
        entry_date=payload.entry_date,
        batch_id=payload.batch_id,
        bottle_id=payload.bottle_id,
        pack_size=payload.pack_size,
        pack_type=payload.pack_type,
        cartons=payload.cartons,
        status_value=payload.status,
        default_status="pending",
    )

    validated_legs = [
        validate_leg_fields(
            repack_size=leg.repack_size,
            repack_type=leg.repack_type,
            repack_cartons=leg.repack_cartons,
            ok_bottles=leg.ok_bottles,
            rejected_bottles=leg.rejected_bottles,
            remark=leg.remark,
            leg_order=leg.leg_order,
            label=f"leg[{idx}]",
        )
        for idx, leg in enumerate(payload.legs)
    ]
    resolved_legs = resolve_leg_orders(validated_legs)

    if not repo.bottle_exists(db, header_data["bottle_id"]):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid bottle_id '{header_data['bottle_id']}': not found in production.bottle_master.",
        )

    user_num_id = _user_bigint_id(current_user)
    try:
        header_row = repo.insert_header(
            db,
            entry_date=header_data["entry_date"],
            batch_id=header_data["batch_id"],
            bottle_id=header_data["bottle_id"],
            pack_size=header_data["pack_size"],
            pack_type=header_data["pack_type"],
            cartons=header_data["cartons"],
            status_value=header_data["status"],
            created_by=user_num_id,
            updated_by=user_num_id,
        )
        header_id = int(header_row["id"])
        leg_rows = [
            repo.insert_leg(
                db,
                header_id=header_id,
                leg_order=leg["leg_order"],
                repack_size=leg["repack_size"],
                repack_type=leg["repack_type"],
                repack_cartons=leg["repack_cartons"],
                ok_bottles=leg["ok_bottles"],
                rejected_bottles=leg["rejected_bottles"],
                remark=leg["remark"],
            )
            for leg in resolved_legs
        ]
        _validate_completed_transition(
            header_data["status"], leg_rows, int(header_row["source_bottles"])
        )
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="CREATE_PACKING_CONVERSION",
                details=(
                    f"Created packing conversion {header_id} "
                    f"(batch {header_data['batch_id']}, {len(leg_rows)} leg(s))"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc)
    except Exception as exc:
        db.rollback()
        logger.error(f"Failed to create packing conversion: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to create packing conversion: {exc}")

    bottle_name = repo.fetch_bottle_name(db, int(header_row["bottle_id"]))
    return _build_detail_response(header_row, leg_rows, bottle_name)


def update_conversion(
    db: Session,
    conversion_id: int,
    payload: PackingConversionUpdate,
    current_user: AuthUser,
) -> PackingConversionResponse:
    # TODO: Confirm whether 'completed' headers should lock edits on headers/legs;
    # currently updates are permitted (consistent with repacking.py /entries).
    existing_header = repo.fetch_header_by_id(db, conversion_id, for_update=True)
    if not existing_header:
        raise HTTPException(status_code=404, detail="Packing conversion not found.")

    header_data = validate_header_fields(
        entry_date=payload.entry_date,
        batch_id=payload.batch_id,
        bottle_id=payload.bottle_id,
        pack_size=payload.pack_size,
        pack_type=payload.pack_type,
        cartons=payload.cartons,
        status_value=payload.status,
        default_status=str(existing_header["status"]),
    )

    if not repo.bottle_exists(db, header_data["bottle_id"]):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid bottle_id '{header_data['bottle_id']}': not found in production.bottle_master.",
        )

    existing_leg_map = repo.fetch_existing_leg_map(db, conversion_id)
    seen_leg_ids = set()
    validated_legs: List[dict] = []
    for idx, leg in enumerate(payload.legs):
        if leg.id is not None:
            if leg.id in seen_leg_ids:
                raise HTTPException(
                    status_code=400,
                    detail=f"Duplicate leg id {leg.id} in legs payload.",
                )
            if leg.id not in existing_leg_map:
                raise HTTPException(
                    status_code=400,
                    detail=f"Leg id {leg.id} does not belong to packing conversion {conversion_id}.",
                )
            seen_leg_ids.add(leg.id)

        validated = validate_leg_fields(
            repack_size=leg.repack_size,
            repack_type=leg.repack_type,
            repack_cartons=leg.repack_cartons,
            ok_bottles=leg.ok_bottles,
            rejected_bottles=leg.rejected_bottles,
            remark=leg.remark,
            leg_order=leg.leg_order,
            label=f"leg[{idx}]",
        )
        validated["id"] = leg.id
        validated_legs.append(validated)

    # Compact/preserve leg_order cleanly as 1..N when legs are omitted or reordered.
    resolved_legs = resolve_leg_orders(validated_legs, compact=True)
    legs_to_delete = [leg_id for leg_id in existing_leg_map if leg_id not in seen_leg_ids]
    user_num_id = _user_bigint_id(current_user)

    try:
        updated_header = repo.update_header(
            db,
            conversion_id=conversion_id,
            entry_date=header_data["entry_date"],
            batch_id=header_data["batch_id"],
            bottle_id=header_data["bottle_id"],
            pack_size=header_data["pack_size"],
            pack_type=header_data["pack_type"],
            cartons=header_data["cartons"],
            status_value=header_data["status"],
            updated_by=user_num_id,
        )
        if not updated_header:
            raise HTTPException(status_code=404, detail="Packing conversion not found.")

        repo.delete_legs_by_ids(db, conversion_id, legs_to_delete)

        max_target_order = max((int(leg["leg_order"]) for leg in resolved_legs), default=0)
        repo.bump_leg_orders_for_header(db, conversion_id, min_target_max=max_target_order)

        resulting_legs: List[dict] = []
        for leg in resolved_legs:
            if leg["id"] is not None:
                row = repo.update_leg(
                    db,
                    header_id=conversion_id,
                    leg_id=int(leg["id"]),
                    leg_order=int(leg["leg_order"]),
                    repack_size=int(leg["repack_size"]),
                    repack_type=str(leg["repack_type"]),
                    repack_cartons=int(leg["repack_cartons"]),
                    ok_bottles=int(leg["ok_bottles"]),
                    rejected_bottles=int(leg["rejected_bottles"]),
                    remark=leg["remark"],
                )
                if not row:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Leg id {leg['id']} does not belong to packing conversion {conversion_id}.",
                    )
                resulting_legs.append(row)
            else:
                row = repo.insert_leg(
                    db,
                    header_id=conversion_id,
                    leg_order=int(leg["leg_order"]),
                    repack_size=int(leg["repack_size"]),
                    repack_type=str(leg["repack_type"]),
                    repack_cartons=int(leg["repack_cartons"]),
                    ok_bottles=int(leg["ok_bottles"]),
                    rejected_bottles=int(leg["rejected_bottles"]),
                    remark=leg["remark"],
                )
                resulting_legs.append(row)

        _validate_completed_transition(
            header_data["status"], resulting_legs, int(updated_header["source_bottles"])
        )

        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="UPDATE_PACKING_CONVERSION",
                details=(
                    f"Updated packing conversion {conversion_id} "
                    f"({len(resulting_legs)} leg(s), deleted {len(legs_to_delete)})"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc)
    except Exception as exc:
        db.rollback()
        logger.error(f"Failed to update packing conversion {conversion_id}: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to update packing conversion: {exc}")

    bottle_name = repo.fetch_bottle_name(db, int(updated_header["bottle_id"]))
    return _build_detail_response(updated_header, resulting_legs, bottle_name)


def append_leg(
    db: Session,
    conversion_id: int,
    payload: PackingConversionLegCreate,
    current_user: AuthUser,
) -> PackingConversionLegResponse:
    existing_header = repo.fetch_header_by_id(db, conversion_id, for_update=True)
    if not existing_header:
        raise HTTPException(status_code=404, detail="Packing conversion not found.")

    leg_data = validate_leg_fields(
        repack_size=payload.repack_size,
        repack_type=payload.repack_type,
        repack_cartons=payload.repack_cartons,
        ok_bottles=payload.ok_bottles,
        rejected_bottles=payload.rejected_bottles,
        remark=payload.remark,
        leg_order=payload.leg_order,
        label="leg",
    )

    user_num_id = _user_bigint_id(current_user)
    try:
        assigned_order = (
            leg_data["leg_order"]
            if leg_data["leg_order"] is not None
            else repo.next_leg_order(db, conversion_id)
        )
        leg_row = repo.insert_leg(
            db,
            header_id=conversion_id,
            leg_order=assigned_order,
            repack_size=leg_data["repack_size"],
            repack_type=leg_data["repack_type"],
            repack_cartons=leg_data["repack_cartons"],
            ok_bottles=leg_data["ok_bottles"],
            rejected_bottles=leg_data["rejected_bottles"],
            remark=leg_data["remark"],
        )
        repo.touch_header_audit(db, conversion_id=conversion_id, updated_by=user_num_id)
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="ADD_PACKING_CONVERSION_LEG",
                details=f"Added leg {leg_row['id']} to packing conversion {conversion_id}",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc)
    except Exception as exc:
        db.rollback()
        logger.error(f"Failed to append leg to packing conversion {conversion_id}: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to append leg: {exc}")

    all_legs = repo.fetch_legs_for_header(db, conversion_id)
    waterfall_legs, _ = _compute_waterfall_legs(int(existing_header["source_bottles"]), all_legs)
    for leg in waterfall_legs:
        if leg.id == int(leg_row["id"]):
            return leg
    return waterfall_legs[-1]


def delete_leg(
    db: Session,
    conversion_id: int,
    leg_id: int,
    current_user: AuthUser,
) -> PackingConversionLegDeleteResponse:
    existing_header = repo.fetch_header_by_id(db, conversion_id, for_update=True)
    if not existing_header:
        raise HTTPException(status_code=404, detail="Packing conversion not found.")

    user_num_id = _user_bigint_id(current_user)
    try:
        deleted_id = repo.delete_single_leg(db, conversion_id, leg_id)
        if deleted_id is None:
            raise HTTPException(
                status_code=404,
                detail=f"Leg {leg_id} not found for packing conversion {conversion_id}.",
            )
        compacted_rows = repo.compact_leg_orders(db, conversion_id)
        repo.touch_header_audit(db, conversion_id=conversion_id, updated_by=user_num_id)
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="DELETE_PACKING_CONVERSION_LEG",
                details=f"Deleted leg {leg_id} from packing conversion {conversion_id}",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc)
    except Exception as exc:
        db.rollback()
        logger.error(f"Failed to delete leg {leg_id} from packing conversion {conversion_id}: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to delete leg: {exc}")

    waterfall_legs, _ = _compute_waterfall_legs(
        int(existing_header["source_bottles"]), compacted_rows
    )
    return PackingConversionLegDeleteResponse(
        ok=True,
        deleted_leg_id=deleted_id,
        header_id=conversion_id,
        legs=waterfall_legs,
    )


def update_status(
    db: Session,
    conversion_id: int,
    payload: PackingConversionStatusUpdate,
    current_user: AuthUser,
) -> PackingConversionResponse:
    target_status = validate_status(payload.status)

    existing_header = repo.fetch_header_by_id(db, conversion_id, for_update=True)
    if not existing_header:
        raise HTTPException(status_code=404, detail="Packing conversion not found.")

    legs = repo.fetch_legs_for_header(db, conversion_id)
    _validate_completed_transition(
        target_status, legs, int(existing_header["source_bottles"])
    )

    user_num_id = _user_bigint_id(current_user)
    try:
        updated_header = repo.update_header_status(
            db,
            conversion_id=conversion_id,
            status_value=target_status,
            updated_by=user_num_id,
        )
        if not updated_header:
            raise HTTPException(status_code=404, detail="Packing conversion not found.")
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="UPDATE_PACKING_CONVERSION_STATUS",
                details=f"Changed packing conversion {conversion_id} status to '{target_status}'",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc)
    except Exception as exc:
        db.rollback()
        logger.error(f"Failed to update status for packing conversion {conversion_id}: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to update status: {exc}")

    return _build_detail_response(updated_header, legs, existing_header.get("bottle_name"))


def delete_conversion(
    db: Session,
    conversion_id: int,
    current_user: AuthUser,
) -> PackingConversionDeleteResponse:
    existing_header = repo.fetch_header_by_id(db, conversion_id, for_update=True)
    if not existing_header:
        raise HTTPException(status_code=404, detail="Packing conversion not found.")

    try:
        deleted = repo.delete_header_and_legs(db, conversion_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Packing conversion not found.")
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="DELETE_PACKING_CONVERSION",
                details=f"Deleted packing conversion {conversion_id}",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc)
    except Exception as exc:
        db.rollback()
        logger.error(f"Failed to delete packing conversion {conversion_id}: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to delete packing conversion: {exc}")

    return PackingConversionDeleteResponse(
        ok=True,
        message=f"Deleted packing conversion {conversion_id}",
    )
