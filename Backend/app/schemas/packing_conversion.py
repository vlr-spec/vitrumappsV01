# pyrefly: ignore [missing-import]
from datetime import date, datetime
from typing import List, Optional, Union

from pydantic import BaseModel, Field, field_validator


def _coerce_strict_int(value):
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
    parsed = _coerce_strict_int(value)
    return 0 if parsed is None else parsed


class PackingConversionLegBase(BaseModel):
    leg_order: Optional[int] = None
    repack_size: int
    repack_type: str
    repack_cartons: int = 0
    ok_bottles: int = 0
    rejected_bottles: int = 0
    remark: Optional[str] = None

    @field_validator("leg_order", "repack_size", mode="before")
    @classmethod
    def parse_optional_or_req_int(cls, value):
        return _coerce_strict_int(value)

    @field_validator("repack_cartons", "ok_bottles", "rejected_bottles", mode="before")
    @classmethod
    def parse_default_zero(cls, value):
        return _coerce_default_zero_int(value)


class PackingConversionLegCreate(PackingConversionLegBase):
    pass


class PackingConversionLegUpsert(PackingConversionLegBase):
    id: Optional[int] = None

    @field_validator("id", mode="before")
    @classmethod
    def parse_leg_id(cls, value):
        return _coerce_strict_int(value)


class PackingConversionLegResponse(BaseModel):
    id: int
    header_id: int
    leg_order: int
    repack_size: int
    repack_type: str
    repack_cartons: int
    repack_bottles: int
    ok_bottles: int
    rejected_bottles: int
    balance_bottles: int
    opening_bottles: int
    remaining_source_bottles: int
    remark: Optional[str] = None


class PackingConversionCreate(BaseModel):
    entry_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: int
    pack_size: int
    pack_type: str
    cartons: int
    status: Optional[str] = "pending"
    legs: List[PackingConversionLegCreate] = Field(default_factory=list)

    @field_validator("bottle_id", "pack_size", "cartons", mode="before")
    @classmethod
    def parse_int_fields(cls, value):
        parsed = _coerce_strict_int(value)
        if parsed is None:
            raise ValueError("field is required")
        return parsed


class PackingConversionUpdate(BaseModel):
    entry_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: int
    pack_size: int
    pack_type: str
    cartons: int
    status: Optional[str] = None
    legs: List[PackingConversionLegUpsert] = Field(default_factory=list)

    @field_validator("bottle_id", "pack_size", "cartons", mode="before")
    @classmethod
    def parse_int_fields(cls, value):
        parsed = _coerce_strict_int(value)
        if parsed is None:
            raise ValueError("field is required")
        return parsed


class PackingConversionStatusUpdate(BaseModel):
    status: str


class PackingConversionResponse(BaseModel):
    id: int
    entry_date: str
    batch_id: str
    bottle_id: int
    bottle_name: Optional[str] = None
    pack_size: int
    pack_type: str
    cartons: int
    source_bottles: int
    status: str
    created_by: Optional[int] = None
    updated_by: Optional[int] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    leg_count: int = 0
    repack_bottles: int = 0
    ok_bottles: int = 0
    rejected_bottles: int = 0
    balance_bottles: int = 0
    unallocated_bottles: int = 0
    leaf_remaining_bottles: int = 0
    legs: List[PackingConversionLegResponse] = Field(default_factory=list)


class PackingConversionListResponse(BaseModel):
    items: List[PackingConversionResponse] = Field(default_factory=list)
    total: int
    page: int
    page_size: Optional[int] = None


class PackingConversionDeleteResponse(BaseModel):
    ok: bool = True
    message: str


class PackingConversionLegDeleteResponse(BaseModel):
    ok: bool = True
    deleted_leg_id: int
    header_id: int
    legs: List[PackingConversionLegResponse] = Field(default_factory=list)
