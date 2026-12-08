# pyrefly: ignore [missing-import]
from typing import List, Optional

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.permissions import (
    MODULE_QUALITY_CONTROL,
    require_module_edit,
    require_module_read,
)
from app.db.session import get_db
from app.models.auth import AuthUser
from app.schemas.returned_stock import (
    ReturnedStockBatchSaveRequest,
    ReturnedStockCreate,
    ReturnedStockDeleteResponse,
    ReturnedStockListResponse,
    ReturnedStockResponse,
    ReturnedStockUpdate,
)
from app.services import returned_stock_service as service

router = APIRouter(prefix="/returned-stock", tags=["Returned Stock"])


@router.get("", response_model=ReturnedStockListResponse)
def list_returned_stock(
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    bottle_id: Optional[int] = None,
    batch_id: Optional[str] = None,
    defect_ids: Optional[List[str]] = Query(None),
    search: Optional[str] = None,
    status_filter: Optional[str] = Query(None, alias="status"),
    page: int = Query(1, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=2000),
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Paginated list of Returned Stock headers with bottle names and defect tags."""
    return service.list_returned_stock(
        db,
        from_date=from_date,
        to_date=to_date,
        bottle_id=bottle_id,
        batch_id=batch_id,
        defect_ids_raw=defect_ids,
        search=search,
        status_filter=status_filter,
        page=page,
        page_size=page_size,
    )


@router.post("/save", response_model=List[ReturnedStockResponse])
def save_returned_stock_batch(
    payload: ReturnedStockBatchSaveRequest,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Create or sync all daily rows sharing one Returned Stock entry_id in one transaction."""
    return service.save_returned_stock_batch(db, payload, current_user)


@router.get("/{header_id}", response_model=ReturnedStockResponse)
def get_returned_stock(
    header_id: int,
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Fetch one Returned Stock header with its bottle name and defect list."""
    return service.get_returned_stock(db, header_id)


@router.post("", response_model=ReturnedStockResponse, status_code=status.HTTP_201_CREATED)
def create_returned_stock(
    payload: ReturnedStockCreate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Create a Returned Stock header and defect associations in one transaction."""
    return service.create_returned_stock(db, payload, current_user)


@router.put("/{header_id}", response_model=ReturnedStockResponse)
def update_returned_stock(
    header_id: int,
    payload: ReturnedStockUpdate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Update a Returned Stock header and replace its defect associations in one transaction."""
    return service.update_returned_stock(db, header_id, payload, current_user)


@router.delete("/{header_id}", response_model=ReturnedStockDeleteResponse)
def delete_returned_stock(
    header_id: int,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Delete a Returned Stock header and cascade-delete its defect associations."""
    return service.delete_returned_stock(db, header_id, current_user)


@router.delete("/by-entry/{entry_id}", response_model=ReturnedStockDeleteResponse)
def delete_returned_stock_entry(
    entry_id: str,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Delete every Returned Stock header that shares one entry_id."""
    return service.delete_returned_stock_by_entry_id(db, entry_id, current_user)
