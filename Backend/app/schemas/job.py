from pydantic import BaseModel
from typing import Optional, List
from decimal import Decimal
from datetime import date, datetime

class JobPackagingCreate(BaseModel):
    packaging_type: str
    quantity: Optional[Decimal] = Decimal("0")
    pallet_packing: Optional[bool] = False
    pallet_quantity: Optional[Decimal] = None

class ProductionJobCreate(BaseModel):
    job_id: Optional[int] = None
    plan_date: date
    machine_no: int
    start_time: datetime
    bottle_id: int
    section: Optional[int] = None

    draw: Optional[Decimal] = Decimal("0")

    required_bottles: Optional[Decimal] = Decimal("0")

    estimated_completion: Optional[datetime] = None
    completion_time: Optional[datetime] = None
    changeover_minutes: Optional[int] = 0
    status: Optional[str] = "Planned"

    packaging: List[JobPackagingCreate] = []

class ExtendJobRequest(BaseModel):
    plan_date: date
    machine_no: int
    start_time: datetime
    days: int = 1

class ProductionJobBulkRequest(BaseModel):
    jobs: List[ProductionJobCreate]

class ProductionJobBulkDeleteKey(BaseModel):
    plan_date: date
    machine_no: int
    start_time: str
    job_id: Optional[int] = None
    section: Optional[int] = None

class ProductionJobBulkDeleteRequest(BaseModel):
    keys: List[ProductionJobBulkDeleteKey]

class ProductionJobBulkDeleteResponse(BaseModel):
    deleted: int

class ProductionJobResponse(BaseModel):
    job_id: int
    plan_date: date
    machine_no: int
    start_time: datetime
    bottle_id: int
    section: int
    weight: Decimal
    speeds: Decimal
    draw: Optional[Decimal] = None
    quantity: Optional[Decimal] = None
    required_bottles: Optional[Decimal] = None
    estimated_completion: Optional[datetime] = None
    completion_time: Optional[datetime] = None
    changeover_minutes: Optional[int] = 0
    status: Optional[str] = "Planned"
    packaging: List[JobPackagingCreate] = []

    class Config:
        from_attributes = True


class BottleSuggestion(BaseModel):
    bottle_id: int
    name: str


class PlanImportFlagCell(BaseModel):
    plan_date: date
    machine_no: int
    original_text: str
    suggestions: List[BottleSuggestion] = []
    reason: Optional[str] = "not_found"


class PlanImportResolution(BaseModel):
    plan_date: date
    machine_no: int
    bottle_id: int


class PlanImportSheetInfo(BaseModel):
    name: str
    looks_like_plan: bool
    first_date: Optional[str] = None
    last_date: Optional[str] = None
    filled_cells: int = 0


class PlanImportSheetsResponse(BaseModel):
    sheets: List[PlanImportSheetInfo]
    active: str


class PlanImportResponse(BaseModel):
    dry_run: bool
    imported: int
    filled_days: int = 0
    overwritten_days: int = 0
    skipped_existing: int
    flagged: int
    resolved: int = 0
    flagged_cells: List[PlanImportFlagCell]
    warnings: List[str]
    imported_from: Optional[str] = None
    imported_to: Optional[str] = None
    sheet_name: Optional[str] = None


class PlanImportFlagsResponse(BaseModel):
    flags: dict[str, dict[str, dict[str, str]]]
