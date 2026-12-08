# pyrefly: ignore [missing-import]
from typing import Optional

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.permissions import (
    MODULE_QUALITY_CONTROL,
    require_module_edit,
    require_module_read,
)
from app.db.session import get_db
from app.models.auth import AuthUser
from app.schemas.packing_conversion import (
    PackingConversionCreate,
    PackingConversionDeleteResponse,
    PackingConversionLegCreate,
    PackingConversionLegDeleteResponse,
    PackingConversionLegResponse,
    PackingConversionListResponse,
    PackingConversionResponse,
    PackingConversionStatusUpdate,
    PackingConversionUpdate,
)
from app.services import packing_conversion_service as service

router = APIRouter(prefix="/packing-conversions", tags=["Packing Conversions"])


@router.get("", response_model=PackingConversionListResponse)
def list_packing_conversions(
    entry_date: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    batch_id: Optional[str] = None,
    bottle_id: Optional[int] = None,
    pack_type: Optional[str] = None,
    search: Optional[str] = None,
    status_filter: Optional[str] = Query(None, alias="status"),
    page: int = Query(1, ge=1),
    page_size: Optional[int] = Query(None, ge=1, le=500),
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Paginated list of packing conversions with ordered legs and waterfall balances."""
    return service.list_conversions(
        db,
        entry_date=entry_date,
        from_date=from_date,
        to_date=to_date,
        batch_id=batch_id,
        bottle_id=bottle_id,
        pack_type=pack_type,
        search=search,
        status_filter=status_filter,
        page=page,
        page_size=page_size,
    )


@router.get("/{conversion_id}", response_model=PackingConversionResponse)
def get_packing_conversion(
    conversion_id: int,
    db: Session = Depends(get_db),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Fetch one packing conversion header with ordered legs and waterfall fields."""
    return service.get_conversion(db, conversion_id)


@router.post("", response_model=PackingConversionResponse, status_code=status.HTTP_201_CREATED)
def create_packing_conversion(
    payload: PackingConversionCreate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Create a packing conversion header and 0..N ordered legs in one transaction."""
    return service.create_conversion(db, payload, current_user)


@router.put("/{conversion_id}", response_model=PackingConversionResponse)
def update_packing_conversion(
    conversion_id: int,
    payload: PackingConversionUpdate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Update a packing conversion header and sync its legs in one transaction."""
    return service.update_conversion(db, conversion_id, payload, current_user)


@router.post(
    "/{conversion_id}/legs",
    response_model=PackingConversionLegResponse,
    status_code=status.HTTP_201_CREATED,
)
def add_packing_conversion_leg(
    conversion_id: int,
    payload: PackingConversionLegCreate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Append one leg to an existing packing conversion."""
    return service.append_leg(db, conversion_id, payload, current_user)


@router.delete(
    "/{conversion_id}/legs/{leg_id}",
    response_model=PackingConversionLegDeleteResponse,
)
def remove_packing_conversion_leg(
    conversion_id: int,
    leg_id: int,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Delete one leg scoped to header_id and compact remaining leg_order values."""
    return service.delete_leg(db, conversion_id, leg_id, current_user)


@router.patch("/{conversion_id}/status", response_model=PackingConversionResponse)
def toggle_packing_conversion_status(
    conversion_id: int,
    payload: PackingConversionStatusUpdate,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Transition a packing conversion between 'pending' and 'completed'."""
    return service.update_status(db, conversion_id, payload, current_user)


@router.delete("/{conversion_id}", response_model=PackingConversionDeleteResponse)
def delete_packing_conversion(
    conversion_id: int,
    db: Session = Depends(get_db),
    current_user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
):
    """Delete legs then header in one transaction."""
    return service.delete_conversion(db, conversion_id, current_user)
