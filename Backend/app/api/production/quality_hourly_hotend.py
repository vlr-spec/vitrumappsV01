"""Real-time Hourly Hotend Inspection endpoints mounted at ``/api/quality/hourly-hotend``.

Works strictly against existing ``hotend.*`` tables with zero DDL/schema modifications.
"""

import asyncio
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from app.api.permissions import MODULE_QUALITY_CONTROL, require_module_edit, require_module_read
from app.db.session import get_db
from app.models.auth import AuthUser
from app.schemas.push_notification import (
    QualityHourlyChangeoverSaveRequest,
    QualityHourlyChangeoverSaveResponse,
    QualityHourlyHotEndHydrateResponse,
    QualityHourlyHotEndSaveRequest,
    QualityHourlyHotEndSaveResponse,
)
from app.services.hotend_inspection import (
    hydrate_quality_hourly_hotend,
    upsert_quality_hourly_changeover,
    upsert_quality_hourly_hotend_slot,
)
from app.services.hotend_realtime import subscribe_hourly_hotend, unsubscribe_hourly_hotend
from app.services.hotend_slots import IST_TZ

router = APIRouter(tags=["Quality Hourly Hotend"])

_SSE_KEEPALIVE_SECONDS = 20.0


def _parse_dates_param(raw_dates: Optional[str]) -> list[date]:
    if not raw_dates or not raw_dates.strip():
        today_ist = datetime.now(IST_TZ).date()
        return [today_ist - timedelta(days=1), today_ist]

    parsed: list[date] = []
    seen: set[date] = set()
    for part in raw_dates.split(","):
        cleaned = part.strip()
        if not cleaned:
            continue
        try:
            dt = date.fromisoformat(cleaned)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid date '{cleaned}' in dates parameter. Expected YYYY-MM-DD.",
            ) from exc
        if dt not in seen:
            seen.add(dt)
            parsed.append(dt)

    if not parsed:
        today_ist = datetime.now(IST_TZ).date()
        return [today_ist - timedelta(days=1), today_ist]

    if len(parsed) > 62:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot request more than 62 dates at once.",
        )
    return parsed


@router.get("", response_model=QualityHourlyHotEndHydrateResponse)
def get_quality_hourly_hotend(
    dates: Optional[str] = Query(default=None, description="Comma-separated YYYY-MM-DD dates"),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Batched hydration for Hourly Hotend inspection entries, staff, changeovers & seq."""
    parsed_dates = _parse_dates_param(dates)
    return hydrate_quality_hourly_hotend(db, parsed_dates)


@router.put("", response_model=QualityHourlyHotEndSaveResponse)
def put_quality_hourly_hotend(
    body: QualityHourlyHotEndSaveRequest,
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Transactional slot upsert + immediate post-commit real-time broadcast."""
    return upsert_quality_hourly_hotend_slot(db, body, user)


@router.put("/changeover", response_model=QualityHourlyChangeoverSaveResponse)
def put_quality_hourly_changeover(
    body: QualityHourlyChangeoverSaveRequest,
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Persist job changeover into existing ``hotend.job_changeovers`` + live broadcast."""
    return upsert_quality_hourly_changeover(db, body, user)


@router.get("/stream")
async def stream_quality_hourly_hotend(
    request: Request,
    dates: Optional[str] = Query(default=None, description="Comma-separated YYYY-MM-DD dates"),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
):
    """Server-Sent Events stream pushing ``HOURLY_HOTEND_UPDATED`` deltas for subscribed dates."""
    date_list = [d.isoformat() for d in _parse_dates_param(dates)] if dates else []
    sub = subscribe_hourly_hotend(date_list or None)

    async def event_generator():
        try:
            yield ": connected\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    frame = await asyncio.wait_for(sub.queue.get(), timeout=_SSE_KEEPALIVE_SECONDS)
                    yield frame
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            unsubscribe_hourly_hotend(sub)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
