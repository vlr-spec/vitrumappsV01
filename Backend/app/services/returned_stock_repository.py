# pyrefly: ignore [missing-import]
from datetime import date
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from app.core.config import settings


def _sqc_table(table_name: str) -> str:
    schema = settings.sqc_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _production_table(table_name: str) -> str:
    schema = settings.production_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _hpr_table(table_name: str) -> str:
    schema = settings.hpr_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _headers_table() -> str:
    return _sqc_table("returned_stock_headers")


def _defects_link_table() -> str:
    return _sqc_table("returned_stock_defects")


def _bottles_table() -> str:
    return _production_table("bottle_master")


def _defect_master_table() -> str:
    return _hpr_table("defect_master")


def _is_postgres(db: Session) -> bool:
    bind = db.get_bind()
    return bind is not None and bind.dialect.name.startswith("postgresql")


def bottle_exists(db: Session, bottle_id: int) -> bool:
    row = db.execute(
        text(f"SELECT 1 FROM {_bottles_table()} WHERE bottle_id = :bottle_id"),
        {"bottle_id": bottle_id},
    ).fetchone()
    return row is not None


def fetch_bottle_name(db: Session, bottle_id: int) -> Optional[str]:
    row = db.execute(
        text(f"SELECT bottle_name FROM {_bottles_table()} WHERE bottle_id = :bottle_id"),
        {"bottle_id": bottle_id},
    ).fetchone()
    return str(row[0]) if row and row[0] is not None else None


def fetch_existing_defect_ids(db: Session, defect_ids: List[int]) -> Set[int]:
    if not defect_ids:
        return set()
    rows = db.execute(
        text(
            f"SELECT defect_id FROM {_defect_master_table()} "
            "WHERE defect_id IN :defect_ids"
        ).bindparams(bindparam("defect_ids", expanding=True)),
        {"defect_ids": defect_ids},
    ).fetchall()
    return {int(r[0]) for r in rows}


def fetch_header_by_id(db: Session, header_id: int, *, for_update: bool = False) -> Optional[dict]:
    lock_clause = " FOR UPDATE OF h" if for_update and _is_postgres(db) else ""
    row = db.execute(
        text(
            f"""
            SELECT
                h.id, h.entry_id, h.entry_date, h.batch_id, h.bottle_id, b.bottle_name,
                h.pack_size, h.pack_type, h.cartons, h.bottles,
                h.resorting_date, h.ok_cartons, h.rejected_cartons, h.balance_cartons,
                h.remarks, h.status, h.created_at, h.updated_at
            FROM {_headers_table()} h
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
            WHERE h.id = :id
            {lock_clause}
            """
        ),
        {"id": header_id},
    ).mappings().first()
    return dict(row) if row else None


def fetch_headers_by_entry_id(
    db: Session, entry_id: str, *, for_update: bool = False
) -> List[dict]:
    lock_clause = " FOR UPDATE OF h" if for_update and _is_postgres(db) else ""
    rows = db.execute(
        text(
            f"""
            SELECT
                h.id, h.entry_id, h.entry_date, h.batch_id, h.bottle_id, b.bottle_name,
                h.pack_size, h.pack_type, h.cartons, h.bottles,
                h.resorting_date, h.ok_cartons, h.rejected_cartons, h.balance_cartons,
                h.remarks, h.status, h.created_at, h.updated_at
            FROM {_headers_table()} h
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
            WHERE h.entry_id = :entry_id
            ORDER BY h.resorting_date ASC, h.id ASC
            {lock_clause}
            """
        ),
        {"entry_id": entry_id},
    ).mappings().all()
    return [dict(r) for r in rows]


def fetch_defects_for_header(db: Session, header_id: int) -> Tuple[List[int], List[str]]:
    rows = db.execute(
        text(
            f"""
            SELECT sd.defect_id, dm.defect_name
            FROM {_defects_link_table()} sd
            JOIN {_defect_master_table()} dm ON dm.defect_id = sd.defect_id
            WHERE sd.header_id = :header_id
            ORDER BY sd.defect_id ASC
            """
        ),
        {"header_id": header_id},
    ).mappings().all()
    defect_ids: List[int] = []
    defect_names: List[str] = []
    for r in rows:
        defect_ids.append(int(r["defect_id"]))
        if r["defect_name"] is not None:
            defect_names.append(str(r["defect_name"]))
    return defect_ids, defect_names


def fetch_defects_for_headers(
    db: Session, header_ids: List[int]
) -> Dict[int, Tuple[List[int], List[str]]]:
    if not header_ids:
        return {}
    rows = db.execute(
        text(
            f"""
            SELECT sd.header_id, sd.defect_id, dm.defect_name
            FROM {_defects_link_table()} sd
            JOIN {_defect_master_table()} dm ON dm.defect_id = sd.defect_id
            WHERE sd.header_id IN :header_ids
            ORDER BY sd.header_id ASC, sd.defect_id ASC
            """
        ).bindparams(bindparam("header_ids", expanding=True)),
        {"header_ids": header_ids},
    ).mappings().all()
    grouped: Dict[int, Tuple[List[int], List[str]]] = {
        hid: ([], []) for hid in header_ids
    }
    for r in rows:
        hid = int(r["header_id"])
        ids, names = grouped.setdefault(hid, ([], []))
        ids.append(int(r["defect_id"]))
        if r["defect_name"] is not None:
            names.append(str(r["defect_name"]))
    return grouped


def _build_list_where(
    *,
    from_date: Optional[date] = None,
    to_date: Optional[date] = None,
    bottle_id: Optional[int] = None,
    batch_id: Optional[str] = None,
    defect_ids: Optional[List[int]] = None,
    search: Optional[str] = None,
    status_value: Optional[str] = None,
) -> Tuple[str, dict, List]:
    conditions: List[str] = []
    params: dict = {}
    expanding_params: List = []

    date_col = "h.resorting_date" if status_value == "completed" else "h.entry_date"
    if from_date is not None:
        conditions.append(f"{date_col} >= :from_date")
        params["from_date"] = from_date
    if to_date is not None:
        conditions.append(f"{date_col} <= :to_date")
        params["to_date"] = to_date
    if bottle_id is not None:
        conditions.append("h.bottle_id = :bottle_id")
        params["bottle_id"] = bottle_id
    if batch_id:
        conditions.append("h.batch_id = :batch_id")
        params["batch_id"] = batch_id
    if status_value is not None:
        conditions.append("h.status = :status")
        params["status"] = status_value
    if defect_ids:
        conditions.append(
            f"""EXISTS (
                SELECT 1 FROM {_defects_link_table()} sd
                WHERE sd.header_id = h.id
                  AND sd.defect_id IN :filter_defect_ids
            )"""
        )
        params["filter_defect_ids"] = defect_ids
        expanding_params.append(bindparam("filter_defect_ids", expanding=True))
    if search:
        params["search_like"] = f"%{search.lower()}%"
        conditions.append(
            f"""(
                LOWER(COALESCE(h.batch_id, '')) LIKE :search_like
                OR LOWER(COALESCE(b.bottle_name, '')) LIKE :search_like
                OR LOWER(COALESCE(h.pack_type, '')) LIKE :search_like
                OR LOWER(COALESCE(h.remarks, '')) LIKE :search_like
                OR EXISTS (
                    SELECT 1 FROM {_defects_link_table()} sd
                    JOIN {_defect_master_table()} dm ON dm.defect_id = sd.defect_id
                    WHERE sd.header_id = h.id
                      AND LOWER(COALESCE(dm.defect_name, '')) LIKE :search_like
                )
            )"""
        )

    where_clause = f"WHERE {' AND '.join(conditions)}" if conditions else ""
    return where_clause, params, expanding_params


def list_headers(
    db: Session,
    *,
    from_date: Optional[date] = None,
    to_date: Optional[date] = None,
    bottle_id: Optional[int] = None,
    batch_id: Optional[str] = None,
    defect_ids: Optional[List[int]] = None,
    search: Optional[str] = None,
    status_value: Optional[str] = None,
    limit: Optional[int] = None,
    offset: int = 0,
) -> Tuple[List[dict], int]:
    where_clause, params, expanding_params = _build_list_where(
        from_date=from_date,
        to_date=to_date,
        bottle_id=bottle_id,
        batch_id=batch_id,
        defect_ids=defect_ids,
        search=search,
        status_value=status_value,
    )

    count_stmt = text(
        f"""
        SELECT COUNT(*)
        FROM {_headers_table()} h
        LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
        {where_clause}
        """
    )
    if expanding_params:
        count_stmt = count_stmt.bindparams(*expanding_params)

    total = db.execute(count_stmt, params).scalar()

    query_params = dict(params)
    pagination_parts: List[str] = []
    if limit is not None:
        pagination_parts.append("LIMIT :limit")
        query_params["limit"] = limit
        pagination_parts.append("OFFSET :offset")
        query_params["offset"] = offset
    pagination_clause = " ".join(pagination_parts)

    rows_stmt = text(
        f"""
        SELECT
            h.id, h.entry_id, h.entry_date, h.batch_id, h.bottle_id, b.bottle_name,
            h.pack_size, h.pack_type, h.cartons, h.bottles,
            h.resorting_date, h.ok_cartons, h.rejected_cartons, h.balance_cartons,
            h.remarks, h.status, h.created_at, h.updated_at
        FROM {_headers_table()} h
        LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
        {where_clause}
        ORDER BY h.entry_date DESC, h.entry_id ASC, h.resorting_date ASC, h.id ASC
        {pagination_clause}
        """
    )
    if expanding_params:
        rows_stmt = rows_stmt.bindparams(*expanding_params)

    rows = db.execute(rows_stmt, query_params).mappings().all()
    return [dict(r) for r in rows], int(total or 0)


def insert_header(
    db: Session,
    *,
    entry_id: str,
    entry_date: date,
    batch_id: Optional[str],
    bottle_id: int,
    pack_size: int,
    pack_type: str,
    cartons: int,
    resorting_date: date,
    ok_cartons: int,
    rejected_cartons: int,
    remarks: Optional[str],
    status_value: str,
) -> dict:
    # NEVER write generated columns: bottles, balance_cartons.
    row = db.execute(
        text(
            f"""
            INSERT INTO {_headers_table()} (
                entry_id, entry_date, batch_id, bottle_id, pack_size, pack_type,
                cartons, resorting_date, ok_cartons, rejected_cartons,
                remarks, status, created_at, updated_at
            )
            VALUES (
                :entry_id, :entry_date, :batch_id, :bottle_id, :pack_size, :pack_type,
                :cartons, :resorting_date, :ok_cartons, :rejected_cartons,
                :remarks, :status, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
            )
            RETURNING *
            """
        ),
        {
            "entry_id": entry_id,
            "entry_date": entry_date,
            "batch_id": batch_id,
            "bottle_id": bottle_id,
            "pack_size": pack_size,
            "pack_type": pack_type,
            "cartons": cartons,
            "resorting_date": resorting_date,
            "ok_cartons": ok_cartons,
            "rejected_cartons": rejected_cartons,
            "remarks": remarks,
            "status": status_value,
        },
    ).mappings().one()
    return dict(row)


def update_header(
    db: Session,
    header_id: int,
    *,
    entry_date: date,
    batch_id: Optional[str],
    bottle_id: int,
    pack_size: int,
    pack_type: str,
    cartons: int,
    resorting_date: date,
    ok_cartons: int,
    rejected_cartons: int,
    remarks: Optional[str],
    status_value: str,
) -> dict:
    # NEVER write generated columns: bottles, balance_cartons.
    row = db.execute(
        text(
            f"""
            UPDATE {_headers_table()}
            SET
                entry_date = :entry_date,
                batch_id = :batch_id,
                bottle_id = :bottle_id,
                pack_size = :pack_size,
                pack_type = :pack_type,
                cartons = :cartons,
                resorting_date = :resorting_date,
                ok_cartons = :ok_cartons,
                rejected_cartons = :rejected_cartons,
                remarks = :remarks,
                status = :status,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = :header_id
            RETURNING *
            """
        ),
        {
            "header_id": header_id,
            "entry_date": entry_date,
            "batch_id": batch_id,
            "bottle_id": bottle_id,
            "pack_size": pack_size,
            "pack_type": pack_type,
            "cartons": cartons,
            "resorting_date": resorting_date,
            "ok_cartons": ok_cartons,
            "rejected_cartons": rejected_cartons,
            "remarks": remarks,
            "status": status_value,
        },
    ).mappings().one()
    return dict(row)


def insert_defects(db: Session, header_id: int, defect_ids: List[int]) -> None:
    for defect_id in defect_ids:
        db.execute(
            text(
                f"""
                INSERT INTO {_defects_link_table()} (header_id, defect_id)
                VALUES (:header_id, :defect_id)
                """
            ),
            {"header_id": header_id, "defect_id": defect_id},
        )


def sync_defects(db: Session, header_id: int, desired_defect_ids: List[int]) -> None:
    """Replace header defects inside the caller's transaction: remove old, insert new."""
    existing_rows = db.execute(
        text(
            f"SELECT defect_id FROM {_defects_link_table()} WHERE header_id = :header_id"
        ),
        {"header_id": header_id},
    ).fetchall()
    existing_set = {int(r[0]) for r in existing_rows}
    desired_set = set(desired_defect_ids)

    to_delete = sorted(existing_set - desired_set)
    if to_delete:
        db.execute(
            text(
                f"DELETE FROM {_defects_link_table()} "
                "WHERE header_id = :header_id AND defect_id IN :defect_ids"
            ).bindparams(bindparam("defect_ids", expanding=True)),
            {"header_id": header_id, "defect_ids": to_delete},
        )

    to_insert = [did for did in desired_defect_ids if did not in existing_set]
    if to_insert:
        insert_defects(db, header_id, to_insert)


def delete_header(db: Session, header_id: int) -> bool:
    result = db.execute(
        text(f"DELETE FROM {_headers_table()} WHERE id = :id"),
        {"id": header_id},
    )
    return int(result.rowcount or 0) > 0


def delete_headers_by_entry_id(db: Session, entry_id: str) -> int:
    result = db.execute(
        text(f"DELETE FROM {_headers_table()} WHERE entry_id = :entry_id"),
        {"entry_id": entry_id},
    )
    return int(result.rowcount or 0)
