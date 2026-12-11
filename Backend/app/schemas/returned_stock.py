# pyrefly: ignore [missing-import]
from datetime import date, datetime
from typing import List, Optional, Union

from pydantic import BaseModel, Field, field_validator

from app.services.entry_batch_validation import EntryDayPayload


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


class ReturnedStockCreate(BaseModel):
    entry_id: Optional[str] = None
    entry_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: int
    pack_size: int
    pack_type: str
    cartons: int
    resorting_date: Optional[Union[date, str]] = None
    ok_cartons: int = 0
    rejected_cartons: int = 0
    remarks: Optional[str] = None
    status: Optional[str] = "pending"
    defect_ids: List[int] = Field(default_factory=list)

    @field_validator("bottle_id", "pack_size", "cartons", mode="before")
    @classmethod
    def parse_required_ints(cls, value):
        parsed = _coerce_strict_int(value)
        if parsed is None:
            raise ValueError("field is required")
        return parsed

    @field_validator("ok_cartons", "rejected_cartons", mode="before")
    @classmethod
    def parse_default_zero_ints(cls, value):
        return _coerce_default_zero_int(value)

    @field_validator("defect_ids", mode="before")
    @classmethod
    def parse_defect_ids(cls, value):
        if value is None:
            return []
        if not isinstance(value, list):
            raise ValueError("defect_ids must be a list of integers")
        out: List[int] = []
        for item in value:
            parsed = _coerce_strict_int(item)
            if parsed is None:
                raise ValueError("defect_ids must not contain empty values")
            out.append(parsed)
        return out


class ReturnedStockUpdate(BaseModel):
    entry_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: int
    pack_size: int
    pack_type: str
    cartons: int
    resorting_date: Optional[Union[date, str]] = None
    ok_cartons: int = 0
    rejected_cartons: int = 0
    remarks: Optional[str] = None
    status: str = "pending"
    defect_ids: List[int] = Field(default_factory=list)

    @field_validator("bottle_id", "pack_size", "cartons", mode="before")
    @classmethod
    def parse_required_ints(cls, value):
        parsed = _coerce_strict_int(value)
        if parsed is None:
            raise ValueError("field is required")
        return parsed

    @field_validator("ok_cartons", "rejected_cartons", mode="before")
    @classmethod
    def parse_default_zero_ints(cls, value):
        return _coerce_default_zero_int(value)

    @field_validator("defect_ids", mode="before")
    @classmethod
    def parse_defect_ids(cls, value):
        if value is None:
            return []
        if not isinstance(value, list):
            raise ValueError("defect_ids must be a list of integers")
        out: List[int] = []
        for item in value:
            parsed = _coerce_strict_int(item)
            if parsed is None:
                raise ValueError("defect_ids must not contain empty values")
            out.append(parsed)
        return out


class ReturnedStockResponse(BaseModel):
    id: int
    entry_id: str
    entry_date: str
    batch_id: str
    bottle_id: int
    bottle_name: Optional[str] = None
    pack_size: int
    pack_type: str
    cartons: int
    bottles: int
    resorting_date: Optional[str] = None
    ok_cartons: int
    rejected_cartons: int
    balance_cartons: int
    remarks: Optional[str] = None
    status: str
    defect_ids: List[int] = Field(default_factory=list)
    defect_names: List[str] = Field(default_factory=list)
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class ReturnedStockListResponse(BaseModel):
    items: List[ReturnedStockResponse]
    total: int
    page: int
    page_size: int


class ReturnedStockDeleteResponse(BaseModel):
    ok: bool = True
    message: str


class ReturnedStockBatchSaveRequest(BaseModel):
    entry_id: Optional[str] = None
    entry_date: Union[date, str]
    batch_id: Optional[str] = None
    bottle_id: int
    pack_size: int
    pack_type: str
    status: Optional[str] = "pending"
    defect_ids: List[int] = Field(default_factory=list)
    days: List[EntryDayPayload] = Field(default_factory=list)

    @field_validator("bottle_id", "pack_size", mode="before")
    @classmethod
    def parse_batch_req_ints(cls, value):
        parsed = _coerce_strict_int(value)
        if parsed is None:
            raise ValueError("field is required")
        return parsed

    @field_validator("defect_ids", mode="before")
    @classmethod
    def parse_batch_defect_ids(cls, value):
        if value is None:
            return []
        if not isinstance(value, list):
            raise ValueError("defect_ids must be a list of integers")
        out: List[int] = []
        for item in value:
            parsed = _coerce_strict_int(item)
            if parsed is None:
                raise ValueError("defect_ids must not contain empty values")
            out.append(parsed)
        return out
