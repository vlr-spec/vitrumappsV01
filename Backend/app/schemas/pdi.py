# pyrefly: ignore [missing-import]
from datetime import date, datetime
from typing import List, Optional, Union

from pydantic import BaseModel, Field, field_validator

from app.services.entry_batch_validation import EntryDayPayload


def _coerce_strict_optional_int(value):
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


def _coerce_default_zero_int(value) -> int:
    parsed = _coerce_strict_optional_int(value)
    return 0 if parsed is None else parsed


def _coerce_optional_str(value) -> Optional[str]:
    if value is None:
        return None
    stripped = str(value).strip()
    return stripped or None


class PdiCreate(BaseModel):
    entry_id: Optional[str] = None
    pdi_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: Optional[int] = None
    pack_size: Optional[Union[str, int]] = None
    pack_type: Optional[str] = None
    cartons: Optional[int] = None
    bottles: Optional[int] = None
    resorting_date: Optional[Union[date, str]] = None
    ok_qty: int = 0
    rejected: int = 0
    remarks: Optional[str] = None
    status: Optional[str] = "Pending"

    @field_validator("bottle_id", "cartons", "bottles", mode="before")
    @classmethod
    def parse_optional_ints(cls, value):
        return _coerce_strict_optional_int(value)

    @field_validator("ok_qty", "rejected", mode="before")
    @classmethod
    def parse_default_zero(cls, value):
        return _coerce_default_zero_int(value)

    @field_validator("pack_size", mode="before")
    @classmethod
    def parse_pack_size(cls, value):
        return _coerce_optional_str(value)


class PdiUpdate(BaseModel):
    pdi_date: Optional[Union[date, str]] = None
    batch_id: Optional[str] = None
    bottle_id: Optional[int] = None
    pack_size: Optional[Union[str, int]] = None
    pack_type: Optional[str] = None
    cartons: Optional[int] = None
    bottles: Optional[int] = None
    resorting_date: Optional[Union[date, str]] = None
    ok_qty: Optional[int] = None
    rejected: Optional[int] = None
    remarks: Optional[str] = None
    status: Optional[str] = None

    @field_validator("bottle_id", "cartons", "bottles", "ok_qty", "rejected", mode="before")
    @classmethod
    def parse_optional_ints(cls, value):
        return _coerce_strict_optional_int(value)

    @field_validator("pack_size", mode="before")
    @classmethod
    def parse_pack_size(cls, value):
        return _coerce_optional_str(value)


class PdiResponse(BaseModel):
    id: int
    entry_id: str
    pdi_date: str
    batch_id: Optional[str] = None
    bottle_id: Optional[int] = None
    bottle_name: Optional[str] = None
    pack_size: Optional[str] = None
    pack_type: Optional[str] = None
    cartons: Optional[int] = None
    bottles: Optional[int] = None
    resorting_date: Optional[str] = None
    ok_qty: int = 0
    rejected: int = 0
    balance: Optional[int] = None
    remarks: Optional[str] = None
    status: str
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class PdiListResponse(BaseModel):
    items: List[PdiResponse]
    total: int
    page: int
    page_size: int


class PdiDeleteResponse(BaseModel):
    ok: bool = True
    message: str


class PdiBatchSaveRequest(BaseModel):
    entry_id: Optional[str] = None
    pdi_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: Optional[int] = None
    pack_size: Optional[Union[str, int]] = None
    pack_type: Optional[str] = None
    status: Optional[str] = "Pending"
    days: List[EntryDayPayload] = Field(default_factory=list)

    @field_validator("bottle_id", mode="before")
    @classmethod
    def parse_bottle_id(cls, value):
        return _coerce_strict_optional_int(value)

    @field_validator("pack_size", mode="before")
    @classmethod
    def parse_pack_size(cls, value):
        return _coerce_optional_str(value)
