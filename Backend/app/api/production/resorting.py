"""Resorting Module persistence (multi-day SQC / QC HOLD / NUMBERING).

Every depth of a resorting source key is stored in one of three physically
separate tables, selected through a strict allowlist so a client-supplied
``kind`` can never influence the SQL identifier:

    sqc       -> sqc.sqc_resorting_logs
    qc        -> sqc.qc_hold_resorting_logs
    numbering -> sqc.numbering_resorting_logs

``depth = 0`` is the parent production row, ``depth >= 1`` are continuation
rows. ``balance`` is a generated column, so it is never written.
"""

# pyrefly: ignore [missing-import]
import logging
from datetime import date, datetime, timezone
from typing import Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.api.permissions import require_module_edit, require_module_read, MODULE_QUALITY_CONTROL
from app.core.config import settings
from app.db.session import get_db
from app.models.audit_log import AuditLog
from app.models.auth import AuthUser
from app.schemas.resorting import (
    ResortingKind,
    ResortingLogItem,
    ResortingLogRecord,
    ResortingLogsResponse,
    ResortingLogsSaveRequest,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/resorting-logs", tags=["Resorting Logs"])

# Allowlist: kind -> unqualified table name inside the sqc schema.
_RESORTING_TABLES: Dict[str, str] = {
    "sqc": "sqc_resorting_logs",
    "qc": "qc_hold_resorting_logs",
    "numbering": "numbering_resorting_logs",
}

_ALL_KINDS: Tuple[ResortingKind, ...] = ("sqc", "qc", "numbering")


def _resorting_table(kind: str) -> str:
    """Resolve a kind to its schema-qualified table, or reject it.

    Only identifiers from the allowlist above are ever interpolated into SQL;
    ``kind`` itself is never used to build the table name.
    """
    table_name = _RESORTING_TABLES.get(kind)
    if not table_name:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown resorting kind '{kind}'. Expected one of: sqc, qc, numbering.",
        )
    schema = settings.sqc_schema
    return f'"{schema}"."{table_name}"' if schema else f'"{table_name}"'


def _parse_resorting_date(value: str) -> date:
    if not isinstance(value, str) or not value.strip():
        raise HTTPException(status_code=400, detail="resorting_date is required (YYYY-MM-DD).")
    try:
        return datetime.strptime(value.strip(), "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Invalid resorting_date '{value}', use YYYY-MM-DD.")


def _clean_remarks(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    trimmed = str(value).strip()
    return trimmed or None


def _iso(value) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return str(value)


def _row_to_record(row, kind: ResortingKind) -> ResortingLogRecord:
    return ResortingLogRecord(
        id=int(row["id"]),
        kind=kind,
        source_key=str(row["source_key"]),
        depth=int(row["depth"]),
        resorting_date=_iso(row["resorting_date"]) or "",
        opening_packs=int(row["opening_packs"]),
        ok_qty=int(row["ok_qty"]),
        rejected=int(row["rejected"]),
        balance=int(row["balance"]),
        remarks=row["remarks"],
        created_at=_iso(row["created_at"]),
        updated_at=_iso(row["updated_at"]),
    )


def _fetch_kind(db: Session, kind: ResortingKind) -> List[ResortingLogRecord]:
    table = _resorting_table(kind)
    rows = db.execute(
        text(
            f"SELECT id, source_key, depth, resorting_date, opening_packs, "
            f"ok_qty, rejected, balance, remarks, created_at, updated_at "
            f"FROM {table} ORDER BY source_key ASC, depth ASC"
        )
    ).mappings().all()
    return [_row_to_record(row, kind) for row in rows]


def _validate_chain(items: List[ResortingLogItem]) -> Dict[str, List[Tuple[ResortingLogItem, date]]]:
    """Validate depth contiguity and the opening/balance chain per source key."""
    grouped: Dict[str, List[Tuple[ResortingLogItem, date]]] = {}

    for item in items:
        if item.depth < 0:
            raise HTTPException(status_code=400, detail="depth must be 0 or greater.")
        if item.opening_packs < 0 or item.ok_qty < 0 or item.rejected < 0:
            raise HTTPException(
                status_code=400,
                detail="opening_packs, ok_qty and rejected must be zero or greater.",
            )
        if item.ok_qty + item.rejected > item.opening_packs:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"ok_qty + rejected ({item.ok_qty} + {item.rejected}) cannot exceed "
                    f"opening_packs ({item.opening_packs}) for source_key "
                    f"'{item.source_key}' depth {item.depth}."
                ),
            )
        parsed_date = _parse_resorting_date(item.resorting_date)
        grouped.setdefault(item.source_key, []).append((item, parsed_date))

    for source_key, rows in grouped.items():
        rows.sort(key=lambda pair: pair[0].depth)
        depths = [pair[0].depth for pair in rows]
        expected = list(range(len(depths)))
        if depths != expected:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Depths for source_key '{source_key}' must be contiguous starting at 0 "
                    f"(received {depths})."
                ),
            )

        for (prev_item, _), (item, _) in zip(rows, rows[1:]):
            prev_balance = (
                prev_item.opening_packs - prev_item.ok_qty - prev_item.rejected
            )
            if prev_balance == 0:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"source_key '{source_key}' has a zero balance at depth "
                        f"{prev_item.depth}; no continuation row may follow it."
                    ),
                )
            if item.opening_packs != prev_balance:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"opening_packs for source_key '{source_key}' depth {item.depth} "
                        f"must equal the depth {prev_item.depth} balance ({prev_balance}), "
                        f"received {item.opening_packs}."
                    ),
                )

    return grouped


def _upsert_sql(table: str) -> str:
    return (
        f"INSERT INTO {table} "
        "(source_key, depth, resorting_date, opening_packs, ok_qty, rejected, remarks, created_at, updated_at) "
        "VALUES (:source_key, :depth, :resorting_date, :opening_packs, :ok_qty, :rejected, :remarks, :now, :now) "
        "ON CONFLICT (source_key, depth) DO UPDATE SET "
        "resorting_date = EXCLUDED.resorting_date, "
        "opening_packs = EXCLUDED.opening_packs, "
        "ok_qty = EXCLUDED.ok_qty, "
        "rejected = EXCLUDED.rejected, "
        "remarks = EXCLUDED.remarks, "
        "updated_at = :now"
    )


@router.get("", response_model=ResortingLogsResponse)
def get_resorting_logs(
    kind: Optional[ResortingKind] = None,
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Return saved resorting rows grouped by sheet, ordered by key then depth."""
    requested = [kind] if kind else list(_ALL_KINDS)
    result: Dict[str, List[ResortingLogRecord]] = {k: [] for k in _ALL_KINDS}
    for requested_kind in requested:
        result[requested_kind] = _fetch_kind(db, requested_kind)
    return ResortingLogsResponse(**result)


@router.post("/save", response_model=List[ResortingLogRecord])
def save_resorting_logs(
    payload: ResortingLogsSaveRequest,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Atomically upsert all resorting rows for one sheet.

    Validation and every write run inside the same transaction: a single bad
    row rolls the whole request back. Trailing continuation rows that no longer
    belong to a source key after its balance shrinks are deleted, so stale
    children can never survive a save.
    """
    table = _resorting_table(payload.kind)
    grouped = _validate_chain(payload.items)
    now_dt = datetime.now(timezone.utc)

    try:
        upsert_stmt = text(_upsert_sql(table))
        for source_key, rows in grouped.items():
            max_depth = -1
            for item, parsed_date in rows:
                db.execute(
                    upsert_stmt,
                    {
                        "source_key": source_key,
                        "depth": item.depth,
                        "resorting_date": parsed_date,
                        "opening_packs": item.opening_packs,
                        "ok_qty": item.ok_qty,
                        "rejected": item.rejected,
                        "remarks": _clean_remarks(item.remarks),
                        "now": now_dt,
                    },
                )
                max_depth = max(max_depth, item.depth)

            # A depth that is no longer part of the chain (or every depth after
            # a zero balance) must not be left behind as an orphan.
            if max_depth >= 0:
                db.execute(
                    text(
                        f"DELETE FROM {table} "
                        "WHERE source_key = :source_key AND depth > :max_depth"
                    ),
                    {"source_key": source_key, "max_depth": max_depth},
                )

        if payload.items:
            db.add(AuditLog(
                user_id=current_user.employee_id,
                action="BATCH_SAVE_RESORTING_LOGS",
                details=(
                    f"Saved {len(payload.items)} resorting row(s) for "
                    f"{payload.kind} across {len(grouped)} source key(s)"
                ),
            ))

        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.error(f"Batch save resorting logs failed for {payload.kind}: {exc}")
        raise HTTPException(status_code=400, detail=f"Failed to save resorting logs: {exc}")

    return _fetch_kind(db, payload.kind)
