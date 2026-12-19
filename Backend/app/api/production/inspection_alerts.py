"""Router for Hot & Cold Inspection hourly endpoints and paused defect/job-change push alerts.

Hourly Hotend Inspection Report reads and writes strictly against the ``hotend.*``
tables via ``app.services.hotend_inspection``. Push notification dispatch remains
paused behind ``settings.ENABLE_PUSH_NOTIFICATIONS`` (False by default).
"""

from collections import defaultdict
from datetime import date
import json
import logging

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.api.permissions import MODULE_QUALITY_CONTROL, require_module_edit, require_module_read
from app.core.config import settings
from app.db.session import get_db
from app.models.auth import AuthUser
from app.models.push_notification import (
    DefectAlert,
    DefectAlertDelivery,
    PushSubscription,
)
from app.schemas.push_notification import (
    DefectAlertCreateRequest,
    DefectAlertCreateResponse,
    DefectAlertRecipientResult,
    HourlyHotEndLoadResponse,
    HourlyHotEndRangeResponse,
    HourlyHotEndSaveRequest,
    HourlyHotEndSaveResponse,
    JobChangeNotifyRequest,
    JobChangeNotifyResponse,
)
from app.services.hotend_inspection import (
    load_hourly_hot_end_range,
    load_hourly_hot_end_single,
    save_hourly_hot_end_to_hotend,
)
from app.services.push_notifications import (
    build_defect_notification_payload,
    dispatch_defect_alert_background,
    is_duplicate_job_change,
    normalize_cavity_label,
    queue_job_change_notifications,
    vapid_is_configured,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["Inspection Defect Alerts"])


@router.get("/hourly-hot-end/range", response_model=HourlyHotEndRangeResponse)
def get_hourly_hot_end_range(
    from_date: date = Query(..., alias="from"),
    to_date: date = Query(..., alias="to"),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Batched range load endpoint reading from ``hotend.*`` tables."""
    if from_date > to_date:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="'from' date must be on or before 'to' date.",
        )
    if (to_date - from_date).days > 62:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Date range cannot exceed 62 days.",
        )
    return load_hourly_hot_end_range(db, from_date, to_date)


@router.get("/hourly-hot-end", response_model=HourlyHotEndLoadResponse)
def get_hourly_hot_end_entries(
    inspection_date: date = Query(..., alias="date"),
    machine_no: int = Query(..., ge=1, le=4),
    _user: AuthUser = Depends(require_module_read(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Batched single-machine/single-date load endpoint reading from ``hotend.*`` tables."""
    return load_hourly_hot_end_single(db, inspection_date, machine_no)


@router.post("/hourly-hot-end/save", response_model=HourlyHotEndSaveResponse)
def save_hourly_hot_end_inspection(
    body: HourlyHotEndSaveRequest,
    background_tasks: BackgroundTasks,
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Transactional save endpoint for Hourly Hotend Inspection (writes ``hotend.*`` tables).

    Notifications remain paused while ``settings.ENABLE_PUSH_NOTIFICATIONS`` is False.
    """
    del background_tasks
    return save_hourly_hot_end_to_hotend(db, body, user)


@router.post("/job-change/notify", response_model=JobChangeNotifyResponse)
def notify_job_change(
    body: JobChangeNotifyRequest,
    background_tasks: BackgroundTasks,
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """
    Job Changeover notification endpoint. Keeps URL, request body, and response body
    identical while disabled by default when ``settings.ENABLE_PUSH_NOTIFICATIONS`` is False.
    """
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return JobChangeNotifyResponse(
            ok=True,
            deduplicated=False,
            notified_users_count=0,
            notified_users=[],
            unreachable_recipients=[],
            notification_failed=False,
            notification_warning="notifications paused",
            message="Notifications are paused",
        )

    shift_str = str(body.shift).strip()
    hour_str = (body.hour_slot or "").strip() or None
    end_str = body.end_job_time.strip()
    new_job_str = body.new_job.strip()
    mould_set_str = body.mould_set_no.strip()
    start_str = body.start_time.strip()
    product_str = (body.product or "").strip() or None

    fingerprint = (
        body.date.isoformat(),
        shift_str,
        hour_str or "",
        product_str or "",
        end_str,
        new_job_str,
        mould_set_str,
        start_str,
    )
    if is_duplicate_job_change(body.machine_no, fingerprint):
        return JobChangeNotifyResponse(
            ok=True,
            deduplicated=True,
            notified_users_count=0,
            notified_users=[],
            unreachable_recipients=[],
            message="Job change already alerted recently",
        )

    notified_users: list[str] = []
    unreachable_recipients = []
    notification_failed = False
    notification_warning = None
    group_status = "empty_group"

    try:
        notified_users, unreachable_recipients, group_status = queue_job_change_notifications(
            db,
            machine_no=body.machine_no,
            inspection_date=body.date,
            hour_slot=hour_str,
            new_job=new_job_str,
            mould_set_no=mould_set_str,
            start_time=start_str,
            reporter=user,
            background_tasks=background_tasks,
        )
    except Exception as exc:
        db.rollback()
        logger.exception("Notification dispatch failed on Job Changeover notify: %s", exc)
        notification_failed = True
        notification_warning = "Applied, but notification failed"

    notified_users_count = len(notified_users)
    if notification_failed:
        message = notification_warning or "Applied, but notification failed"
    elif notified_users_count > 0:
        u_word = "user" if notified_users_count == 1 else "users"
        message = f"Job change alerted to {notified_users_count} {u_word}"
    elif group_status == "empty_group":
        notification_warning = "alert group is empty"
        message = "Applied, but the alert group is empty"
    else:
        notification_warning = "no active push subscription"
        message = "Applied, but nobody in the alert group has notifications enabled"

    return JobChangeNotifyResponse(
        ok=True,
        deduplicated=False,
        notified_users_count=notified_users_count,
        notified_users=notified_users,
        unreachable_recipients=unreachable_recipients,
        notification_failed=notification_failed,
        notification_warning=notification_warning,
        message=message,
    )


@router.post("/defect-alerts", response_model=DefectAlertCreateResponse)
def create_and_send_defect_alert(
    body: DefectAlertCreateRequest,
    background_tasks: BackgroundTasks,
    user: AuthUser = Depends(require_module_edit(MODULE_QUALITY_CONTROL)),
    db: Session = Depends(get_db),
):
    """Persist and dispatch defect push alert (disabled while notifications are paused)."""
    if not settings.ENABLE_PUSH_NOTIFICATIONS:
        return DefectAlertCreateResponse(
            alert_id=0,
            queued_count=0,
            skipped_count=0,
            failed_count=0,
            results=[],
        )

    unique_recipients = list(dict.fromkeys(uid.strip() for uid in body.recipient_user_ids if uid.strip()))
    first = body.defects[0]
    moulds = ", ".join(dict.fromkeys((d.mould or "").strip() for d in body.defects if (d.mould or "").strip()))
    remarks = " | ".join(dict.fromkeys((d.remark or "").strip() for d in body.defects if (d.remark or "").strip()))

    if len(body.defects) == 1:
        defect_summary = first.defect_type.strip()
        cavity_summary = normalize_cavity_label(first.cavity)
    else:
        defect_summary = "; ".join(
            dict.fromkeys(f"S{d.section}-{normalize_cavity_label(d.cavity)}: {d.defect_type}" for d in body.defects)
        )[:490]
        cavity_summary = "Multiple"

    alert = DefectAlert(
        machine_no=body.machine_no,
        section_no=first.section,
        cavity=cavity_summary[:20],
        defect_type=defect_summary,
        mould=moulds[:100] or None,
        remark=remarks or None,
        note=(body.note or "").strip() or None,
        defects_json=json.dumps([d.model_dump() for d in body.defects]),
        inspection_date=body.date,
        shift=str(body.shift),
        hour_slot=body.hour_slot.strip(),
        sent_by=user.employee_id,
    )
    db.add(alert)
    db.flush()

    recipient_users = (
        db.query(AuthUser)
        .filter(AuthUser.employee_id.in_(unique_recipients))
        .all()
    ) if unique_recipients else []
    name_by_id = {u.employee_id: u.employee_name for u in recipient_users}

    subs = (
        db.query(PushSubscription)
        .filter(PushSubscription.user_id.in_(unique_recipients))
        .all()
    ) if unique_recipients else []
    sub_ids_by_user: dict[str, list[int]] = defaultdict(list)
    for sub in subs:
        sub_ids_by_user[sub.user_id].append(sub.id)

    vapid_ready = vapid_is_configured()
    queued_subs_by_user: dict[str, list[int]] = {}
    results: list[DefectAlertRecipientResult] = []
    queued_count = 0
    skipped_count = 0
    failed_count = 0

    for uid in unique_recipients:
        user_sub_ids = sub_ids_by_user.get(uid, [])
        emp_name = name_by_id.get(uid)
        if not user_sub_ids:
            status_str = "skipped_no_subscription"
            err_str = "No active push subscription"
            skipped_count += 1
        elif not vapid_ready:
            status_str = "failed"
            err_str = "Push notifications are not configured on the server (missing VAPID keys)"
            failed_count += 1
        else:
            status_str = "queued"
            err_str = None
            queued_count += 1
            queued_subs_by_user[uid] = user_sub_ids

        db.add(
            DefectAlertDelivery(
                alert_id=alert.id,
                user_id=uid,
                status=status_str,
                error=err_str,
            )
        )
        results.append(
            DefectAlertRecipientResult(
                user_id=uid,
                employee_name=emp_name,
                status=status_str,
                error=err_str,
                subscription_count=len(user_sub_ids),
            )
        )

    db.commit()

    if queued_subs_by_user:
        payload = build_defect_notification_payload(
            machine_no=body.machine_no,
            date_iso=body.date.isoformat(),
            hour_slot=body.hour_slot.strip(),
            defects=[d.model_dump() for d in body.defects],
            reporter_name=user.employee_name,
            alert_id=alert.id,
            note=body.note,
        )
        background_tasks.add_task(
            dispatch_defect_alert_background,
            alert.id,
            queued_subs_by_user,
            payload,
        )

    return DefectAlertCreateResponse(
        alert_id=alert.id,
        queued_count=queued_count,
        skipped_count=skipped_count,
        failed_count=failed_count,
        results=results,
    )
