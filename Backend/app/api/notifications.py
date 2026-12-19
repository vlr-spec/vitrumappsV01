"""API endpoints for Web Push subscriptions, VAPID key discovery, and alert recipients."""

from collections import Counter
from datetime import datetime, timezone
from typing import List

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.api.auth import get_current_user
from app.api.permissions import MODULE_QUALITY_CONTROL, require_module_edit
from app.core.config import settings
from app.db.session import get_db
from app.models.auth import AuthUser
from app.models.push_notification import AlertRecipient, PushSubscription
from app.models.user import User as ProductionUser
from app.schemas.push_notification import (
    AlertRecipientConfigItem,
    AlertRecipientsSettingsResponse,
    AlertRecipientsUpdateRequest,
    PushRecipientItem,
    PushSubscribeRequest,
    PushSubscribeResponse,
    PushTestResponse,
    PushUnsubscribeRequest,
    PushUnsubscribeResponse,
    VapidPublicKeyResponse,
)
from app.services.push_notifications import (
    build_defect_notification_payload,
    dispatch_to_subscriptions,
    vapid_is_configured,
)

router = APIRouter(prefix="/api/notifications", tags=["Notifications"])


@router.get("/vapid-public-key", response_model=VapidPublicKeyResponse)
def get_vapid_public_key(_user: AuthUser = Depends(get_current_user)):
    """Return the server VAPID public key so the browser can subscribe."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return VapidPublicKeyResponse(public_key="", configured=False)
    return VapidPublicKeyResponse(
        public_key=(settings.VAPID_PUBLIC_KEY or "").strip(),
        configured=vapid_is_configured(),
    )


@router.post("/subscribe", response_model=PushSubscribeResponse)
def subscribe_push(
    body: PushSubscribeRequest,
    user: AuthUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Save or update the authenticated user's browser Web Push subscription."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return PushSubscribeResponse(ok=False, subscription_id=0, endpoint=body.endpoint)
    existing = (
        db.query(PushSubscription)
        .filter(PushSubscription.endpoint == body.endpoint)
        .first()
    )
    now = datetime.now(timezone.utc)
    if existing:
        existing.user_id = user.employee_id
        existing.p256dh = body.keys.p256dh
        existing.auth = body.keys.auth
        if body.user_agent is not None:
            existing.user_agent = body.user_agent
        existing.last_used_at = now
        sub = existing
    else:
        sub = PushSubscription(
            user_id=user.employee_id,
            endpoint=body.endpoint,
            p256dh=body.keys.p256dh,
            auth=body.keys.auth,
            user_agent=body.user_agent,
            last_used_at=now,
        )
        db.add(sub)

    db.commit()
    db.refresh(sub)
    return PushSubscribeResponse(ok=True, subscription_id=sub.id, endpoint=sub.endpoint)


@router.post("/unsubscribe", response_model=PushUnsubscribeResponse)
def unsubscribe_push(
    body: PushUnsubscribeRequest,
    user: AuthUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Remove a browser Web Push subscription belonging to the current user."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return PushUnsubscribeResponse(ok=True, deleted=False)
    sub = (
        db.query(PushSubscription)
        .filter(
            PushSubscription.endpoint == body.endpoint,
            PushSubscription.user_id == user.employee_id,
        )
        .first()
    )
    if not sub:
        return PushUnsubscribeResponse(ok=True, deleted=False)

    db.delete(sub)
    db.commit()
    return PushUnsubscribeResponse(ok=True, deleted=True)


@router.get("/recipients", response_model=List[PushRecipientItem])
def list_notification_recipients(
    _user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """
    List active ERP users who can receive defect alerts, with a flag indicating
    whether they have at least one registered push subscription.
    Requires Quality Control edit permission (Hot & Cold Inspection).
    """
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return []
    users = (
        db.query(AuthUser)
        .filter(AuthUser.is_active == True)  # noqa: E712
        .order_by(AuthUser.employee_name.asc())
        .all()
    )
    legacy_rows = db.query(ProductionUser).all()
    legacy_by_id = {row.employee_id: row for row in legacy_rows}

    sub_counts = Counter(
        uid for (uid,) in db.query(PushSubscription.user_id).all()
    )

    items: List[PushRecipientItem] = []
    for u in users:
        legacy = legacy_by_id.get(u.employee_id)
        count = sub_counts.get(u.employee_id, 0)
        items.append(
            PushRecipientItem(
                employee_id=u.employee_id,
                employee_name=u.employee_name,
                department=legacy.department if legacy else "",
                role=legacy.role if legacy else "Viewer",
                has_subscription=count > 0,
                subscription_count=count,
            )
        )
    return items


@router.get("/alert-recipients", response_model=AlertRecipientsSettingsResponse)
def get_alert_recipients_settings(
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Return configured alert_recipients rows alongside all active ERP users."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return AlertRecipientsSettingsResponse(items=[], users=[])
    rows = (
        db.query(AlertRecipient)
        .order_by(AlertRecipient.machine_no.asc().nullsfirst(), AlertRecipient.user_id.asc())
        .all()
    )
    users = list_notification_recipients(_user=user, db=db)
    return AlertRecipientsSettingsResponse(
        items=[
            AlertRecipientConfigItem(
                id=r.id,
                user_id=r.user_id,
                machine_no=r.machine_no,
                active=bool(r.active),
            )
            for r in rows
        ],
        users=users,
    )


@router.put("/alert-recipients", response_model=AlertRecipientsSettingsResponse)
def update_alert_recipients_settings(
    body: AlertRecipientsUpdateRequest,
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Replace configured alert_recipients rules cleanly (Quality Control editors)."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return AlertRecipientsSettingsResponse(items=[], users=[])
    deduped: dict[tuple[str, int | None], AlertRecipientConfigItem] = {}
    for item in body.items:
        uid = item.user_id.strip()
        if not uid:
            continue
        deduped[(uid, item.machine_no)] = AlertRecipientConfigItem(
            user_id=uid,
            machine_no=item.machine_no,
            active=item.active,
        )

    db.query(AlertRecipient).delete()
    for entry in deduped.values():
        db.add(
            AlertRecipient(
                user_id=entry.user_id,
                machine_no=entry.machine_no,
                active=entry.active,
            )
        )
    db.commit()
    return get_alert_recipients_settings(user=user, db=db)


# TEMP-TEST: Remove this endpoint after verifying mobile push delivery.
@router.post("/test", response_model=PushTestResponse)
def send_test_notification(
    user: AuthUser = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Send a temporary sample defect notification strictly to the caller's own subscribed devices."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS or not settings.ENABLE_NOTIFICATION_TEST:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Test notification endpoint is disabled.",
        )

    if not vapid_is_configured():
        return PushTestResponse(
            ok=False,
            sent_count=0,
            failed_count=0,
            removed_stale_count=0,
            detail="VAPID keys are not configured on the server.",
        )

    subs = (
        db.query(PushSubscription)
        .filter(PushSubscription.user_id == user.employee_id)
        .all()
    )
    if not subs:
        return PushTestResponse(
            ok=False,
            sent_count=0,
            failed_count=0,
            removed_stale_count=0,
            detail="No active push subscription found for your account on this device.",
        )

    today_iso = datetime.now(timezone.utc).date().isoformat()
    payload = build_defect_notification_payload(
        machine_no=1,
        date_iso=today_iso,
        hour_slot="10 AM",
        defects=[{"section": 3, "cavity": "Front", "defect_type": "Cracked"}],
        reporter_name=user.employee_name,
    )
    payload["title"] = "TEST - Machine 1, Section 3, Front, Cracked"
    payload["tag"] = "vitrum-defect-test"

    sent, failed, removed_stale, errors = dispatch_to_subscriptions(db, subs, payload)
    db.commit()

    detail = (
        f"Sent test notification to {sent} device(s)."
        if sent > 0
        else f"Push failed: {'; '.join(errors[:2]) or 'Unknown error'}"
    )
    return PushTestResponse(
        ok=sent > 0,
        sent_count=sent,
        failed_count=failed,
        removed_stale_count=removed_stale,
        detail=detail,
    )
