"""Request/response schemas for the multi-day Resorting logs.

The three physical tables (``sqc.sqc_resorting_logs``,
``sqc.qc_hold_resorting_logs`` and ``sqc.numbering_resorting_logs``) share the
same columns, so one set of schemas serves every ``kind``.
"""

from typing import List, Literal, Optional

from pydantic import BaseModel, Field

ResortingKind = Literal["sqc", "qc", "numbering"]


class ResortingLogItem(BaseModel):
    """One depth of one source key sent by the Resorting screen."""

    source_key: str = Field(min_length=1)
    depth: int
    resorting_date: str
    opening_packs: int
    ok_qty: int
    rejected: int
    remarks: Optional[str] = None


class ResortingLogsSaveRequest(BaseModel):
    kind: ResortingKind
    items: List[ResortingLogItem] = Field(default_factory=list)


class ResortingLogRecord(BaseModel):
    """A saved row as returned by the API (``balance`` is DB-generated)."""

    id: int
    kind: ResortingKind
    source_key: str
    depth: int
    resorting_date: str
    opening_packs: int
    ok_qty: int
    rejected: int
    balance: int
    remarks: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class ResortingLogsResponse(BaseModel):
    """All saved rows, grouped by the three Resorting sheets."""

    sqc: List[ResortingLogRecord] = Field(default_factory=list)
    qc: List[ResortingLogRecord] = Field(default_factory=list)
    numbering: List[ResortingLogRecord] = Field(default_factory=list)
