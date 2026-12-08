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
from app.schemas.pdi import (
    PdiBatchSaveRequest,
    PdiCreate,
    PdiDeleteResponse,
    PdiListResponse,
    PdiResponse,
    PdiUpdate,
)
from app.services import pdi_service as service

router = APIRouter(prefix="/pdi", tags=["PDI"])


@router.get("", response_model=PdiListResponse)
def list_pdi_records(
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    bottle_id: Optional[int] = None,
    batch_id: Optional[str] = None,
    search: Optional[str] = None,
    status_filter: Optional[str] = Query(None, alias="status"),
    page: int = Query(1, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=2000),
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Paginated list of sqc.pdi rows with optional filters."""
    return service.list_pdi(
        db,
        from_date=from_date,
        to_date=to_date,
        bottle_id=bottle_id,
        batch_id=batch_id,
        search=search,
        status_filter=status_filter,
        page=page,
        page_size=page_size,
    )


@router.post("/save", response_model=List[PdiResponse])
def save_pdi_batch(
    payload: PdiBatchSaveRequest,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Create or sync all daily rows sharing one PDI entry_id in one transaction."""
    return service.save_pdi_batch(db, payload, current_user)


@router.get("/{pdi_id}", response_model=PdiResponse)
def get_pdi_record(
    pdi_id: int,
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Fetch one sqc.pdi row by id."""
    return service.get_pdi(db, pdi_id)


@router.post("", response_model=PdiResponse, status_code=status.HTTP_201_CREATED)
def create_pdi_record(
    payload: PdiCreate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Insert a new sqc.pdi row."""
    return service.create_pdi(db, payload, current_user)


@router.put("/{pdi_id}", response_model=PdiResponse)
@router.patch("/{pdi_id}", response_model=PdiResponse)
def update_pdi_record(
    pdi_id: int,
    payload: PdiUpdate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Update an existing sqc.pdi row."""
    return service.update_pdi(db, pdi_id, payload, current_user)


@router.delete("/{pdi_id}", response_model=PdiDeleteResponse)
def delete_pdi_record(
    pdi_id: int,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Delete a sqc.pdi row by id."""
    return service.delete_pdi(db, pdi_id, current_user)


@router.delete("/by-entry/{entry_id}", response_model=PdiDeleteResponse)
def delete_pdi_entry(
    entry_id: str,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Delete every sqc.pdi row that shares one entry_id."""
    return service.delete_pdi_by_entry_id(db, entry_id, current_user)
