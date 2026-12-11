# pyrefly: ignore [missing-import]
import logging
import uuid
from datetime import date, datetime
from typing import List, Optional, Tuple, Union

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.audit_log import AuditLog
from app.models.auth import AuthUser
from app.schemas.pdi import (
    PdiBatchSaveRequest,
    PdiCreate,
    PdiDeleteResponse,
    PdiListResponse,
    PdiResponse,
    PdiUpdate,
)
from app.services.entry_batch_validation import (
    validate_entry_day_chain,
    validate_int_day_ids,
)

logger = logging.getLogger(__name__)


def _sqc_table(table_name: str) -> str:
    schema = settings.sqc_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _production_table(table_name: str) -> str:
    schema = settings.production_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _pdi_table() -> str:
    return _sqc_table("pdi")


def _bottles_table() -> str:
    return _production_table("bottle_master")


def _clean_text(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    trimmed = str(value).strip()
    return trimmed or None


def _iso_value(value) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return str(value)


def _parse_date(value: Union[date, datetime, str], field_name: str) -> date:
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


def _normalize_db_status(value: Optional[str], *, default: str = "Pending") -> str:
    """Map 'pending'/'Pending' -> 'Pending' and 'completed'/'Completed' -> 'Completed'."""
    if value is None:
        return default
    cleaned = str(value).strip().lower()
    if cleaned == "pending":
        return "Pending"
    if cleaned == "completed":
        return "Completed"
    raise HTTPException(
        status_code=400,
        detail="status must be 'Pending'/'pending' or 'Completed'/'completed'.",
    )


def _normalize_list_status(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    cleaned = str(value).strip().lower()
    if cleaned == "all":
        return None
    return _normalize_db_status(cleaned)


def _validate_bottle_exists(db: Session, bottle_id: Optional[int]) -> None:
    if bottle_id is None:
        return
    if bottle_id <= 0:
        raise HTTPException(status_code=400, detail="bottle_id must be greater than 0.")
    found = db.execute(
        text(f"SELECT 1 FROM {_bottles_table()} WHERE bottle_id = :bottle_id"),
        {"bottle_id": bottle_id},
    ).fetchone()
    if not found:
        raise HTTPException(
            status_code=400,
            detail=f"bottle_id {bottle_id} does not exist in production.bottle_master.",
        )


def _compute_bottles(
    pack_size: Optional[str], cartons: Optional[int], fallback: Optional[int]
) -> Optional[int]:
    if cartons is not None and pack_size:
        try:
            ps = int(float(pack_size))
            if ps >= 0:
                return ps * cartons
        except ValueError:
            pass
    return fallback


def _validate_and_compute(
    *,
    pack_size: Optional[str],
    cartons: Optional[int],
    bottles_fallback: Optional[int],
    ok_qty: int,
    rejected: int,
    db_status: str,
) -> Tuple[Optional[int], Optional[int]]:
    if cartons is not None and cartons < 0:
        raise HTTPException(status_code=400, detail="cartons must be 0 or greater.")
    if ok_qty < 0:
        raise HTTPException(status_code=400, detail="ok_qty must be 0 or greater.")
    if rejected < 0:
        raise HTTPException(status_code=400, detail="rejected must be 0 or greater.")

    if cartons is None:
        if ok_qty + rejected > 0:
            raise HTTPException(
                status_code=400,
                detail="ok_qty + rejected cannot exceed cartons (0).",
            )
        balance: Optional[int] = None
    else:
        if ok_qty + rejected > cartons:
            raise HTTPException(
                status_code=400,
                detail=f"ok_qty + rejected ({ok_qty} + {rejected}) cannot exceed cartons ({cartons}).",
            )
        balance = cartons - ok_qty - rejected

    if db_status == "Completed" and balance is not None and balance != 0:
        raise HTTPException(
            status_code=400,
            detail="Cannot mark PDI entry as 'completed' while balance is greater than 0.",
        )

    bottles = _compute_bottles(pack_size, cartons, bottles_fallback)
    return bottles, balance


def _row_to_response(row: dict) -> PdiResponse:
    return PdiResponse(
        id=int(row["id"]),
        entry_id=str(row.get("entry_id") or ""),
        pdi_date=_iso_value(row["pdi_date"]) or "",
        batch_id=row.get("batch_id"),
        bottle_id=int(row["bottle_id"]) if row.get("bottle_id") is not None else None,
        bottle_name=row.get("bottle_name"),
        pack_size=row.get("pack_size"),
        pack_type=row.get("pack_type"),
        cartons=int(row["cartons"]) if row.get("cartons") is not None else None,
        bottles=int(row["bottles"]) if row.get("bottles") is not None else None,
        resorting_date=_iso_value(row.get("resorting_date")),
        ok_qty=int(row["ok_qty"] or 0),
        rejected=int(row["rejected"] or 0),
        balance=int(row["balance"]) if row.get("balance") is not None else None,
        remarks=row.get("remarks"),
        status=str(row.get("status") or "Pending").lower(),
        created_at=row.get("created_at"),
        updated_at=row.get("updated_at"),
    )


def _fetch_one(db: Session, pdi_id: int) -> Optional[dict]:
    row = db.execute(
        text(
            f"""
            SELECT
                p.id, p.entry_id, p.pdi_date, p.batch_id, p.bottle_id, b.bottle_name,
                p.pack_size, p.pack_type, p.cartons, p.bottles,
                p.resorting_date, p.ok_qty, p.rejected, p.balance,
                p.remarks, p.status, p.created_at, p.updated_at
            FROM {_pdi_table()} p
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = p.bottle_id
            WHERE p.id = :id
            """
        ),
        {"id": pdi_id},
    ).mappings().first()
    return dict(row) if row else None


def list_pdi(
    db: Session,
    *,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    bottle_id: Optional[int] = None,
    batch_id: Optional[str] = None,
    search: Optional[str] = None,
    status_filter: Optional[str] = None,
    page: int = 1,
    page_size: Optional[int] = None,
) -> PdiListResponse:
    parsed_from = _parse_date(from_date, "from_date") if from_date else None
    parsed_to = _parse_date(to_date, "to_date") if to_date else None
    db_status = _normalize_list_status(status_filter)

    conditions: List[str] = []
    params: dict = {}

    date_col = "p.resorting_date" if db_status == "Completed" else "p.pdi_date"
    if parsed_from is not None:
        conditions.append(f"{date_col} >= :from_date")
        params["from_date"] = parsed_from
    if parsed_to is not None:
        conditions.append(f"{date_col} <= :to_date")
        params["to_date"] = parsed_to
    if bottle_id is not None:
        conditions.append("p.bottle_id = :bottle_id")
        params["bottle_id"] = bottle_id
    if batch_id and batch_id.strip():
        conditions.append("p.batch_id = :batch_id")
        params["batch_id"] = batch_id.strip()
    if db_status is not None:
        conditions.append("p.status = :status")
        params["status"] = db_status
    if search and search.strip():
        params["search_like"] = f"%{search.strip().lower()}%"
        conditions.append(
            """(
                LOWER(COALESCE(p.batch_id, '')) LIKE :search_like
                OR LOWER(COALESCE(b.bottle_name, '')) LIKE :search_like
                OR LOWER(COALESCE(p.pack_type, '')) LIKE :search_like
                OR LOWER(COALESCE(p.remarks, '')) LIKE :search_like
            )"""
        )

    where_clause = f"WHERE {' AND '.join(conditions)}" if conditions else ""
    total = int(
        db.execute(
            text(
                f"""
                SELECT COUNT(*)
                FROM {_pdi_table()} p
                LEFT JOIN {_bottles_table()} b ON b.bottle_id = p.bottle_id
                {where_clause}
                """
            ),
            params,
        ).scalar()
        or 0
    )

    effective_page_size = page_size
    if effective_page_size is None and (status_filter or "").strip().lower() in {"completed", "all"}:
        effective_page_size = 50
    limit_clause = ""
    query_params = dict(params)
    if effective_page_size is not None:
        limit_clause = "LIMIT :limit OFFSET :offset"
        query_params["limit"] = effective_page_size
        query_params["offset"] = (page - 1) * effective_page_size

    rows = db.execute(
        text(
            f"""
            SELECT
                p.id, p.entry_id, p.pdi_date, p.batch_id, p.bottle_id, b.bottle_name,
                p.pack_size, p.pack_type, p.cartons, p.bottles,
                p.resorting_date, p.ok_qty, p.rejected, p.balance,
                p.remarks, p.status, p.created_at, p.updated_at
            FROM {_pdi_table()} p
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = p.bottle_id
            {where_clause}
            ORDER BY p.pdi_date DESC, p.entry_id ASC, p.resorting_date ASC, p.id ASC
            {limit_clause}
            """
        ),
        query_params,
    ).mappings().all()

    items = [_row_to_response(dict(r)) for r in rows]
    reported_page_size = (
        effective_page_size if effective_page_size is not None else max(total, len(items))
    )
    return PdiListResponse(
        items=items,
        total=total,
        page=page,
        page_size=reported_page_size,
    )


def get_pdi(db: Session, pdi_id: int) -> PdiResponse:
    row = _fetch_one(db, pdi_id)
    if not row:
        raise HTTPException(status_code=404, detail=f"PDI record {pdi_id} not found.")
    return _row_to_response(row)


def create_pdi(db: Session, payload: PdiCreate, current_user: AuthUser) -> PdiResponse:
    parsed_pdi_date = _parse_date(payload.pdi_date, "pdi_date")
    parsed_resorting_date = (
        _parse_date(payload.resorting_date, "resorting_date")
        if payload.resorting_date is not None and str(payload.resorting_date).strip() != ""
        else None
    )
    db_status = _normalize_db_status(payload.status, default="Pending")
    _validate_bottle_exists(db, payload.bottle_id)

    pack_size = _clean_text(str(payload.pack_size) if payload.pack_size is not None else None)
    bottles, balance = _validate_and_compute(
        pack_size=pack_size,
        cartons=payload.cartons,
        bottles_fallback=payload.bottles,
        ok_qty=payload.ok_qty,
        rejected=payload.rejected,
        db_status=db_status,
    )

    entry_id = _clean_text(payload.entry_id) or f"PDI-{uuid.uuid4().hex[:12].upper()}"
    try:
        inserted = db.execute(
            text(
                f"""
                INSERT INTO {_pdi_table()} (
                    entry_id, pdi_date, batch_id, bottle_id, pack_size, pack_type,
                    cartons, bottles, resorting_date, ok_qty, rejected,
                    balance, remarks, status, created_at, updated_at
                )
                VALUES (
                    :entry_id, :pdi_date, :batch_id, :bottle_id, :pack_size, :pack_type,
                    :cartons, :bottles, :resorting_date, :ok_qty, :rejected,
                    :balance, :remarks, :status, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                )
                RETURNING id
                """
            ),
            {
                "entry_id": entry_id,
                "pdi_date": parsed_pdi_date,
                "batch_id": _clean_text(payload.batch_id),
                "bottle_id": payload.bottle_id,
                "pack_size": pack_size,
                "pack_type": _clean_text(payload.pack_type),
                "cartons": payload.cartons,
                "bottles": bottles,
                "resorting_date": parsed_resorting_date,
                "ok_qty": payload.ok_qty,
                "rejected": payload.rejected,
                "balance": balance,
                "remarks": _clean_text(payload.remarks),
                "status": db_status,
            },
        ).scalar_one()
        pdi_id = int(inserted)
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="CREATE_PDI",
                details=f"Created PDI entry {pdi_id} (batch {_clean_text(payload.batch_id) or ''})",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=f"Failed to create PDI record: {exc}") from exc
    except Exception:
        logger.exception("Failed creating PDI record")
        db.rollback()
        raise

    return get_pdi(db, pdi_id)


def update_pdi(
    db: Session, pdi_id: int, payload: PdiUpdate, current_user: AuthUser
) -> PdiResponse:
    existing = _fetch_one(db, pdi_id)
    if not existing:
        raise HTTPException(status_code=404, detail=f"PDI record {pdi_id} not found.")

    fields_set = payload.model_fields_set
    pdi_date = (
        _parse_date(payload.pdi_date, "pdi_date")
        if "pdi_date" in fields_set and payload.pdi_date is not None
        else existing["pdi_date"]
    )
    if "resorting_date" in fields_set:
        resorting_date = (
            _parse_date(payload.resorting_date, "resorting_date")
            if payload.resorting_date is not None and str(payload.resorting_date).strip() != ""
            else None
        )
    else:
        resorting_date = existing["resorting_date"]

    batch_id = _clean_text(payload.batch_id) if "batch_id" in fields_set else existing["batch_id"]
    bottle_id = payload.bottle_id if "bottle_id" in fields_set else existing["bottle_id"]
    _validate_bottle_exists(db, bottle_id)

    pack_size = (
        _clean_text(str(payload.pack_size) if payload.pack_size is not None else None)
        if "pack_size" in fields_set
        else existing["pack_size"]
    )
    pack_type = _clean_text(payload.pack_type) if "pack_type" in fields_set else existing["pack_type"]
    cartons = payload.cartons if "cartons" in fields_set else existing["cartons"]
    ok_qty = int(payload.ok_qty if ("ok_qty" in fields_set and payload.ok_qty is not None) else (existing["ok_qty"] or 0))
    rejected = int(payload.rejected if ("rejected" in fields_set and payload.rejected is not None) else (existing["rejected"] or 0))
    remarks = _clean_text(payload.remarks) if "remarks" in fields_set else existing["remarks"]
    db_status = (
        _normalize_db_status(payload.status)
        if "status" in fields_set and payload.status is not None
        else str(existing["status"] or "Pending")
    )
    bottles_fallback = payload.bottles if "bottles" in fields_set else existing["bottles"]

    bottles, balance = _validate_and_compute(
        pack_size=pack_size,
        cartons=cartons,
        bottles_fallback=bottles_fallback,
        ok_qty=ok_qty,
        rejected=rejected,
        db_status=db_status,
    )

    try:
        db.execute(
            text(
                f"""
                UPDATE {_pdi_table()}
                SET
                    pdi_date = :pdi_date,
                    batch_id = :batch_id,
                    bottle_id = :bottle_id,
                    pack_size = :pack_size,
                    pack_type = :pack_type,
                    cartons = :cartons,
                    bottles = :bottles,
                    resorting_date = :resorting_date,
                    ok_qty = :ok_qty,
                    rejected = :rejected,
                    balance = :balance,
                    remarks = :remarks,
                    status = :status,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = :id
                """
            ),
            {
                "id": pdi_id,
                "pdi_date": pdi_date,
                "batch_id": batch_id,
                "bottle_id": bottle_id,
                "pack_size": pack_size,
                "pack_type": pack_type,
                "cartons": cartons,
                "bottles": bottles,
                "resorting_date": resorting_date,
                "ok_qty": ok_qty,
                "rejected": rejected,
                "balance": balance,
                "remarks": remarks,
                "status": db_status,
            },
        )
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="UPDATE_PDI",
                details=f"Updated PDI entry {pdi_id} (status={db_status}, cartons={cartons}, ok={ok_qty}, rejected={rejected})",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=f"Failed to update PDI record: {exc}") from exc
    except Exception:
        logger.exception("Failed updating PDI record %s", pdi_id)
        db.rollback()
        raise

    return get_pdi(db, pdi_id)


def delete_pdi(db: Session, pdi_id: int, current_user: AuthUser) -> PdiDeleteResponse:
    existing = _fetch_one(db, pdi_id)
    if not existing:
        raise HTTPException(status_code=404, detail=f"PDI record {pdi_id} not found.")
    try:
        db.execute(text(f"DELETE FROM {_pdi_table()} WHERE id = :id"), {"id": pdi_id})
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="DELETE_PDI",
                details=f"Deleted PDI entry {pdi_id}",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        logger.exception("Failed deleting PDI record %s", pdi_id)
        db.rollback()
        raise
    return PdiDeleteResponse(ok=True, message=f"PDI record {pdi_id} deleted.")


def delete_pdi_by_entry_id(
    db: Session, entry_id: str, current_user: AuthUser
) -> PdiDeleteResponse:
    clean_entry_id = _clean_text(entry_id)
    if not clean_entry_id:
        raise HTTPException(status_code=400, detail="entry_id is required.")
    existing = _fetch_by_entry_id(db, clean_entry_id)
    if not existing:
        raise HTTPException(
            status_code=404, detail=f"PDI entry {clean_entry_id} not found."
        )
    try:
        db.execute(
            text(f"DELETE FROM {_pdi_table()} WHERE entry_id = :entry_id"),
            {"entry_id": clean_entry_id},
        )
        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="DELETE_PDI_ENTRY",
                details=(
                    f"Deleted PDI entry {clean_entry_id} "
                    f"({len(existing)} day(s))"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        logger.exception("Failed deleting PDI entry %s", clean_entry_id)
        db.rollback()
        raise
    return PdiDeleteResponse(
        ok=True, message=f"PDI entry {clean_entry_id} deleted."
    )


def _fetch_by_entry_id(db: Session, entry_id: str) -> List[dict]:
    rows = db.execute(
        text(
            f"""
            SELECT
                p.id, p.entry_id, p.pdi_date, p.batch_id, p.bottle_id, b.bottle_name,
                p.pack_size, p.pack_type, p.cartons, p.bottles,
                p.resorting_date, p.ok_qty, p.rejected, p.balance,
                p.remarks, p.status, p.created_at, p.updated_at
            FROM {_pdi_table()} p
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = p.bottle_id
            WHERE p.entry_id = :entry_id
            ORDER BY p.resorting_date ASC, p.id ASC
            """
        ),
        {"entry_id": entry_id},
    ).mappings().all()
    return [dict(r) for r in rows]


def save_pdi_batch(
    db: Session, payload: PdiBatchSaveRequest, current_user: AuthUser
) -> List[PdiResponse]:
    parsed_pdi_date = _parse_date(payload.pdi_date, "pdi_date")
    db_status = _normalize_db_status(payload.status, default="Pending")
    _validate_bottle_exists(db, payload.bottle_id)

    batch_id = _clean_text(payload.batch_id)
    pack_size = _clean_text(str(payload.pack_size) if payload.pack_size is not None else None)
    pack_type = _clean_text(payload.pack_type)
    entry_id = _clean_text(payload.entry_id) or f"PDI-{uuid.uuid4().hex[:12].upper()}"

    validated_days = validate_entry_day_chain(
        payload.days, is_completed=(db_status == "Completed")
    )

    existing_rows = _fetch_by_entry_id(db, entry_id)
    existing_ids = [int(r["id"]) for r in existing_rows]
    resolved_ids, deleted_ids = validate_int_day_ids(validated_days, existing_ids)

    try:
        for idx, day in enumerate(validated_days):
            bottles = _compute_bottles(pack_size, day.cartons, None)
            row_id = resolved_ids[idx]
            params = {
                "entry_id": entry_id,
                "pdi_date": parsed_pdi_date,
                "batch_id": batch_id,
                "bottle_id": payload.bottle_id,
                "pack_size": pack_size,
                "pack_type": pack_type,
                "cartons": day.cartons,
                "bottles": bottles,
                "resorting_date": day.resorting_date,
                "ok_qty": day.ok_cartons,
                "rejected": day.rejected_cartons,
                "balance": day.balance,
                "remarks": day.remarks,
                "status": db_status,
            }
            if row_id is not None:
                params["id"] = row_id
                db.execute(
                    text(
                        f"""
                        UPDATE {_pdi_table()}
                        SET
                            entry_id = :entry_id,
                            pdi_date = :pdi_date,
                            batch_id = :batch_id,
                            bottle_id = :bottle_id,
                            pack_size = :pack_size,
                            pack_type = :pack_type,
                            cartons = :cartons,
                            bottles = :bottles,
                            resorting_date = :resorting_date,
                            ok_qty = :ok_qty,
                            rejected = :rejected,
                            balance = :balance,
                            remarks = :remarks,
                            status = :status,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = :id AND entry_id = :entry_id
                        """
                    ),
                    params,
                )
            else:
                db.execute(
                    text(
                        f"""
                        INSERT INTO {_pdi_table()} (
                            entry_id, pdi_date, batch_id, bottle_id, pack_size, pack_type,
                            cartons, bottles, resorting_date, ok_qty, rejected,
                            balance, remarks, status, created_at, updated_at
                        )
                        VALUES (
                            :entry_id, :pdi_date, :batch_id, :bottle_id, :pack_size, :pack_type,
                            :cartons, :bottles, :resorting_date, :ok_qty, :rejected,
                            :balance, :remarks, :status, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                        )
                        """
                    ),
                    params,
                )

        for del_id in deleted_ids:
            db.execute(
                text(f"DELETE FROM {_pdi_table()} WHERE id = :id AND entry_id = :entry_id"),
                {"id": del_id, "entry_id": entry_id},
            )

        db.add(
            AuditLog(
                user_id=current_user.employee_id,
                action="SAVE_PDI_BATCH",
                details=(
                    f"Saved PDI entry_id={entry_id} ({len(validated_days)} day(s), "
                    f"deleted={len(deleted_ids)}, status={db_status})"
                ),
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except (IntegrityError, DataError) as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=f"Failed to save PDI batch: {exc}") from exc
    except Exception:
        logger.exception("Failed saving PDI batch %s", entry_id)
        db.rollback()
        raise

    return [_row_to_response(r) for r in _fetch_by_entry_id(db, entry_id)]
