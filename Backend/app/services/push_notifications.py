"""Web Push notification helper service, fixed alert group resolution, and background delivery dispatcher."""

from collections import defaultdict
from datetime import date, datetime, timezone
import json
import logging
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.auth import AuthUser
from app.models.push_notification import (
    AlertRecipient,
    DefectAlert,
    DefectAlertDelivery,
    DefectAlertNotified,
    PushSubscription,
)
from app.schemas.push_notification import DefectAlertRecipientResult

logger = logging.getLogger(__name__)

_CAVITY_LABELS = {
    "F": "Front",
    "M": "Middle",
    "R": "Rear",
}


def vapid_is_configured() -> bool:
    """Return True when both VAPID public and private keys are set."""
    return bool((settings.VAPID_PUBLIC_KEY or "").strip() and (settings.VAPID_PRIVATE_KEY or "").strip())


def normalize_cavity_label(cavity: str) -> str:
    """Convert shorthand cavity codes ('F', 'M', 'R') to readable labels."""
    cleaned = (cavity or "").strip()
    return _CAVITY_LABELS.get(cleaned.upper(), cleaned or "Unknown")


def build_defect_deep_link(machine_no: int, date_iso: str, hour_slot: str) -> str:
    """Build hash deep-link URL opening Machine View for the exact machine/date/hour."""
    encoded_hour = quote(hour_slot or "", safe="")
    return f"#/hot-cold-inspection?tab=machine-view&machine={machine_no}&date={date_iso}&hour={encoded_hour}"


def build_job_change_deep_link(
    machine_no: int,
    date_iso: str,
    hour_slot: Optional[str] = None,
) -> str:
    """Build hash deep-link URL opening Hourly Hotend Inspection Report for the given machine/date."""
    base = f"#/hot-cold-inspection?tab=hourly-hot-end&machine={machine_no}&date={date_iso}"
    if hour_slot and hour_slot.strip():
        return f"{base}&hour={quote(hour_slot.strip(), safe='')}"
    return base


def build_job_change_notification_payload(
    *,
    machine_no: int,
    date_iso: str,
    new_job: str,
    mould_set_no: str,
    start_time: str,
    reporter_name: str,
    hour_slot: Optional[str] = None,
) -> Dict[str, Any]:
    """Build short lock-screen-friendly Web Push JSON payload for an applied Job Changeover."""
    title = f"JOB CHANGE - Machine {machine_no}"
    body = (
        f"New job: {new_job.strip()} | Mould set: {mould_set_no.strip()} | "
        f"Start {start_time.strip()} | by {reporter_name}"
    )
    if len(body) > 200:
        body = f"{body[:197]}..."

    deep_link = build_job_change_deep_link(machine_no, date_iso, hour_slot=hour_slot)
    return {
        "title": title,
        "body": body,
        "icon": "icon-192.png",
        "badge": "notification-badge.png",
        "tag": f"vitrum-job-change-m{machine_no}-{date_iso}",
        "renotify": True,
        "data": {
            "url": deep_link,
            "event_type": "job_change",
            "machine_no": machine_no,
            "date": date_iso,
            "hour_slot": (hour_slot or "").strip() or None,
        },
    }


def build_defect_notification_payload(
    *,
    machine_no: int,
    date_iso: str,
    hour_slot: str,
    defects: List[Dict[str, Any]],
    reporter_name: str,
    alert_id: Optional[int] = None,
    note: Optional[str] = None,
) -> Dict[str, Any]:
    """Build short lock-screen-friendly Web Push JSON payload using Logo.jpg-derived icon/badge."""
    slot_clean = (hour_slot or "").strip()
    is_range_slot = "-" in slot_clean

    if len(defects) == 1:
        item = defects[0]
        section = item["section"]
        cavity_label = normalize_cavity_label(str(item.get("cavity", "")))
        defect_name = str(item.get("defect_type", "")).strip()
        if is_range_slot:
            title = f"DEFECT - Machine {machine_no} | {slot_clean}"
            body = f"Sec {section} {cavity_label} {defect_name} | by {reporter_name}"
        else:
            title = f"DEFECT - Machine {machine_no}, Section {section}"
            body = f"{cavity_label} | {defect_name} | {slot_clean} | by {reporter_name}"
    else:
        parts = [
            f"Sec {item['section']} {normalize_cavity_label(str(item.get('cavity', '')))} {str(item.get('defect_type', '')).strip()}"
            for item in defects[:2]
        ]
        summary = ", ".join(parts)
        if len(defects) > 2:
            summary = f"{summary}..."
        if is_range_slot:
            title = f"DEFECT - Machine {machine_no} | {slot_clean}"
            body = f"{len(defects)} defects: {summary} | by {reporter_name}"
        else:
            title = f"DEFECT - Machine {machine_no}"
            body = f"{len(defects)} defects: {summary} | {slot_clean} | by {reporter_name}"

    if note and note.strip():
        body = f"{body} ({note.strip()[:60]})"

    if len(body) > 200:
        body = f"{body[:197]}..."

    deep_link = build_defect_deep_link(machine_no, date_iso, slot_clean)
    return {
        "title": title,
        "body": body,
        "icon": "icon-192.png",
        "badge": "notification-badge.png",
        "tag": f"vitrum-defect-m{machine_no}-{date_iso}",
        "renotify": True,
        "data": {
            "url": deep_link,
            "machine_no": machine_no,
            "date": date_iso,
            "hour_slot": slot_clean,
            "alert_id": alert_id,
        },
    }


def _send_single_push(subscription: PushSubscription, payload_json: str) -> Tuple[bool, Optional[int], Optional[str]]:
    """
    Send one Web Push notification synchronously.
    Returns (success, http_status_code, error_message_if_error).
    """
    try:
        from pywebpush import WebPushException, webpush
    except ImportError as exc:
        return False, None, f"pywebpush not installed: {exc}"

    sub_info = {
        "endpoint": subscription.endpoint,
        "keys": {
            "p256dh": subscription.p256dh,
            "auth": subscription.auth,
        },
    }
    subject = (settings.VAPID_SUBJECT or "").strip() or "mailto:alerts@vitrumglass.local"
    try:
        resp = webpush(
            subscription_info=sub_info,
            data=payload_json,
            vapid_private_key=settings.VAPID_PRIVATE_KEY.strip(),
            vapid_claims={"sub": subject},
            ttl=300,
        )
        status_code = getattr(resp, "status_code", 201)
        return True, status_code, None
    except WebPushException as exc:
        status_code = getattr(getattr(exc, "response", None), "status_code", None)
        return False, status_code, str(exc)
    except Exception as exc:
        return False, None, str(exc)


def dispatch_to_subscriptions(
    db: Session,
    subscriptions: List[PushSubscription],
    payload: Dict[str, Any],
) -> Tuple[int, int, int, List[str]]:
    """
    Send push payload to each subscription, prune 404/410 subscriptions,
    and update last_used_at on successful sends. Does not commit caller's session.
    """
    payload_json = json.dumps(payload)
    sent = 0
    failed = 0
    removed_stale = 0
    errors: List[str] = []
    now = datetime.now(timezone.utc)

    for sub in subscriptions:
        ok, status_code, err_msg = _send_single_push(sub, payload_json)
        if ok:
            sent += 1
            sub.last_used_at = now
            logger.info(
                "[Push] Delivery succeeded sub_id=%s user_id=%s status=%s",
                sub.id,
                sub.user_id,
                status_code,
            )
            continue

        if status_code in (404, 410):
            removed_stale += 1
            logger.info(
                "[Push] Removing stale subscription sub_id=%s user_id=%s status=%s",
                sub.id,
                sub.user_id,
                status_code,
            )
            db.delete(sub)
            errors.append(f"Subscription expired (HTTP {status_code})")
        else:
            failed += 1
            logger.warning(
                "[Push] Delivery failed sub_id=%s user_id=%s status=%s error=%s",
                sub.id,
                sub.user_id,
                status_code,
                err_msg,
            )
            if err_msg:
                errors.append(err_msg)

    return sent, failed, removed_stale, errors


def dispatch_defect_alert_background(
    alert_id: int,
    subscription_ids_by_user: Dict[str, List[int]],
    payload: Dict[str, Any],
) -> None:
    """
    BackgroundTasks worker: dispatches Web Push notifications using its own DB session,
    prunes expired 404/410 subscriptions, and updates DefectAlertDelivery rows.
    """
    logger.info(
        "[Push] Background dispatch started alert_id=%s users=%s title=%r body=%r",
        alert_id,
        list(subscription_ids_by_user.keys()),
        payload.get("title"),
        payload.get("body"),
    )
    if not subscription_ids_by_user:
        return

    db = SessionLocal()
    try:
        deliveries = (
            db.query(DefectAlertDelivery)
            .filter(DefectAlertDelivery.alert_id == alert_id)
            .all()
        )
        delivery_by_user = {d.user_id: d for d in deliveries}

        all_sub_ids = [sid for ids in subscription_ids_by_user.values() for sid in ids]
        subs = (
            db.query(PushSubscription)
            .filter(PushSubscription.id.in_(all_sub_ids))
            .all()
        ) if all_sub_ids else []
        sub_by_id = {s.id: s for s in subs}

        for user_id, sub_ids in subscription_ids_by_user.items():
            user_subs = [sub_by_id[sid] for sid in sub_ids if sid in sub_by_id]
            delivery = delivery_by_user.get(user_id)
            if not user_subs:
                logger.info("[Push] alert_id=%s user_id=%s had 0 active sub rows at send time", alert_id, user_id)
                if delivery:
                    delivery.status = "skipped_no_subscription"
                    delivery.error = "no active push subscription"
                continue

            sent, failed, removed_stale, errors = dispatch_to_subscriptions(db, user_subs, payload)
            logger.info(
                "[Push] alert_id=%s user_id=%s summary sent=%s failed=%s stale_removed=%s",
                alert_id,
                user_id,
                sent,
                failed,
                removed_stale,
            )
            if delivery:
                if sent > 0:
                    delivery.status = "sent"
                    delivery.error = None if not errors else "; ".join(errors[:2])
                elif removed_stale > 0 and len(errors) == removed_stale:
                    delivery.status = "stale_removed"
                    delivery.error = "; ".join(errors[:2])
                else:
                    delivery.status = "failed"
                    delivery.error = "; ".join(errors[:2]) if errors else "Push delivery failed"

        db.commit()
    except Exception:
        db.rollback()
        logger.exception("[Push] Unhandled error in dispatch_defect_alert_background alert_id=%s", alert_id)
    finally:
        db.close()


def get_alert_group(
    event_type: str = "defect",
    machine_no: Optional[int] = None,
    db: Optional[Session] = None,
) -> List[AuthUser]:
    """
    Return the active users belonging to the fixed notification alert group for
    ``event_type`` (``"defect"`` or ``"job_change"``) and ``machine_no``.

    NOTE: Reads from ``hpr.alert_recipients`` (active rows joined to active ``AuthUser`` rows,
    matching ``machine_no`` or ``machine_no IS NULL`` for all machines). Since ``hpr.alert_recipients``
    has no notification-type column, the same configured group applies to both ``defect`` and
    ``job_change`` events. Keeps ``settings.DEFECT_ALERT_GROUP`` strictly as a temporary
    fallback when ``hpr.alert_recipients`` has zero active rows.
    """
    owns_session = db is None
    session = db if db is not None else SessionLocal()
    try:
        resolved: List[AuthUser] = []
        seen_ids: set[str] = set()

        # 1. Check whether the real alert_recipients table has ANY active rows first.
        has_active_table_rows = (
            session.query(AlertRecipient.id)
            .filter(AlertRecipient.active == True)  # noqa: E712
            .first()
            is not None
        )

        if has_active_table_rows:
            machine_filter = (
                or_(AlertRecipient.machine_no == machine_no, AlertRecipient.machine_no.is_(None))
                if machine_no is not None
                else AlertRecipient.machine_no.is_(None)
            )
            joined_rows = (
                session.query(AlertRecipient, AuthUser)
                .join(
                    AuthUser,
                    func.lower(func.trim(AlertRecipient.user_id))
                    == func.lower(func.trim(AuthUser.employee_id)),
                )
                .filter(
                    AlertRecipient.active == True,  # noqa: E712
                    AuthUser.is_active == True,  # noqa: E712
                    machine_filter,
                )
                .order_by(AlertRecipient.id.asc())
                .all()
            )
            for _row, user_obj in joined_rows:
                if user_obj.employee_id not in seen_ids:
                    seen_ids.add(user_obj.employee_id)
                    resolved.append(user_obj)

            logger.info(
                "[Push] get_alert_group event=%s machine=%s source=alert_recipients members=%s",
                event_type,
                machine_no,
                [u.employee_id for u in resolved],
            )
            return resolved

        # 2. Temporary fallback to .env DEFECT_ALERT_GROUP only when alert_recipients has no active rows.
        raw_group = (settings.DEFECT_ALERT_GROUP or "").strip()
        if raw_group:
            active_users = (
                session.query(AuthUser)
                .filter(AuthUser.is_active == True)  # noqa: E712
                .all()
            )
            by_emp_id = {u.employee_id: u for u in active_users}
            by_emp_id_lower = {u.employee_id.strip().lower(): u for u in active_users}
            by_email_lower = {
                u.email.strip().lower(): u for u in active_users if u.email and u.email.strip()
            }

            tokens = [t.strip() for t in raw_group.split(",") if t.strip()]
            for token in tokens:
                match = (
                    by_emp_id.get(token)
                    or by_emp_id_lower.get(token.lower())
                    or by_email_lower.get(token.lower())
                )
                if not match:
                    logger.warning(
                        "[Push] DEFECT_ALERT_GROUP entry %r did not match any active user; skipping.",
                        token,
                    )
                    continue
                if match.employee_id not in seen_ids:
                    seen_ids.add(match.employee_id)
                    resolved.append(match)

            logger.info(
                "[Push] get_alert_group event=%s machine=%s source=DEFECT_ALERT_GROUP members=%s",
                event_type,
                machine_no,
                [u.employee_id for u in resolved],
            )
            return resolved

        logger.info(
            "[Push] get_alert_group event=%s machine=%s source=empty (no active alert_recipients rows and DEFECT_ALERT_GROUP unset)",
            event_type,
            machine_no,
        )
        return []
    finally:
        if owns_session:
            session.close()


def get_defect_alert_group(machine_no: int, db: Optional[Session] = None) -> List[AuthUser]:
    """Backwards-compatible wrapper around :func:`get_alert_group` for defect notifications."""
    return get_alert_group(event_type="defect", machine_no=machine_no, db=db)


def resolve_alert_recipients(
    db: Session,
    machine_no: int,
    event_type: str = "defect",
) -> Tuple[Dict[str, List[int]], List[DefectAlertRecipientResult], str]:
    """
    Resolve subscription IDs per user and unreachable recipients using get_alert_group().
    Returns (reachable_subs_by_user, unreachable_list, status_reason).
    status_reason is one of: 'ok', 'empty_group', 'no_subscriptions'.
    """
    group_users = get_alert_group(event_type=event_type, machine_no=machine_no, db=db)
    if not group_users:
        logger.warning(
            "[Push] Alert group is empty for event=%s Machine %s (neither active alert_recipients nor DEFECT_ALERT_GROUP has valid users). Sending nothing.",
            event_type,
            machine_no,
        )
        return {}, [], "empty_group"

    group_ids = [u.employee_id for u in group_users]
    subs = (
        db.query(PushSubscription)
        .filter(PushSubscription.user_id.in_(group_ids))
        .all()
    )

    sub_ids_by_user: Dict[str, List[int]] = defaultdict(list)
    for sub in subs:
        sub_ids_by_user[sub.user_id].append(sub.id)

    reachable: Dict[str, List[int]] = {}
    unreachable: List[DefectAlertRecipientResult] = []

    for u in group_users:
        user_sids = sub_ids_by_user.get(u.employee_id, [])
        if user_sids:
            reachable[u.employee_id] = user_sids
        else:
            unreachable.append(
                DefectAlertRecipientResult(
                    user_id=u.employee_id,
                    employee_name=u.employee_name,
                    status="skipped_no_subscription",
                    error="no active push subscription",
                    subscription_count=0,
                )
            )

    logger.info(
        "[Push] Machine %s group_members=%s subscriptions_by_user=%s unreachable=%s",
        machine_no,
        group_ids,
        {k: len(v) for k, v in reachable.items()},
        [r.user_id for r in unreachable],
    )

    if not reachable:
        logger.warning(
            "[Push] No members in alert group %s for Machine %s have an active push subscription. Sending nothing.",
            group_ids,
            machine_no,
        )
        return {}, unreachable, "no_subscriptions"

    return reachable, unreachable, "ok"


def queue_hourly_defect_notifications(
    db: Session,
    *,
    machine_no: int,
    inspection_date: date,
    shift: str,
    hour_slot: str,
    new_defects: List[Dict[str, Any]],
    removed_defect_keys: List[Tuple[int, str, str]],
    reporter: AuthUser,
    background_tasks: Any,
) -> Tuple[int, List[str], List[DefectAlertRecipientResult], str]:
    """
    Record newly alerted defects, prune removed defect keys, persist a DefectAlert +
    DefectAlertDelivery rows, and schedule one grouped background push task.

    Returns (alerted_defects_count, notified_user_ids, unreachable_recipients, group_status).
    """
    if removed_defect_keys:
        existing_notified = (
            db.query(DefectAlertNotified)
            .filter(
                DefectAlertNotified.inspection_date == inspection_date,
                DefectAlertNotified.machine_no == machine_no,
                DefectAlertNotified.shift == shift,
                DefectAlertNotified.hour_slot == hour_slot,
            )
            .all()
        )
        removed_set = set(removed_defect_keys)
        for row in existing_notified:
            if (row.section_no, row.cavity, row.defect_type) in removed_set:
                db.delete(row)

    if not new_defects:
        db.commit()
        return 0, [], [], "no_new_defects"

    reachable_subs, unreachable_list, group_status = resolve_alert_recipients(db, machine_no)

    if not reachable_subs:
        db.commit()
        return 0, [], unreachable_list, group_status

    first = new_defects[0]
    moulds = ", ".join(dict.fromkeys((d.get("mould") or "").strip() for d in new_defects if (d.get("mould") or "").strip()))
    remarks = " | ".join(dict.fromkeys((d.get("remark") or "").strip() for d in new_defects if (d.get("remark") or "").strip()))

    if len(new_defects) == 1:
        defect_summary = str(first["defect_type"]).strip()
        cavity_summary = normalize_cavity_label(str(first["cavity"]))
    else:
        defect_summary = "; ".join(
            dict.fromkeys(
                f"S{d['section']}-{normalize_cavity_label(str(d['cavity']))}: {d['defect_type']}"
                for d in new_defects
            )
        )[:490]
        cavity_summary = "Multiple"

    alert = DefectAlert(
        machine_no=machine_no,
        section_no=int(first["section"]),
        cavity=cavity_summary[:20],
        defect_type=defect_summary,
        mould=moulds[:100] or None,
        remark=remarks or None,
        note=None,
        defects_json=json.dumps(new_defects),
        inspection_date=inspection_date,
        shift=shift,
        hour_slot=hour_slot,
        sent_by=reporter.employee_id,
    )
    db.add(alert)
    db.flush()

    vapid_ready = vapid_is_configured()
    queued_subs_by_user: Dict[str, List[int]] = {}
    notified_users: List[str] = []

    for uid, sids in reachable_subs.items():
        if not sids:
            continue
        if vapid_ready:
            status_str = "queued"
            err_str = None
            queued_subs_by_user[uid] = sids
            notified_users.append(uid)
        else:
            status_str = "failed"
            err_str = "VAPID keys are not configured on the server"

        db.add(
            DefectAlertDelivery(
                alert_id=alert.id,
                user_id=uid,
                status=status_str,
                error=err_str,
            )
        )

    for item in unreachable_list:
        db.add(
            DefectAlertDelivery(
                alert_id=alert.id,
                user_id=item.user_id,
                status=item.status,
                error=item.error,
            )
        )

    for d in new_defects:
        db.add(
            DefectAlertNotified(
                inspection_date=inspection_date,
                machine_no=machine_no,
                shift=shift,
                hour_slot=hour_slot,
                section_no=int(d["section"]),
                cavity=str(d["cavity"]).strip(),
                defect_type=str(d["defect_type"]).strip(),
                alert_id=alert.id,
            )
        )

    db.commit()

    if queued_subs_by_user:
        payload = build_defect_notification_payload(
            machine_no=machine_no,
            date_iso=inspection_date.isoformat(),
            hour_slot=hour_slot,
            defects=new_defects,
            reporter_name=reporter.employee_name,
            alert_id=alert.id,
        )
        logger.info(
            "[Push] Scheduling background alert_id=%s defects=%s recipients=%s deep_link=%s",
            alert.id,
            len(new_defects),
            notified_users,
            payload["data"]["url"],
        )
        background_tasks.add_task(
            dispatch_defect_alert_background,
            alert.id,
            queued_subs_by_user,
            payload,
        )

    if not vapid_ready:
        raise RuntimeError("VAPID keys are not configured on the server")

    return len(new_defects), notified_users, unreachable_list, "ok"


JOB_CHANGE_DEDUP_WINDOW_SECONDS = 30.0
_recent_job_change_lock = threading.Lock()
_recent_job_change_cache: Dict[int, Tuple[Tuple[Any, ...], float]] = {}


def clear_recent_job_change_cache() -> None:
    """Reset the in-memory Job Change double-click guard (used by tests)."""
    with _recent_job_change_lock:
        _recent_job_change_cache.clear()


def is_duplicate_job_change(machine_no: int, fingerprint: Tuple[Any, ...]) -> bool:
    """Return True if an identical job-change payload for ``machine_no`` arrived within 30s."""
    now = time.monotonic()
    with _recent_job_change_lock:
        prev = _recent_job_change_cache.get(machine_no)
        if prev is not None:
            prev_fp, prev_ts = prev
            if prev_fp == fingerprint and (now - prev_ts) < JOB_CHANGE_DEDUP_WINDOW_SECONDS:
                return True
        _recent_job_change_cache[machine_no] = (fingerprint, now)
        return False


def dispatch_job_change_background(
    machine_no: int,
    subscription_ids_by_user: Dict[str, List[int]],
    payload: Dict[str, Any],
) -> None:
    """
    BackgroundTasks worker for Job Changeover notifications:
    dispatches Web Push using its own DB session, reuses dispatch_to_subscriptions
    for logging & 404/410 pruning, and commits updated subscription metadata.
    """
    logger.info(
        "[Push] Background job-change dispatch started machine=%s users=%s title=%r body=%r",
        machine_no,
        list(subscription_ids_by_user.keys()),
        payload.get("title"),
        payload.get("body"),
    )
    if not subscription_ids_by_user:
        return

    db = SessionLocal()
    try:
        all_sub_ids = [sid for ids in subscription_ids_by_user.values() for sid in ids]
        subs = (
            db.query(PushSubscription)
            .filter(PushSubscription.id.in_(all_sub_ids))
            .all()
        ) if all_sub_ids else []
        sub_by_id = {s.id: s for s in subs}

        for user_id, sub_ids in subscription_ids_by_user.items():
            user_subs = [sub_by_id[sid] for sid in sub_ids if sid in sub_by_id]
            if not user_subs:
                logger.info(
                    "[Push] job-change machine=%s user_id=%s had 0 active sub rows at send time",
                    machine_no,
                    user_id,
                )
                continue
            sent, failed, removed_stale, _errors = dispatch_to_subscriptions(db, user_subs, payload)
            logger.info(
                "[Push] job-change machine=%s user_id=%s summary sent=%s failed=%s stale_removed=%s",
                machine_no,
                user_id,
                sent,
                failed,
                removed_stale,
            )

        db.commit()
    except Exception:
        db.rollback()
        logger.exception("[Push] Unhandled error in dispatch_job_change_background machine=%s", machine_no)
    finally:
        db.close()


def queue_job_change_notifications(
    db: Session,
    *,
    machine_no: int,
    inspection_date: date,
    hour_slot: Optional[str],
    new_job: str,
    mould_set_no: str,
    start_time: str,
    reporter: AuthUser,
    background_tasks: Any,
) -> Tuple[List[str], List[DefectAlertRecipientResult], str]:
    """
    Resolve alert recipients for a Job Changeover and schedule one Web Push task.
    Returns (notified_user_ids, unreachable_recipients, group_status).
    """
    reachable_subs, unreachable_list, group_status = resolve_alert_recipients(
        db,
        machine_no,
        event_type="job_change",
    )
    if not reachable_subs:
        return [], unreachable_list, group_status

    if not vapid_is_configured():
        raise RuntimeError("VAPID keys are not configured on the server")

    notified_users = [uid for uid, sids in reachable_subs.items() if sids]
    payload = build_job_change_notification_payload(
        machine_no=machine_no,
        date_iso=inspection_date.isoformat(),
        new_job=new_job,
        mould_set_no=mould_set_no,
        start_time=start_time,
        reporter_name=reporter.employee_name,
        hour_slot=hour_slot,
    )
    logger.info(
        "[Push] Scheduling background job-change machine=%s recipients=%s deep_link=%s",
        machine_no,
        notified_users,
        payload["data"]["url"],
    )
    background_tasks.add_task(
        dispatch_job_change_background,
        machine_no,
        reachable_subs,
        payload,
    )
    return notified_users, unreachable_list, "ok"
