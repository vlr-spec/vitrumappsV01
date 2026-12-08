# pyrefly: ignore [missing-import]
import logging
import uuid
from datetime import date, datetime
from typing import List, Optional

from fastapi import HTTPException
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session

from app.models.audit_log import AuditLog
from app.models.auth import AuthUser
from app.schemas.returned_stock import (
    ReturnedStockBatchSaveRequest,
    ReturnedStockCreate,
    ReturnedStockDeleteResponse,
    ReturnedStockListResponse,
    ReturnedStockResponse,
    ReturnedStockUpdate,
)
from app.services import returned_stock_repository as repo
from app.services.entry_batch_validation import (
    validate_entry_day_chain,
    validate_int_day_ids,
)
from app.services.returned_stock_validation import (
    clean_optional_text,
    deduplicate_defect_ids,
    map_db_error,
    parse_defect_ids_query,
    parse_entry_date,
    validate_header_fields,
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


def _build_response(
    header_row: dict,
    bottle_name: Optional[str],
    defect_ids: List[int],
    defect_names: List[str],
) -> ReturnedStockResponse:
    return ReturnedStockResponse(
        id=int(header_row["id"]),
        entry_id=str(header_row.get("entry_id") or ""),
        entry_date=_iso_value(header_row["entry_date"]) or "",
        batch_id=str(header_row.get("batch_id") or ""),
        bottle_id=int(header_row["bottle_id"]),
        bottle_name=bottle_name,
        pack_size=int(header_row["pack_size"]),
        pack_type=str(header_row.get("pack_type") or ""),
        cartons=int(header_row["cartons"]),
        bottles=int(header_row["bottles"]),
        resorting_date=_iso_value(header_row.get("resorting_date")),
        ok_cartons=int(header_row["ok_cartons"]),
        rejected_cartons=int(header_row["rejected_cartons"]),
        balance_cartons=int(header_row["balance_cartons"]),
        remarks=header_row.get("remarks"),
        status=str(header_row["status"]),
        defect_ids=defect_ids,
        defect_names=defect_names,
        created_at=header_row.get("created_at"),
        updated_at=header_row.get("updated_at"),
    )


def _validate_references_exist(
    db: Session, bottle_id: int, defect_ids: List[int]
) -> None:
    if not repo.bottle_exists(db, bottle_id):
        raise HTTPException(
            status_code=400,
            detail=f"bottle_id {bottle_id} does not exist in production.bottle_master.",
        )
    if defect_ids:
        existing = repo.fetch_existing_defect_ids(db, defect_ids)
        missing = [did for did in defect_ids if did not in existing]
        if missing:
            raise HTTPException(
                status_code=400,
                detail=f"defect_ids {missing} do not exist in hpr.defect_master.",
            )


def _require_completed_zero_balance(
    *, status_value: str, cartons: int, ok_cartons: int, rejected_cartons: int
) -> None:
    if status_value == "completed" and (cartons - ok_cartons - rejected_cartons) != 0:
        raise HTTPException(
            status_code=400,
            detail=(
                "Cannot mark Returned Stock record as 'completed' while balance_cartons "
                "is greater than 0."
            ),
        )


def list_returned_stock(
    db: Session,
    *,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    bottle_id: Optional[int] = None,
    batch_id: Optional[str] = None,
    defect_ids_raw: Optional[List[str]] = None,
    search: Optional[str] = None,
    status_filter: Optional[str] = None,
    page: int = 1,
    page_size: Optional[int] = None,
) -> ReturnedStockListResponse:
    parsed_from = parse_entry_date(from_date, "from_date") if from_date else None
    parsed_to = parse_entry_date(to_date, "to_date") if to_date else None
    status_value = validate_list_status(status_filter)
    filter_defect_ids = parse_defect_ids_query(defect_ids_raw)

    effective_page_size = page_size
    if effective_page_size is None and status_filter in {"completed", "all"}:
        effective_page_size = 50
    limit = effective_page_size
    offset = (page - 1) * limit if limit is not None else 0

    header_rows, total = repo.list_headers(
        db,
        from_date=parsed_from,
        to_date=parsed_to,
        bottle_id=bottle_id,
        batch_id=clean_optional_text(batch_id),
        defect_ids=filter_defect_ids,
        search=clean_optional_text(search),
        status_value=status_value,
        limit=limit,
        offset=offset,
    )

    header_ids = [int(r["id"]) for r in header_rows]
    defects_by_header = repo.fetch_defects_for_headers(db, header_ids)

    items = [
        _build_response(
            row,
            row.get("bottle_name"),
            *defects_by_header.get(int(row["id"]), ([], [])),
        )
        for row in header_rows
    ]
    reported_page_size = effective_page_size if effective_page_size is not None else max(total, len(items))
    return ReturnedStockListResponse(
        items=items,
        total=total,
        page=page,
        page_size=reported_page_size,
    )


def get_returned_stock(db: Session, header_id: int) -> ReturnedStockResponse:
    header_row = repo.fetch_header_by_id(db, header_id)
    if not header_row:
        raise HTTPException(
            status_code=404,
            detail=f"Returned Stock record {header_id} not found.",
        )
    defect_ids, defect_names = repo.fetch_defects_for_header(db, header_id)
    return _build_response(
        header_row,
        header_row.get("bottle_name"),
        defect_ids,
        defect_names,
    )


def create_returned_stock(
    db: Session,
    payload: ReturnedStockCreate,
    current_user: AuthUser,
) -> ReturnedStockResponse:
    parsed_entry_date = parse_entry_date(payload.entry_date, "entry_date")
    parsed_resorting_date = (
        parse_entry_date(payload.resorting_date, "resorting_date")
        if payload.resorting_date is not None
        else parsed_entry_date
    )
    status_value = validate_status(payload.status, default="pending")
    (
        batch_id,
        pack_size,
        pack_type,
        cartons,
        ok_cartons,
        rejected_cartons,
        remarks,
    ) = validate_header_fields(
        batch_id=payload.batch_id,
        bottle_id=payload.bottle_id,
        pack_size=payload.pack_size,
        pack_type=payload.pack_type,
        cartons=payload.cartons,
        ok_cartons=payload.ok_cartons,
        rejected_cartons=payload.rejected_cartons,
        remarks=payload.remarks,
    )
    _require_completed_zero_balance(
        status_value=status_value,
        cartons=cartons,
        ok_cartons=ok_cartons,
        rejected_cartons=rejected_cartons,
    )
    unique_defect_ids = deduplicate_defect_ids(payload.defect_ids)
    _validate_references_exist(db, payload.bottle_id, unique_defect_ids)
    entry_id = clean_optional_text(payload.entry_id) or f"RS-{uuid.uuid4().hex[:12].upper()}"

    try:
        header_row = repo.insert_header(
            db,
            entry_id=entry_id,
            entry_date=parsed_entry_date,
            batch_id=batch_id,
            bottle_id=payload.bottle_id,
            pack_size=pack_size,
            pack_type=pack_type,
            cartons=cartons,
            resorting_date=parsed_resorting_date,
            ok_cartons=ok_cartons,
            rejected_cartons=rejected_cartons,
            remarks=remarks,
            status_value=status_value,
        )
        header_id = int(header_row["id"])
        if unique_defect_ids:
            repo.insert_defects(db, header_id, unique_defect_ids)

        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="CREATE_RETURNED_STOCK",
                details=(
                    f"Created returned stock {header_id} "
                    f"(batch {batch_id}, {cartons} cartons, {len(unique_defect_ids)} defects)"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc) from exc
    except Exception:
        logger.exception("Failed creating returned stock header")
        db.rollback()
        raise

    bottle_name = repo.fetch_bottle_name(db, payload.bottle_id)
    defect_ids, defect_names = repo.fetch_defects_for_header(db, header_id)
    return _build_response(header_row, bottle_name, defect_ids, defect_names)


def update_returned_stock(
    db: Session,
    header_id: int,
    payload: ReturnedStockUpdate,
    current_user: AuthUser,
) -> ReturnedStockResponse:
    existing = repo.fetch_header_by_id(db, header_id, for_update=True)
    if not existing:
        raise HTTPException(
            status_code=404,
            detail=f"Returned Stock record {header_id} not found.",
        )

    parsed_entry_date = parse_entry_date(payload.entry_date, "entry_date")
    parsed_resorting_date = (
        parse_entry_date(payload.resorting_date, "resorting_date")
        if payload.resorting_date is not None
        else parse_entry_date(existing["resorting_date"], "resorting_date")
    )
    status_value = validate_status(payload.status)
    (
        batch_id,
        pack_size,
        pack_type,
        cartons,
        ok_cartons,
        rejected_cartons,
        remarks,
    ) = validate_header_fields(
        batch_id=payload.batch_id,
        bottle_id=payload.bottle_id,
        pack_size=payload.pack_size,
        pack_type=payload.pack_type,
        cartons=payload.cartons,
        ok_cartons=payload.ok_cartons,
        rejected_cartons=payload.rejected_cartons,
        remarks=payload.remarks,
    )
    _require_completed_zero_balance(
        status_value=status_value,
        cartons=cartons,
        ok_cartons=ok_cartons,
        rejected_cartons=rejected_cartons,
    )
    unique_defect_ids = deduplicate_defect_ids(payload.defect_ids)
    _validate_references_exist(db, payload.bottle_id, unique_defect_ids)

    try:
        header_row = repo.update_header(
            db,
            header_id,
            entry_date=parsed_entry_date,
            batch_id=batch_id,
            bottle_id=payload.bottle_id,
            pack_size=pack_size,
            pack_type=pack_type,
            cartons=cartons,
            resorting_date=parsed_resorting_date,
            ok_cartons=ok_cartons,
            rejected_cartons=rejected_cartons,
            remarks=remarks,
            status_value=status_value,
        )
        repo.sync_defects(db, header_id, unique_defect_ids)

        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="UPDATE_RETURNED_STOCK",
                details=(
                    f"Updated returned stock {header_id}: "
                    f"status={status_value}, cartons={cartons}, ok={ok_cartons}, "
                    f"rejected={rejected_cartons}, defects={unique_defect_ids}"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc) from exc
    except Exception:
        logger.exception("Failed updating returned stock header %s", header_id)
        db.rollback()
        raise

    bottle_name = repo.fetch_bottle_name(db, payload.bottle_id)
    defect_ids, defect_names = repo.fetch_defects_for_header(db, header_id)
    return _build_response(header_row, bottle_name, defect_ids, defect_names)


def delete_returned_stock(
    db: Session,
    header_id: int,
    current_user: AuthUser,
) -> ReturnedStockDeleteResponse:
    existing = repo.fetch_header_by_id(db, header_id, for_update=True)
    if not existing:
        raise HTTPException(
            status_code=404,
            detail=f"Returned Stock record {header_id} not found.",
        )

    try:
        deleted = repo.delete_header(db, header_id)
        if not deleted:
            raise HTTPException(
                status_code=404,
                detail=f"Returned Stock record {header_id} not found.",
            )
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="DELETE_RETURNED_STOCK",
                details=f"Deleted returned stock {header_id} (batch {existing.get('batch_id')})",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc) from exc
    except Exception:
        logger.exception("Failed deleting returned stock header %s", header_id)
        db.rollback()
        raise

    return ReturnedStockDeleteResponse(
        ok=True,
        message=f"Returned Stock record {header_id} deleted.",
    )


def delete_returned_stock_by_entry_id(
    db: Session,
    entry_id: str,
    current_user: AuthUser,
) -> ReturnedStockDeleteResponse:
    clean_entry_id = clean_optional_text(entry_id)
    if not clean_entry_id:
        raise HTTPException(status_code=400, detail="entry_id is required.")
    existing = repo.fetch_headers_by_entry_id(db, clean_entry_id, for_update=True)
    if not existing:
        raise HTTPException(
            status_code=404,
            detail=f"Returned Stock entry {clean_entry_id} not found.",
        )

    try:
        deleted = repo.delete_headers_by_entry_id(db, clean_entry_id)
        if deleted == 0:
            raise HTTPException(
                status_code=404,
                detail=f"Returned Stock entry {clean_entry_id} not found.",
            )
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="DELETE_RETURNED_STOCK_ENTRY",
                details=(
                    f"Deleted returned stock entry {clean_entry_id} "
                    f"({deleted} day(s))"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc) from exc
    except Exception:
        logger.exception("Failed deleting returned stock entry %s", clean_entry_id)
        db.rollback()
        raise

    return ReturnedStockDeleteResponse(
        ok=True,
        message=f"Returned Stock entry {clean_entry_id} deleted.",
    )


def save_returned_stock_batch(
    db: Session,
    payload: ReturnedStockBatchSaveRequest,
    current_user: AuthUser,
) -> List[ReturnedStockResponse]:
    parsed_entry_date = parse_entry_date(payload.entry_date, "entry_date")
    status_value = validate_status(payload.status, default="pending")
    validated_days = validate_entry_day_chain(
        payload.days, is_completed=(status_value == "completed")
    )

    day1 = validated_days[0]
    (
        batch_id,
        pack_size,
        pack_type,
        _cartons,
        _ok,
        _rej,
        _remarks,
    ) = validate_header_fields(
        batch_id=payload.batch_id,
        bottle_id=payload.bottle_id,
        pack_size=payload.pack_size,
        pack_type=payload.pack_type,
        cartons=day1.cartons,
        ok_cartons=day1.ok_cartons,
        rejected_cartons=day1.rejected_cartons,
        remarks=day1.remarks,
    )
    unique_defect_ids = deduplicate_defect_ids(payload.defect_ids)
    _validate_references_exist(db, payload.bottle_id, unique_defect_ids)

    entry_id = clean_optional_text(payload.entry_id) or f"RS-{uuid.uuid4().hex[:12].upper()}"
    existing_rows = repo.fetch_headers_by_entry_id(db, entry_id, for_update=True)
    existing_ids = [int(r["id"]) for r in existing_rows]

    # Ensure day 1 stays updated in place if caller passed an existing entry_id without days[0].id.
    if existing_ids and validated_days[0].row_id is None:
        claimed_elsewhere = {
            int(d.row_id)
            for d in validated_days[1:]
            if d.row_id is not None and str(d.row_id).strip()
        }
        if existing_ids[0] not in claimed_elsewhere:
            validated_days[0].row_id = existing_ids[0]

    resolved_ids, deleted_ids = validate_int_day_ids(validated_days, existing_ids)

    try:
        day1_header_id: Optional[int] = None
        for idx, day in enumerate(validated_days):
            row_id = resolved_ids[idx]
            if row_id is not None:
                header_row = repo.update_header(
                    db,
                    row_id,
                    entry_date=parsed_entry_date,
                    batch_id=batch_id,
                    bottle_id=payload.bottle_id,
                    pack_size=pack_size,
                    pack_type=pack_type,
                    cartons=day.cartons,
                    resorting_date=day.resorting_date,
                    ok_cartons=day.ok_cartons,
                    rejected_cartons=day.rejected_cartons,
                    remarks=day.remarks,
                    status_value=status_value,
                )
            else:
                header_row = repo.insert_header(
                    db,
                    entry_id=entry_id,
                    entry_date=parsed_entry_date,
                    batch_id=batch_id,
                    bottle_id=payload.bottle_id,
                    pack_size=pack_size,
                    pack_type=pack_type,
                    cartons=day.cartons,
                    resorting_date=day.resorting_date,
                    ok_cartons=day.ok_cartons,
                    rejected_cartons=day.rejected_cartons,
                    remarks=day.remarks,
                    status_value=status_value,
                )
            if idx == 0:
                day1_header_id = int(header_row["id"])

        if day1_header_id is not None:
            repo.sync_defects(db, day1_header_id, unique_defect_ids)

        for del_id in deleted_ids:
            repo.delete_header(db, del_id)

        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="SAVE_RETURNED_STOCK_BATCH",
                details=(
                    f"Saved returned stock entry_id={entry_id} ({len(validated_days)} day(s), "
                    f"deleted={len(deleted_ids)}, status={status_value}, defects={unique_defect_ids})"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise map_db_error(exc) from exc
    except Exception:
        logger.exception("Failed saving returned stock batch %s", entry_id)
        db.rollback()
        raise

    rows = repo.fetch_headers_by_entry_id(db, entry_id)
    header_ids = [int(r["id"]) for r in rows]
    defects_by_header = repo.fetch_defects_for_headers(db, header_ids)
    return [
        _build_response(
            r,
            r.get("bottle_name"),
            *defects_by_header.get(int(r["id"]), ([], [])),
        )
        for r in rows
    ]
