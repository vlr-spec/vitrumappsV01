# pyrefly: ignore [missing-import]
from datetime import date
from typing import Dict, List, Optional, Tuple

from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from app.core.config import settings


def _sqc_table(table_name: str) -> str:
    schema = settings.sqc_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _production_table(table_name: str) -> str:
    schema = settings.production_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _headers_table() -> str:
    return _sqc_table("packing_conversion_headers")


def _legs_table() -> str:
    return _sqc_table("packing_conversion_legs")


def _bottles_table() -> str:
    return _production_table("bottle_master")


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


def fetch_header_by_id(db: Session, conversion_id: int, *, for_update: bool = False) -> Optional[dict]:
    lock_clause = " FOR UPDATE OF h" if for_update and _is_postgres(db) else ""
    row = db.execute(
        text(
            f"""
            SELECT
                h.id, h.entry_date, h.batch_id, h.bottle_id, b.bottle_name,
                h.pack_size, h.pack_type, h.cartons, h.source_bottles, h.status,
                h.created_by, h.updated_by, h.created_at, h.updated_at
            FROM {_headers_table()} h
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
            WHERE h.id = :id
            {lock_clause}
            """
        ),
        {"id": conversion_id},
    ).mappings().first()
    return dict(row) if row else None


def fetch_legs_for_header(db: Session, header_id: int) -> List[dict]:
    rows = db.execute(
        text(
            f"""
            SELECT
                id, header_id, leg_order, repack_size, repack_type, repack_cartons,
                repack_bottles, ok_bottles, rejected_bottles, balance_bottles, remark
            FROM {_legs_table()}
            WHERE header_id = :header_id
            ORDER BY leg_order ASC, id ASC
            """
        ),
        {"header_id": header_id},
    ).mappings().all()
    return [dict(r) for r in rows]


def fetch_legs_for_headers(db: Session, header_ids: List[int]) -> Dict[int, List[dict]]:
    if not header_ids:
        return {}
    rows = db.execute(
        text(
            f"""
            SELECT
                id, header_id, leg_order, repack_size, repack_type, repack_cartons,
                repack_bottles, ok_bottles, rejected_bottles, balance_bottles, remark
            FROM {_legs_table()}
            WHERE header_id IN :header_ids
            ORDER BY header_id ASC, leg_order ASC, id ASC
            """
        ).bindparams(bindparam("header_ids", expanding=True)),
        {"header_ids": header_ids},
    ).mappings().all()
    grouped: Dict[int, List[dict]] = {hid: [] for hid in header_ids}
    for row in rows:
        grouped.setdefault(int(row["header_id"]), []).append(dict(row))
    return grouped


def fetch_existing_leg_map(db: Session, header_id: int) -> Dict[int, dict]:
    rows = fetch_legs_for_header(db, header_id)
    return {int(row["id"]): row for row in rows}


def count_legs_for_header(db: Session, header_id: int) -> int:
    count = db.execute(
        text(f"SELECT COUNT(*) FROM {_legs_table()} WHERE header_id = :header_id"),
        {"header_id": header_id},
    ).scalar()
    return int(count or 0)


def next_leg_order(db: Session, header_id: int) -> int:
    nxt = db.execute(
        text(
            f"SELECT COALESCE(MAX(leg_order), 0) + 1 FROM {_legs_table()} "
            "WHERE header_id = :header_id"
        ),
        {"header_id": header_id},
    ).scalar()
    return int(nxt or 1)


def _build_list_where(
    *,
    entry_date: Optional[date] = None,
    from_date: Optional[date] = None,
    to_date: Optional[date] = None,
    batch_id: Optional[str] = None,
    bottle_id: Optional[int] = None,
    pack_type: Optional[str] = None,
    search: Optional[str] = None,
    status_value: Optional[str] = None,
) -> Tuple[str, dict]:
    conditions: List[str] = []
    params: dict = {}

    if entry_date is not None:
        conditions.append("h.entry_date = :entry_date")
        params["entry_date"] = entry_date
    if from_date is not None:
        conditions.append("h.entry_date >= :from_date")
        params["from_date"] = from_date
    if to_date is not None:
        conditions.append("h.entry_date <= :to_date")
        params["to_date"] = to_date
    if batch_id:
        conditions.append("h.batch_id = :batch_id")
        params["batch_id"] = batch_id
    if bottle_id is not None:
        conditions.append("h.bottle_id = :bottle_id")
        params["bottle_id"] = bottle_id
    if pack_type:
        conditions.append("LOWER(COALESCE(h.pack_type, '')) = LOWER(:pack_type)")
        params["pack_type"] = pack_type
    if status_value is not None:
        conditions.append("h.status = :status")
        params["status"] = status_value
    if search:
        params["search_like"] = f"%{search.lower()}%"
        conditions.append(
            f"""(
                LOWER(COALESCE(h.batch_id, '')) LIKE :search_like
                OR LOWER(COALESCE(b.bottle_name, '')) LIKE :search_like
                OR LOWER(COALESCE(h.pack_type, '')) LIKE :search_like
                OR EXISTS (
                    SELECT 1 FROM {_legs_table()} sl
                    WHERE sl.header_id = h.id
                      AND (
                          LOWER(COALESCE(sl.remark, '')) LIKE :search_like
                          OR LOWER(COALESCE(sl.repack_type, '')) LIKE :search_like
                      )
                )
            )"""
        )

    where_clause = f"WHERE {' AND '.join(conditions)}" if conditions else ""
    return where_clause, params


def list_headers(
    db: Session,
    *,
    entry_date: Optional[date] = None,
    from_date: Optional[date] = None,
    to_date: Optional[date] = None,
    batch_id: Optional[str] = None,
    bottle_id: Optional[int] = None,
    pack_type: Optional[str] = None,
    search: Optional[str] = None,
    status_value: Optional[str] = None,
    limit: Optional[int] = None,
    offset: int = 0,
) -> Tuple[List[dict], int]:
    where_clause, params = _build_list_where(
        entry_date=entry_date,
        from_date=from_date,
        to_date=to_date,
        batch_id=batch_id,
        bottle_id=bottle_id,
        pack_type=pack_type,
        search=search,
        status_value=status_value,
    )

    total = db.execute(
        text(
            f"""
            SELECT COUNT(*)
            FROM {_headers_table()} h
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
            {where_clause}
            """
        ),
        params,
    ).scalar()

    query_params = dict(params)
    pagination_parts: List[str] = []
    if limit is not None:
        pagination_parts.append("LIMIT :limit")
        query_params["limit"] = limit
        pagination_parts.append("OFFSET :offset")
        query_params["offset"] = offset
    pagination_clause = " ".join(pagination_parts)

    rows = db.execute(
        text(
            f"""
            SELECT
                h.id, h.entry_date, h.batch_id, h.bottle_id, b.bottle_name,
                h.pack_size, h.pack_type, h.cartons, h.source_bottles, h.status,
                h.created_by, h.updated_by, h.created_at, h.updated_at
            FROM {_headers_table()} h
            LEFT JOIN {_bottles_table()} b ON b.bottle_id = h.bottle_id
            {where_clause}
            ORDER BY h.entry_date DESC, h.id DESC
            {pagination_clause}
            """
        ),
        query_params,
    ).mappings().all()

    return [dict(r) for r in rows], int(total or 0)


def insert_header(
    db: Session,
    *,
    entry_date: date,
    batch_id: str,
    bottle_id: int,
    pack_size: int,
    pack_type: str,
    cartons: int,
    status_value: str,
    created_by: Optional[int],
    updated_by: Optional[int],
) -> dict:
    # NEVER write source_bottles (generated column).
    row = db.execute(
        text(
            f"""
            INSERT INTO {_headers_table()} (
                entry_date, batch_id, bottle_id, pack_size, pack_type,
                cartons, status, created_by, updated_by, created_at, updated_at
            )
            VALUES (
                :entry_date, :batch_id, :bottle_id, :pack_size, :pack_type,
                :cartons, :status, :created_by, :updated_by, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
            )
            RETURNING *
            """
        ),
        {
            "entry_date": entry_date,
            "batch_id": batch_id,
            "bottle_id": bottle_id,
            "pack_size": pack_size,
            "pack_type": pack_type,
            "cartons": cartons,
            "status": status_value,
            "created_by": created_by,
            "updated_by": updated_by,
        },
    ).mappings().one()
    return dict(row)


def update_header(
    db: Session,
    *,
    conversion_id: int,
    entry_date: date,
    batch_id: str,
    bottle_id: int,
    pack_size: int,
    pack_type: str,
    cartons: int,
    status_value: str,
    updated_by: Optional[int],
) -> Optional[dict]:
    # NEVER write source_bottles (generated column).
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
                status = :status,
                updated_by = :updated_by,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = :id
            RETURNING *
            """
        ),
        {
            "id": conversion_id,
            "entry_date": entry_date,
            "batch_id": batch_id,
            "bottle_id": bottle_id,
            "pack_size": pack_size,
            "pack_type": pack_type,
            "cartons": cartons,
            "status": status_value,
            "updated_by": updated_by,
        },
    ).mappings().first()
    return dict(row) if row else None


def update_header_status(
    db: Session,
    *,
    conversion_id: int,
    status_value: str,
    updated_by: Optional[int],
) -> Optional[dict]:
    row = db.execute(
        text(
            f"""
            UPDATE {_headers_table()}
            SET status = :status, updated_by = :updated_by, updated_at = CURRENT_TIMESTAMP
            WHERE id = :id
            RETURNING *
            """
        ),
        {"id": conversion_id, "status": status_value, "updated_by": updated_by},
    ).mappings().first()
    return dict(row) if row else None


def touch_header_audit(
    db: Session, *, conversion_id: int, updated_by: Optional[int]
) -> None:
    db.execute(
        text(
            f"""
            UPDATE {_headers_table()}
            SET updated_by = :updated_by, updated_at = CURRENT_TIMESTAMP
            WHERE id = :id
            """
        ),
        {"id": conversion_id, "updated_by": updated_by},
    )


def insert_leg(
    db: Session,
    *,
    header_id: int,
    leg_order: int,
    repack_size: int,
    repack_type: str,
    repack_cartons: int,
    ok_bottles: int,
    rejected_bottles: int,
    remark: Optional[str],
) -> dict:
    # NEVER write repack_bottles or balance_bottles (generated columns).
    row = db.execute(
        text(
            f"""
            INSERT INTO {_legs_table()} (
                header_id, leg_order, repack_size, repack_type, repack_cartons,
                ok_bottles, rejected_bottles, remark
            )
            VALUES (
                :header_id, :leg_order, :repack_size, :repack_type, :repack_cartons,
                :ok_bottles, :rejected_bottles, :remark
            )
            RETURNING *
            """
        ),
        {
            "header_id": header_id,
            "leg_order": leg_order,
            "repack_size": repack_size,
            "repack_type": repack_type,
            "repack_cartons": repack_cartons,
            "ok_bottles": ok_bottles,
            "rejected_bottles": rejected_bottles,
            "remark": remark,
        },
    ).mappings().one()
    return dict(row)


def update_leg(
    db: Session,
    *,
    header_id: int,
    leg_id: int,
    leg_order: int,
    repack_size: int,
    repack_type: str,
    repack_cartons: int,
    ok_bottles: int,
    rejected_bottles: int,
    remark: Optional[str],
) -> Optional[dict]:
    # NEVER write repack_bottles or balance_bottles (generated columns).
    row = db.execute(
        text(
            f"""
            UPDATE {_legs_table()}
            SET
                leg_order = :leg_order,
                repack_size = :repack_size,
                repack_type = :repack_type,
                repack_cartons = :repack_cartons,
                ok_bottles = :ok_bottles,
                rejected_bottles = :rejected_bottles,
                remark = :remark
            WHERE id = :leg_id AND header_id = :header_id
            RETURNING *
            """
        ),
        {
            "leg_id": leg_id,
            "header_id": header_id,
            "leg_order": leg_order,
            "repack_size": repack_size,
            "repack_type": repack_type,
            "repack_cartons": repack_cartons,
            "ok_bottles": ok_bottles,
            "rejected_bottles": rejected_bottles,
            "remark": remark,
        },
    ).mappings().first()
    return dict(row) if row else None


def delete_legs_by_ids(db: Session, header_id: int, leg_ids: List[int]) -> None:
    if not leg_ids:
        return
    db.execute(
        text(
            f"DELETE FROM {_legs_table()} WHERE header_id = :header_id AND id IN :ids"
        ).bindparams(bindparam("ids", expanding=True)),
        {"header_id": header_id, "ids": leg_ids},
    )


def delete_single_leg(db: Session, header_id: int, leg_id: int) -> Optional[int]:
    row = db.execute(
        text(
            f"DELETE FROM {_legs_table()} WHERE id = :leg_id AND header_id = :header_id RETURNING id"
        ),
        {"leg_id": leg_id, "header_id": header_id},
    ).fetchone()
    return int(row[0]) if row else None


def bump_leg_orders_for_header(
    db: Session, header_id: int, *, min_target_max: int = 0
) -> None:
    """Shift existing leg_order values safely above any target 1..N range."""
    row = db.execute(
        text(
            f"SELECT COALESCE(MAX(leg_order), 0), COUNT(*) FROM {_legs_table()} "
            "WHERE header_id = :header_id"
        ),
        {"header_id": header_id},
    ).fetchone()
    if not row or int(row[1]) == 0:
        return
    current_max = int(row[0] or 0)
    count = int(row[1] or 0)
    offset = max(current_max, min_target_max, count) + 1000
    db.execute(
        text(
            f"UPDATE {_legs_table()} SET leg_order = leg_order + :offset "
            "WHERE header_id = :header_id"
        ),
        {"offset": offset, "header_id": header_id},
    )


def compact_leg_orders(db: Session, header_id: int) -> List[dict]:
    """Renumber all remaining legs of ``header_id`` sequentially to 1..N."""
    remaining = fetch_legs_for_header(db, header_id)
    if not remaining:
        return []
    bump_leg_orders_for_header(db, header_id, min_target_max=len(remaining))
    for new_order, leg in enumerate(remaining, start=1):
        db.execute(
            text(
                f"UPDATE {_legs_table()} SET leg_order = :leg_order "
                "WHERE id = :id AND header_id = :header_id"
            ),
            {"leg_order": new_order, "id": int(leg["id"]), "header_id": header_id},
        )
    return fetch_legs_for_header(db, header_id)


def delete_header_and_legs(db: Session, conversion_id: int) -> bool:
    db.execute(
        text(f"DELETE FROM {_legs_table()} WHERE header_id = :header_id"),
        {"header_id": conversion_id},
    )
    row = db.execute(
        text(f"DELETE FROM {_headers_table()} WHERE id = :id RETURNING id"),
        {"id": conversion_id},
    ).fetchone()
    return row is not None
