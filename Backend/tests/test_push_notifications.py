"""Automated unit tests for paused push notifications, Base isolation, and hourly API contracts."""

from datetime import date, datetime, timedelta
import json
import os
import tempfile
from types import SimpleNamespace

import pytest
from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import event

# Guard SQLite execution if run standalone without pytest conftest
if not os.environ.get("DATABASE_URL", "").startswith("sqlite"):
    os.environ["DATABASE_URL"] = f"sqlite:///{os.path.join(tempfile.gettempdir(), 'test_push_notifications.db')}"

import app.api.permissions as perms_module
from app.api.notifications import (
    get_vapid_public_key,
    list_notification_recipients,
    send_test_notification,
    subscribe_push,
    unsubscribe_push,
)
from app.api.permissions import MODULE_QUALITY_CONTROL
from app.api.production.inspection_alerts import (
    create_and_send_defect_alert,
    get_hourly_hot_end_entries,
    get_hourly_hot_end_range,
    notify_job_change,
    save_hourly_hot_end_inspection,
)
from app.core.config import settings
from app.db.base import Base
from app.db.session import SessionLocal, engine
from app.models.auth import AuthBase, AuthUser
from app.models.employee import EmployeeMaster
from app.models.machine import MachineMaster
from app.models.product import BottleMaster
from app.models.push_notification import (
    AlertRecipient,
    DefectAlert,
    DefectAlertDelivery,
    DefectAlertNotified,
    HotendBase,
    HotendHourlyCavity,
    HotendHourlyDefect,
    HotendHourlyReport,
    HotendMachineCavityConfig,
    HotendShiftReport,
    PausedPushBase,
    PushSubscription,
)
from app.models.quality import DefectMaster
from app.models.user import User as ProductionUser
from app.schemas.push_notification import (
    DefectAlertCreateRequest,
    DefectAlertItemInput,
    HourlyHotEndRowPayload,
    HourlyHotEndSaveRequest,
    JobChangeNotifyRequest,
    PushSubscribeRequest,
    PushSubscriptionKeys,
    PushUnsubscribeRequest,
)
from app.services import push_notifications as push_svc
from app.services.hotend_slots import IST_TZ, format_ui_slot, parse_ui_slot, shift_for_slot_order


@pytest.fixture(scope="module", autouse=True)
def setup_push_tables():
    assert str(engine.url).startswith("sqlite"), f"Refusing non-SQLite test engine: {engine.url}"
    Base.metadata.create_all(bind=engine)
    AuthBase.metadata.create_all(bind=engine)
    # Test-only creation on the SQLite guard DB for paused notification & hotend tests
    PausedPushBase.metadata.create_all(bind=engine)
    HotendBase.metadata.create_all(bind=engine)
    yield


@pytest.fixture(autouse=True)
def clean_push_data(monkeypatch):
    push_svc.clear_recent_job_change_cache()
    monkeypatch.setattr(settings, "VAPID_PUBLIC_KEY", "test-vapid-pub-key")
    monkeypatch.setattr(settings, "VAPID_PRIVATE_KEY", "test-vapid-priv-key")
    monkeypatch.setattr(settings, "VAPID_SUBJECT", "mailto:qa@vitrumglass.local")
    monkeypatch.setattr(settings, "DEFECT_ALERT_GROUP", "")
    monkeypatch.setattr(settings, "ENABLE_NOTIFICATION_TEST", False)
    monkeypatch.setattr(settings, "ENABLE_PUSH_NOTIFICATIONS", False)
    monkeypatch.setattr(settings, "REQUIRE_ALL_STAFF", False)
    monkeypatch.setattr(settings, "UNASSIGNED_EMPLOYEE_ID", "")

    db = SessionLocal()
    try:
        db.query(HotendHourlyDefect).delete()
        db.query(HotendHourlyCavity).delete()
        db.query(HotendHourlyReport).delete()
        db.query(HotendShiftReport).delete()
        db.query(HotendMachineCavityConfig).delete()

        db.query(DefectAlertNotified).delete()
        db.query(AlertRecipient).delete()
        db.query(DefectAlertDelivery).delete()
        db.query(DefectAlert).delete()
        db.query(PushSubscription).delete()
        db.query(ProductionUser).filter(
            ProductionUser.employee_id.in_(["INSP01", "SUP01", "VIEW01"])
        ).delete(synchronize_session=False)
        db.query(EmployeeMaster).filter(
            EmployeeMaster.employee_id.in_(["EMP_INC", "EMP_QA", "EMP_CHK", "EMP_OPR", "EMP_UNASSIGNED", "EMP_INACT"])
        ).delete(synchronize_session=False)
        db.query(DefectMaster).filter(
            DefectMaster.defect_id.in_([9001, 9002, 9003, 9004])
        ).delete(synchronize_session=False)

        db.add_all([
            ProductionUser(employee_id="INSP01", employee_name="Inspector One", department="Quality", email="insp@vitrum.com", phone_number="1", password="pw", role="Editor"),
            ProductionUser(employee_id="SUP01", employee_name="Supervisor Raj", department="Production", email="sup@vitrum.com", phone_number="2", password="pw", role="Editor"),
            ProductionUser(employee_id="VIEW01", employee_name="Viewer Only", department="Quality", email="view@vitrum.com", phone_number="3", password="pw", role="Viewer"),
            EmployeeMaster(employee_id="EMP_INC", employee_name="Ramesh Shift", is_active=True),
            EmployeeMaster(employee_id="EMP_QA", employee_name="Suresh QA", is_active=True),
            EmployeeMaster(employee_id="EMP_CHK", employee_name="Mahesh Checker", is_active=True),
            EmployeeMaster(employee_id="EMP_OPR", employee_name="Ganesh Operator", is_active=True),
            EmployeeMaster(employee_id="EMP_UNASSIGNED", employee_name="Unassigned Placeholder", is_active=True),
            EmployeeMaster(employee_id="EMP_INACT", employee_name="Inactive Staff", is_active=False),
            DefectMaster(defect_id=9001, defect_type="HOTEND", defect_sr=9001, defect_name="Cracked", is_active=True),
            DefectMaster(defect_id=9002, defect_type="HOTEND", defect_sr=9002, defect_name="Glass Protrusioninside the mouth", is_active=True),
            DefectMaster(defect_id=9003, defect_type="HOTEND", defect_sr=9003, defect_name="Bottom Crack", is_active=True),
            DefectMaster(defect_id=9004, defect_type="HOTEND", defect_sr=9004, defect_name="Bore guage tight", is_active=True),
        ])

        for m_no, gob, max_sec, cavs in (
            (1, 3, 8, ("F", "M", "R")),
            (2, 2, 10, ("F", "R")),
            (3, 2, 10, ("F", "R")),
            (4, 3, 8, ("F", "M", "R")),
        ):
            if db.query(MachineMaster).filter_by(machine_no=m_no).first() is None:
                db.add(MachineMaster(machine_no=m_no, gob_type=gob, max_section=max_sec))
            for cav in cavs:
                db.add(HotendMachineCavityConfig(machine_no=m_no, cavity_position=cav, is_active=True))

        if db.query(BottleMaster).filter_by(bottle_id=9501).first() is None:
            db.add(BottleMaster(bottle_id=9501, bottle_name="100ml Amber Vial", group_id=9501))

        db.commit()
    finally:
        db.close()


def test_app_create_all_never_registers_paused_or_hotend_tables():
    from app.main import app

    assert app is not None

    base_table_names = {t.split(".")[-1] for t in Base.metadata.tables.keys()}
    forbidden = {
        "push_subscriptions",
        "alert_recipients",
        "defect_alerts",
        "defect_alert_notified",
        "defect_alert_deliveries",
        "hourly_hot_end_inspections",
        "shift_reports",
        "hourly_reports",
        "hourly_cavities",
        "hourly_defects",
        "job_changeovers",
        "machine_cavity_config",
    }
    assert base_table_names.isdisjoint(forbidden)


def test_notifications_paused_by_default_keeps_contract_shapes():
    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        assert inspector is not None

        assert get_vapid_public_key(_user=inspector).configured is False
        sub = subscribe_push(
            PushSubscribeRequest(
                endpoint="https://push.example.com/paused",
                keys=PushSubscriptionKeys(p256dh="k", auth="a"),
            ),
            user=inspector,
            db=db,
        )
        assert sub.ok is False
        assert sub.subscription_id == 0
        assert db.query(PushSubscription).count() == 0

        assert list_notification_recipients(_user=inspector, db=db) == []
        jc = notify_job_change(
            JobChangeNotifyRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=1,
                end_job_time="1:30 PM",
                new_job="100ml Bottle",
                mould_set_no="MS-1",
                start_time="1:50 PM",
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert jc.ok is True
        assert jc.notification_warning == "notifications paused"
        assert jc.message == "Notifications are paused"

        save_resp = save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="3-4 PM",
                production_shift_incharge="Ramesh Shift",
                qa_executive="Suresh QA",
                hot_end_checker="Mahesh Checker",
                machine_operator="Ganesh Operator",
                rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["Cracked"])],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert save_resp.ok is True
        assert save_resp.saved_rows == 1
        assert save_resp.notification_warning == "notifications paused"
        assert save_resp.notified_users_count == 0
        assert save_resp.staff_saved is True

        single = get_hourly_hot_end_entries(inspection_date=date(2026, 12, 18), machine_no=1, _user=inspector, db=db)
        assert len(single.entries) == 1
        assert single.entries[0].hour_slot == "3-4 PM"
        rng = get_hourly_hot_end_range(from_date=date(2026, 12, 17), to_date=date(2026, 12, 18), _user=inspector, db=db)
        assert len(rng.entries) == 1
        assert rng.entries[0].defects == ["Cracked"]
    finally:
        db.close()


def test_subscribe_upsert_and_unsubscribe(monkeypatch):
    monkeypatch.setattr(settings, "ENABLE_PUSH_NOTIFICATIONS", True)
    db = SessionLocal()
    try:
        user = db.query(AuthUser).filter_by(employee_id="SUP01").first()
        assert user is not None

        key_resp = get_vapid_public_key(_user=user)
        assert key_resp.public_key == "test-vapid-pub-key"
        assert key_resp.configured is True

        sub1 = subscribe_push(
            PushSubscribeRequest(
                endpoint="https://push.example.com/sub/abc",
                keys=PushSubscriptionKeys(p256dh="key1", auth="auth1"),
                user_agent="Chrome Android",
            ),
            user=user,
            db=db,
        )
        assert sub1.ok is True

        sub2 = subscribe_push(
            PushSubscribeRequest(
                endpoint="https://push.example.com/sub/abc",
                keys=PushSubscriptionKeys(p256dh="key2", auth="auth2"),
                user_agent="Safari iOS",
            ),
            user=user,
            db=db,
        )
        assert sub2.subscription_id == sub1.subscription_id

        unsub = unsubscribe_push(
            PushUnsubscribeRequest(endpoint="https://push.example.com/sub/abc"),
            user=user,
            db=db,
        )
        assert unsub.deleted is True
        assert db.query(PushSubscription).count() == 0
    finally:
        db.close()


def test_recipients_and_defect_alert_rbac_viewer_forbidden(monkeypatch):
    db = SessionLocal()
    try:
        viewer = db.query(AuthUser).filter_by(employee_id="VIEW01").first()
        assert viewer is not None
        monkeypatch.setattr(
            perms_module,
            "load_permissions",
            lambda emp_id, session: {MODULE_QUALITY_CONTROL: {"read": True, "edit": False}},
        )
        check_fn = perms_module.require_module_edit(MODULE_QUALITY_CONTROL)
        with pytest.raises(HTTPException) as exc:
            check_fn(user=viewer, db=db)
        assert exc.value.status_code == 403
    finally:
        db.close()


def test_create_defect_alert_queues_and_dispatches_webpush_and_prunes_410(monkeypatch):
    import pywebpush

    monkeypatch.setattr(settings, "ENABLE_PUSH_NOTIFICATIONS", True)
    sent_calls = []

    class FakeWebPushException(Exception):
        def __init__(self, msg, status_code):
            super().__init__(msg)
            self.response = SimpleNamespace(status_code=status_code)

    def fake_webpush(subscription_info, data, vapid_private_key, vapid_claims, ttl=300):
        endpoint = subscription_info["endpoint"]
        sent_calls.append((endpoint, json.loads(data), vapid_private_key, vapid_claims))
        if endpoint.endswith("expired"):
            raise FakeWebPushException("Gone", 410)

    monkeypatch.setattr(pywebpush, "webpush", fake_webpush)
    monkeypatch.setattr(pywebpush, "WebPushException", FakeWebPushException)

    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        sup = db.query(AuthUser).filter_by(employee_id="SUP01").first()
        assert inspector is not None and sup is not None

        subscribe_push(
            PushSubscribeRequest(endpoint="https://push.example.com/sub/active", keys=PushSubscriptionKeys(p256dh="p1", auth="a1")),
            user=sup,
            db=db,
        )
        subscribe_push(
            PushSubscribeRequest(endpoint="https://push.example.com/sub/expired", keys=PushSubscriptionKeys(p256dh="p2", auth="a2")),
            user=sup,
            db=db,
        )

        bg = BackgroundTasks()
        resp = create_and_send_defect_alert(
            DefectAlertCreateRequest(
                machine_no=3,
                date=date(2026, 12, 16),
                shift=1,
                hour_slot="10 AM",
                defects=[DefectAlertItemInput(section=5, cavity="F", defect_type="Cracked")],
                recipient_user_ids=["SUP01", "VIEW01"],
            ),
            background_tasks=bg,
            user=inspector,
            db=db,
        )
        assert resp.queued_count == 1
        assert resp.skipped_count == 1
        for task in bg.tasks:
            task.func(*task.args, **task.kwargs)

        assert len(sent_calls) == 2
        db.expire_all()
        remaining_subs = db.query(PushSubscription).filter_by(user_id="SUP01").all()
        assert [s.endpoint for s in remaining_subs] == ["https://push.example.com/sub/active"]
    finally:
        db.close()


def test_temp_test_notification_flag_and_self_only(monkeypatch):
    import pywebpush

    monkeypatch.setattr(settings, "ENABLE_PUSH_NOTIFICATIONS", True)
    sent = []
    monkeypatch.setattr(
        pywebpush,
        "webpush",
        lambda subscription_info, data, vapid_private_key, vapid_claims, ttl=300: sent.append(
            (subscription_info["endpoint"], json.loads(data))
        ),
    )

    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        assert inspector is not None

        with pytest.raises(HTTPException) as exc:
            send_test_notification(user=inspector, db=db)
        assert exc.value.status_code == 404

        subscribe_push(
            PushSubscribeRequest(endpoint="https://push.example.com/sub/insp", keys=PushSubscriptionKeys(p256dh="k", auth="a")),
            user=inspector,
            db=db,
        )
        monkeypatch.setattr(settings, "ENABLE_NOTIFICATION_TEST", True)
        res = send_test_notification(user=inspector, db=db)
        assert res.ok is True
        assert res.sent_count == 1
    finally:
        db.close()


def test_cors_origins_env_parsing(monkeypatch):
    monkeypatch.setattr(settings, "CORS_ORIGINS", "*")
    assert settings.cors_origins_list == ["*"]
    monkeypatch.setattr(
        settings,
        "CORS_ORIGINS",
        "http://localhost:3000, https://demo-123.trycloudflare.com/ , http://127.0.0.1:3000",
    )
    assert settings.cors_origins_list == [
        "http://localhost:3000",
        "https://demo-123.trycloudflare.com",
        "http://127.0.0.1:3000",
    ]


def test_alert_group_priority_active_machine_match_and_env_fallback(monkeypatch):
    monkeypatch.setattr(settings, "ENABLE_PUSH_NOTIFICATIONS", True)
    db = SessionLocal()
    try:
        view_auth = db.query(AuthUser).filter_by(employee_id="VIEW01").first()
        assert view_auth is not None
        view_auth.is_active = False
        db.commit()

        assert push_svc.get_alert_group("defect", 1, db=db) == []
        monkeypatch.setattr(settings, "DEFECT_ALERT_GROUP", "INSP01")
        assert [u.employee_id for u in push_svc.get_alert_group("defect", 1, db=db)] == ["INSP01"]

        db.add(AlertRecipient(user_id="SUP01", machine_no=1, active=True))
        db.add(AlertRecipient(user_id="VIEW01", machine_no=None, active=True))
        db.commit()
        assert [u.employee_id for u in push_svc.get_alert_group("defect", 1, db=db)] == ["SUP01"]
        assert push_svc.get_alert_group("defect", 2, db=db) == []
    finally:
        db.close()


def test_job_change_notify_when_enabled(monkeypatch):
    import pywebpush

    monkeypatch.setattr(settings, "ENABLE_PUSH_NOTIFICATIONS", True)
    pushed = []
    monkeypatch.setattr(
        pywebpush,
        "webpush",
        lambda subscription_info, data, vapid_private_key, vapid_claims, ttl=300: pushed.append(
            (subscription_info["endpoint"], json.loads(data))
        ),
    )

    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        sup = db.query(AuthUser).filter_by(employee_id="SUP01").first()
        assert inspector is not None and sup is not None

        subscribe_push(
            PushSubscribeRequest(endpoint="https://push.example.com/sup-jc", keys=PushSubscriptionKeys(p256dh="k1", auth="a1")),
            user=sup,
            db=db,
        )
        db.add(AlertRecipient(user_id="SUP01", machine_no=None, active=True))
        db.commit()

        bg = BackgroundTasks()
        res = notify_job_change(
            JobChangeNotifyRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=1,
                hour_slot="1:50-2 PM",
                end_job_time="1:30 PM",
                new_job="100ml Honey Jar",
                mould_set_no="MS-09",
                start_time="1:50 PM",
            ),
            background_tasks=bg,
            user=inspector,
            db=db,
        )
        assert res.ok is True
        assert res.notified_users_count == 1
        bg.tasks[0].func(*bg.tasks[0].args, **bg.tasks[0].kwargs)
        assert len(pushed) == 1
        assert pushed[0][1]["title"] == "JOB CHANGE - Machine 1"
    finally:
        db.close()


def test_notifications_and_inspection_endpoints_require_authentication():
    from app.api.notifications import router as notif_router
    from app.api.production.inspection_alerts import router as insp_router
    from app.main import app

    for r in notif_router.routes:
        if hasattr(r, "dependant"):
            assert len(r.dependant.dependencies) >= 1
    for r in insp_router.routes:
        if hasattr(r, "dependant"):
            assert len(r.dependant.dependencies) >= 1

    openapi_paths = app.openapi()["paths"]
    for p in (
        "/api/inspection/hourly-hot-end",
        "/api/inspection/hourly-hot-end/range",
        "/api/inspection/hourly-hot-end/save",
        "/api/inspection/job-change/notify",
    ):
        assert p in openapi_paths


def test_hotend_slots_mapping_and_shift3_midnight():
    prod_date = date(2026, 12, 18)

    # Shift 2: "3-4 PM" -> slot_order 8, same calendar date 15:00 +05:30
    s2 = parse_ui_slot("3-4 PM", prod_date)
    assert s2.slot_order == 8
    assert s2.changeover_seq == 0
    assert s2.slot_start_time == datetime(2026, 12, 18, 15, 0, tzinfo=IST_TZ)
    assert shift_for_slot_order(s2.slot_order) == 2
    assert format_ui_slot(s2.slot_order, s2.slot_start_time, s2.changeover_seq) == "3-4 PM"

    # Shift 3 before midnight: "11-12 AM" (11 PM - 12 AM) -> slot_order 16, same calendar date 23:00
    s3_first = parse_ui_slot("11-12 AM", prod_date)
    assert s3_first.slot_order == 16
    assert s3_first.slot_start_time == datetime(2026, 12, 18, 23, 0, tzinfo=IST_TZ)
    assert shift_for_slot_order(s3_first.slot_order) == 3
    assert format_ui_slot(s3_first.slot_order, s3_first.slot_start_time, 0) == "11-12 AM"

    # Shift 3 post-midnight: "12-1 AM" and "3-4 AM" -> calendar date is prod_date + 1, still under prod_date shift
    s3_mid = parse_ui_slot("12-1 AM", prod_date)
    assert s3_mid.slot_order == 17
    assert s3_mid.slot_start_time == datetime(2026, 12, 19, 0, 0, tzinfo=IST_TZ)

    s3_3am = parse_ui_slot("3-4 AM", prod_date)
    assert s3_3am.slot_order == 20
    assert s3_3am.changeover_seq == 0
    assert s3_3am.slot_start_time == datetime(2026, 12, 19, 3, 0, tzinfo=IST_TZ)
    assert shift_for_slot_order(s3_3am.slot_order) == 3
    assert format_ui_slot(s3_3am.slot_order, s3_3am.slot_start_time, 0) == "3-4 AM"

    # Split changeover slots + boundary half-hour before midnight
    split_before = parse_ui_slot("1-1:30 PM", prod_date)
    assert split_before.slot_order == 6 and split_before.changeover_seq == 0
    assert split_before.slot_start_time == datetime(2026, 12, 18, 13, 0, tzinfo=IST_TZ)

    split_after = parse_ui_slot("1:50-2 PM", prod_date)
    assert split_after.slot_order == 6 and split_after.changeover_seq == 1
    assert split_after.slot_start_time == datetime(2026, 12, 18, 13, 50, tzinfo=IST_TZ)
    assert format_ui_slot(split_after.slot_order, split_after.slot_start_time, 1) == "1:50-2 PM"

    split_night = parse_ui_slot("11:30-12 AM", prod_date)
    assert split_night.slot_order == 16 and split_night.changeover_seq == 1
    assert split_night.slot_start_time == datetime(2026, 12, 18, 23, 30, tzinfo=IST_TZ)


def test_hotend_save_and_load_shift2_and_shift3_midnight():
    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        assert inspector is not None

        # 1) Machine 1, Shift 2, "3-4 PM": 1 full row + 2 defect-only rows (F/M/R)
        resp_s2 = save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="3-4 PM",
                product="100ml Amber Vial",
                production_shift_incharge="Ramesh Shift",
                qa_executive="Suresh QA",
                hot_end_checker="Mahesh Checker",
                machine_operator="Ganesh Operator",
                rows=[
                    HourlyHotEndRowPayload(
                        section=1,
                        cavity="F",
                        mould="123",
                        weight="432.50",
                        defects=["Glass Protrusioninside the mouth"],
                        remark="Check neck",
                    ),
                    HourlyHotEndRowPayload(section=1, cavity="M", defects=["Bottom Crack"]),
                    HourlyHotEndRowPayload(section=1, cavity="R", defects=["Bore guage tight"]),
                ],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert resp_s2.ok is True
        assert resp_s2.saved_rows == 3
        assert resp_s2.staff_saved is True

        # 2) Machine 1, Shift 3, "3-4 AM": post-midnight belongs to 2026-12-18 shift report
        resp_s3 = save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=3,
                hour_slot="3-4 AM",
                product="100ml Amber Vial",
                production_shift_incharge_id="EMP_INC",
                qa_executive_id="EMP_QA",
                hot_end_checker_id="EMP_CHK",
                machine_operator_id="EMP_OPR",
                rows=[
                    HourlyHotEndRowPayload(section=2, cavity="Front", weight="100", defects=["Cracked"]),
                ],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert resp_s3.saved_rows == 1

        # Verify normalized DB tables directly
        shifts = db.query(HotendShiftReport).order_by(HotendShiftReport.shift_no.asc()).all()
        assert len(shifts) == 2
        assert [s.shift_no for s in shifts] == [2, 3]
        assert all(s.production_date == date(2026, 12, 18) for s in shifts)

        hourlies = db.query(HotendHourlyReport).order_by(HotendHourlyReport.slot_order.asc()).all()
        assert len(hourlies) == 2
        assert hourlies[0].slot_order == 8
        assert hourlies[0].bottle_id == 9501
        assert hourlies[1].slot_order == 20
        assert hourlies[1].slot_start_time.date() == date(2026, 12, 19)
        assert hourlies[1].slot_start_time.hour == 3

        assert db.query(HotendHourlyCavity).count() == 4
        assert db.query(HotendHourlyDefect).count() == 4

        # Verify single-date load & range load
        single = get_hourly_hot_end_entries(inspection_date=date(2026, 12, 18), machine_no=1, _user=inspector, db=db)
        assert len(single.entries) == 4
        assert [(e.shift, e.hour_slot, e.section, e.cavity, e.weight, e.defects) for e in single.entries] == [
            ("2", "3-4 PM", 1, "F", "432.5", ["Glass Protrusioninside the mouth"]),
            ("2", "3-4 PM", 1, "M", "", ["Bottom Crack"]),
            ("2", "3-4 PM", 1, "R", "", ["Bore guage tight"]),
            ("3", "3-4 AM", 2, "F", "100", ["Cracked"]),
        ]
        assert len(single.shift_staff) == 2

        rng = get_hourly_hot_end_range(from_date=date(2026, 12, 18), to_date=date(2026, 12, 18), _user=inspector, db=db)
        assert len(rng.entries) == 4
        assert len(rng.shift_staff) == 2
    finally:
        db.close()


def test_hotend_resave_clears_only_target_slot():
    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        staff = dict(
            production_shift_incharge="Ramesh Shift",
            qa_executive="Suresh QA",
            hot_end_checker="Mahesh Checker",
            machine_operator="Ganesh Operator",
        )
        save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="3-4 PM",
                **staff,
                rows=[
                    HourlyHotEndRowPayload(section=1, cavity="F", mould="M1", defects=["Cracked", "Bottom Crack"]),
                    HourlyHotEndRowPayload(section=1, cavity="M", defects=["Bore guage tight"]),
                ],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="4-5 PM",
                **staff,
                rows=[
                    HourlyHotEndRowPayload(section=3, cavity="R", defects=["Cracked"]),
                ],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )

        # Re-save "3-4 PM" clearing cavity M and removing "Bottom Crack" from cavity F
        resave = save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="3-4 PM",
                **staff,
                rows=[
                    HourlyHotEndRowPayload(section=1, cavity="F", mould="M1", defects=["Cracked"]),
                    HourlyHotEndRowPayload(section=1, cavity="M", defects=[]),
                ],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert resave.saved_rows == 1

        loaded = get_hourly_hot_end_entries(inspection_date=date(2026, 12, 18), machine_no=1, _user=inspector, db=db)
        assert [(e.hour_slot, e.section, e.cavity, e.defects) for e in loaded.entries] == [
            ("3-4 PM", 1, "F", ["Cracked"]),
            ("4-5 PM", 3, "R", ["Cracked"]),
        ]
    finally:
        db.close()


def test_hotend_staff_policies_and_update_in_place(monkeypatch):
    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()

        # 1) Missing staff with REQUIRE_ALL_STAFF=False and empty UNASSIGNED_EMPLOYEE_ID -> 400 exact message
        with pytest.raises(HTTPException) as exc:
            save_hourly_hot_end_inspection(
                HourlyHotEndSaveRequest(
                    machine_no=1,
                    date=date(2026, 12, 18),
                    shift=2,
                    hour_slot="3-4 PM",
                    production_shift_incharge="Ramesh Shift",
                    rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["Cracked"])],
                ),
                background_tasks=BackgroundTasks(),
                user=inspector,
                db=db,
            )
        assert exc.value.status_code == 400
        assert exc.value.detail == (
            "Staff names are missing. Select all four staff "
            "(Production Shift Incharge, Q.A. Executive, Hot End Checker, Machine Operator) from the list."
        )
        assert db.query(HotendShiftReport).count() == 0

        # 2) Valid UNASSIGNED_EMPLOYEE_ID exists in hpr.employee_master -> saves placeholder, returns "" on load
        monkeypatch.setattr(settings, "UNASSIGNED_EMPLOYEE_ID", "EMP_UNASSIGNED")
        partial = save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="3-4 PM",
                production_shift_incharge="Ramesh Shift",
                rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["Cracked"])],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert partial.saved_rows == 1
        sr_initial = db.query(HotendShiftReport).one()
        assert sr_initial.production_shift_incharge == "EMP_INC"
        assert sr_initial.qa_executive == "EMP_UNASSIGNED"

        loaded_partial = get_hourly_hot_end_entries(inspection_date=date(2026, 12, 18), machine_no=1, _user=inspector, db=db)
        assert loaded_partial.shift_staff[0].production_shift_incharge == "Ramesh Shift"
        assert loaded_partial.shift_staff[0].qa_executive == ""
        assert loaded_partial.shift_staff[0].hot_end_checker == ""
        assert loaded_partial.shift_staff[0].machine_operator == ""

        # 3) Re-saving with real staff updates the SAME shift_reports row
        save_hourly_hot_end_inspection(
            HourlyHotEndSaveRequest(
                machine_no=1,
                date=date(2026, 12, 18),
                shift=2,
                hour_slot="4-5 PM",
                production_shift_incharge="Ramesh Shift",
                qa_executive="Suresh QA",
                hot_end_checker="Mahesh Checker",
                machine_operator="Ganesh Operator",
                rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["Cracked"])],
            ),
            background_tasks=BackgroundTasks(),
            user=inspector,
            db=db,
        )
        assert db.query(HotendShiftReport).count() == 1
        db.expire_all()
        sr_updated = db.query(HotendShiftReport).one()
        assert sr_updated.shift_report_id == sr_initial.shift_report_id
        assert sr_updated.qa_executive == "EMP_QA"

        # 4) REQUIRE_ALL_STAFF=True rejects missing roles listing them
        monkeypatch.setattr(settings, "REQUIRE_ALL_STAFF", True)
        with pytest.raises(HTTPException) as req_exc:
            save_hourly_hot_end_inspection(
                HourlyHotEndSaveRequest(
                    machine_no=1,
                    date=date(2026, 12, 18),
                    shift=1,
                    hour_slot="7-8 AM",
                    production_shift_incharge="Ramesh Shift",
                    rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["Cracked"])],
                ),
                background_tasks=BackgroundTasks(),
                user=inspector,
                db=db,
            )
        assert req_exc.value.status_code == 400
        assert "Q.A. Executive" in req_exc.value.detail
        assert "Machine Operator" in req_exc.value.detail
    finally:
        db.close()


def test_hotend_validation_errors_and_rollback(monkeypatch):
    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        staff = dict(
            production_shift_incharge="Ramesh Shift",
            qa_executive="Suresh QA",
            hot_end_checker="Mahesh Checker",
            machine_operator="Ganesh Operator",
        )

        # Unknown defect names the bad defect and writes nothing
        with pytest.raises(HTTPException) as exc_def:
            save_hourly_hot_end_inspection(
                HourlyHotEndSaveRequest(
                    machine_no=1,
                    date=date(2026, 12, 18),
                    shift=2,
                    hour_slot="3-4 PM",
                    **staff,
                    rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["NonExistentDefect99"])],
                ),
                background_tasks=BackgroundTasks(),
                user=inspector,
                db=db,
            )
        assert exc_def.value.status_code == 400
        assert "NonExistentDefect99" in exc_def.value.detail
        assert db.query(HotendShiftReport).count() == 0

        # Weight <= 0 rejected
        with pytest.raises(HTTPException) as exc_wt:
            save_hourly_hot_end_inspection(
                HourlyHotEndSaveRequest(
                    machine_no=1,
                    date=date(2026, 12, 18),
                    shift=2,
                    hour_slot="3-4 PM",
                    **staff,
                    rows=[HourlyHotEndRowPayload(section=1, cavity="F", weight="0")],
                ),
                background_tasks=BackgroundTasks(),
                user=inspector,
                db=db,
            )
        assert exc_wt.value.status_code == 400
        assert db.query(HotendShiftReport).count() == 0

        # Middle cavity on Machine 2 rejected (M2 only configures F and R)
        with pytest.raises(HTTPException) as exc_cav:
            save_hourly_hot_end_inspection(
                HourlyHotEndSaveRequest(
                    machine_no=2,
                    date=date(2026, 12, 18),
                    shift=2,
                    hour_slot="3-4 PM",
                    **staff,
                    rows=[HourlyHotEndRowPayload(section=1, cavity="M", defects=["Cracked"])],
                ),
                background_tasks=BackgroundTasks(),
                user=inspector,
                db=db,
            )
        assert exc_cav.value.status_code == 400
        assert db.query(HotendShiftReport).count() == 0

        # Commit failure rolls back cleanly and raises HTTP 500
        monkeypatch.setattr(db, "commit", lambda: (_ for _ in ()).throw(RuntimeError("simulated commit failure")))
        with pytest.raises(HTTPException) as exc_db:
            save_hourly_hot_end_inspection(
                HourlyHotEndSaveRequest(
                    machine_no=1,
                    date=date(2026, 12, 18),
                    shift=2,
                    hour_slot="3-4 PM",
                    **staff,
                    rows=[HourlyHotEndRowPayload(section=1, cavity="F", defects=["Cracked"])],
                ),
                background_tasks=BackgroundTasks(),
                user=inspector,
                db=db,
            )
        assert exc_db.value.status_code == 500
        assert db.query(HotendShiftReport).count() == 0
    finally:
        db.close()


def test_hotend_range_load_is_batched_no_n_plus_1():
    db = SessionLocal()
    try:
        inspector = db.query(AuthUser).filter_by(employee_id="INSP01").first()
        staff = dict(
            production_shift_incharge="Ramesh Shift",
            qa_executive="Suresh QA",
            hot_end_checker="Mahesh Checker",
            machine_operator="Ganesh Operator",
        )
        # Seed multiple dates, machines, slots, and cavities
        for day_offset in (0, 1):
            d = date(2026, 12, 17) + timedelta(days=day_offset)
            for machine_no, cav in ((1, "M"), (2, "R")):
                for slot, sh in (("3-4 PM", 2), ("4-5 PM", 2), ("3-4 AM", 3)):
                    save_hourly_hot_end_inspection(
                        HourlyHotEndSaveRequest(
                            machine_no=machine_no,
                            date=d,
                            shift=sh,
                            hour_slot=slot,
                            **staff,
                            rows=[
                                HourlyHotEndRowPayload(section=1, cavity="F", weight="250", defects=["Cracked"]),
                                HourlyHotEndRowPayload(section=2, cavity=cav, defects=["Bottom Crack", "Bore guage tight"]),
                            ],
                        ),
                        background_tasks=BackgroundTasks(),
                        user=inspector,
                        db=db,
                    )

        executed_selects: list[str] = []

        def _count_selects(conn, cursor, statement, parameters, context, executemany):
            if statement.lstrip().upper().startswith("SELECT"):
                executed_selects.append(statement)

        event.listen(engine, "before_cursor_execute", _count_selects)
        try:
            rng = get_hourly_hot_end_range(
                from_date=date(2026, 12, 17),
                to_date=date(2026, 12, 18),
                _user=inspector,
                db=db,
            )
        finally:
            event.remove(engine, "before_cursor_execute", _count_selects)

        assert len(rng.entries) == 24
        assert len(rng.shift_staff) == 8
        # Batched: shift_reports + employee_master + hourly_reports + hourly_cavities + hourly_defects/defect_master = 5 queries
        assert len(executed_selects) <= 5
    finally:
        db.close()
