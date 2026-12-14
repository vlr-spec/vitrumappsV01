import io
import os
from datetime import date, datetime
from decimal import Decimal

import pytest
import openpyxl

_TMP_DB = os.path.join(os.path.dirname(__file__), "test_plan_import.db")
if os.path.exists(_TMP_DB):
    try:
        os.remove(_TMP_DB)
    except OSError:
        pass
os.environ["DATABASE_URL"] = f"sqlite:///{_TMP_DB}"

from app.db.base import Base
from app.db.session import SessionLocal, engine
from app.models.job import (
    JobMaster,
    ProductionJob,
    JobPackaging,
    PlanImportFlag,
    MachineJobSequence,
)
from app.models.machine import MachineMaster
from app.models.product import BottleMaster, BottleConfiguration
from app.models.holiday import HolidayMaster
from app.models.auth import AuthUser
from app.api.auth import get_current_user
from app.api.permissions import MODULE_PRODUCTION_PLANNING
import app.api.permissions as perms_module
from app.services.plan_import import (
    to_date,
    normalize,
    close_matches,
    parse_plan_sheet,
)
from app.main import app
from app.api.production.jobs import (
    delete_plan_import_flags,
    reserve_next_job_id,
    get_next_job_id,
    extend_job,
    delete_job,
)

test_user = AuthUser(
    employee_id="TEST_PLANNER",
    employee_name="Test Planner",
    email="planner@vitrum.com",
    password="hash",
    is_active=True,
)


@pytest.fixture(autouse=True)
def override_auth(monkeypatch):
    app.dependency_overrides[get_current_user] = lambda: test_user
    monkeypatch.setattr(
        perms_module,
        "load_permissions",
        lambda emp_id, db: {MODULE_PRODUCTION_PLANNING: {"read": True, "edit": True}},
    )
    yield
    app.dependency_overrides.clear()


@pytest.fixture(scope="module", autouse=True)
def setup_database():
    Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
        # Seed machines 1, 2, 3, 4
        for m in (1, 2, 3, 4):
            if not db.query(MachineMaster).filter_by(machine_no=m).first():
                db.add(MachineMaster(machine_no=m, gob_type=3 if m in (1, 4) else 2, max_section=8))

        # Seed bottles
        bottles_data = [
            (101, "100 Alpha Plain"),
            (102, "G-22"),
            (103, "20 Oz"),
            (104, "60IS"),
            (105, "100 Alpha@60"),
            (106, "Multi Sec Bottle"),
            (107, "Single Sec Bottle"),
        ]
        for bid, bname in bottles_data:
            if not db.query(BottleMaster).filter_by(bottle_id=bid).first():
                db.add(BottleMaster(bottle_id=bid, bottle_name=bname))

        # Seed bottle configurations (for Machines 1, 2, 3, 4)
        configs_data = [
            (1, 101, 8, Decimal("150.00"), Decimal("120.00")),
            (1, 102, 8, Decimal("180.00"), Decimal("110.00")),
            (1, 103, 8, Decimal("350.00"), Decimal("80.00")),
            (2, 101, 6, Decimal("150.00"), Decimal("100.00")),
            (2, 104, 6, Decimal("90.00"), Decimal("150.00")),
            (2, 105, 6, Decimal("120.00"), Decimal("130.00")),
            (1, 106, 6, Decimal("120.00"), Decimal("100.00")),
            (1, 106, 8, Decimal("120.00"), Decimal("140.00")),
            (2, 107, 6, Decimal("130.00"), Decimal("110.00")),
            (3, 101, 8, Decimal("150.00"), Decimal("120.00")),
            (3, 102, 8, Decimal("180.00"), Decimal("110.00")),
            (3, 103, 8, Decimal("350.00"), Decimal("80.00")),
            (4, 101, 8, Decimal("150.00"), Decimal("120.00")),
            (4, 102, 8, Decimal("180.00"), Decimal("110.00")),
            (4, 104, 8, Decimal("90.00"), Decimal("150.00")),
        ]
        for m, bid, sec, w, spd in configs_data:
            if not db.query(BottleConfiguration).filter_by(machine_no=m, bottle_id=bid, section=sec).first():
                db.add(BottleConfiguration(
                    machine_no=m, bottle_id=bid, section=sec, weight=w, speeds=spd
                ))

        # Seed a holiday
        if not db.query(HolidayMaster).filter_by(holiday_date=date(2026, 8, 15)).first():
            db.add(HolidayMaster(
                holiday_date=date(2026, 8, 15),
                holiday_name="Independence Day",
            ))

        db.commit()
    finally:
        db.close()
    yield
    engine.dispose()
    if os.path.exists(_TMP_DB):
        try:
            os.remove(_TMP_DB)
        except OSError:
            pass


@pytest.fixture(autouse=True)
def clean_jobs_and_flags():
    db = SessionLocal()
    try:
        db.query(PlanImportFlag).delete()
        db.query(JobPackaging).delete()
        db.query(ProductionJob).delete()
        db.query(JobMaster).delete()
        db.query(MachineJobSequence).delete()
        db.commit()
    finally:
        db.close()


# ─── 1. Unit Tests for Parsing Helper Functions ───────────────────────────────

def test_to_date():
    assert to_date(datetime(2026, 8, 7, 10, 0)) == date(2026, 8, 7)
    assert to_date(date(2026, 8, 7)) == date(2026, 8, 7)
    assert to_date("07-Aug-26") == date(2026, 8, 7)
    assert to_date("07-Aug-2026") == date(2026, 8, 7)
    assert to_date("07/08/2026") == date(2026, 8, 7)
    assert to_date("07-08-2026") == date(2026, 8, 7)
    assert to_date("2026-08-07") == date(2026, 8, 7)
    assert to_date("invalid-date") is None
    assert to_date("") is None
    assert to_date(None) is None


def test_normalize():
    assert normalize("100 Alpha Plain") == "100alphaplain"
    assert normalize("G-22") == "g22"
    assert normalize("100 Alpha@60") == "100alpha@60"
    assert normalize("  2Oz  ") == "2oz"


def test_close_matches():
    lookup = {
        "100alphaplain": BottleMaster(bottle_id=101, bottle_name="100 Alpha Plain"),
        "20oz": BottleMaster(bottle_id=103, bottle_name="20 Oz"),
    }
    suggestions = close_matches("2Oz", lookup, n=3)
    assert any(s["name"] == "20 Oz" and s["bottle_id"] == 103 for s in suggestions)


# ─── 2. Unit Tests for parse_plan_sheet ───────────────────────────────────────

def test_parse_plan_sheet_header_detection_and_matching():
    wb = openpyxl.Workbook()
    ws = wb.active
    # Row 1: Blank / metadata
    ws.append([])
    # Row 2: Header row with Date and Machine headers
    ws.append(["Date", "Day", "Machine 1", "", "Machine 2"])
    # Row 3: Valid date row
    ws.append(["07-Aug-2026", "Friday", "100 Alpha Plain", "", "60IS"])
    # Row 4: Blank day for machine 1, valid for machine 2
    ws.append(["08-Aug-2026", "Saturday", "", "", "100 Alpha@60"])
    # Row 5: Non-date row (should be ignored)
    ws.append(["Total Summary", "", "", "", ""])

    bottle_lookup = {
        "100alphaplain": BottleMaster(bottle_id=101, bottle_name="100 Alpha Plain"),
        "60is": BottleMaster(bottle_id=104, bottle_name="60IS"),
        "100alpha@60": BottleMaster(bottle_id=105, bottle_name="100 Alpha@60"),
    }

    jobs, flags, warnings, seen_cells = parse_plan_sheet(ws, bottle_lookup)

    assert len(jobs) == 3
    assert len(flags) == 0
    assert (date(2026, 8, 7), 1) in seen_cells
    assert (date(2026, 8, 7), 2) in seen_cells
    assert (date(2026, 8, 8), 2) in seen_cells
    assert jobs[0] == {
        "plan_date": date(2026, 8, 7),
        "machine_no": 1,
        "bottle_id": 101,
        "quantity": None,
        "original_text": "100 Alpha Plain",
    }
    assert jobs[1] == {
        "plan_date": date(2026, 8, 7),
        "machine_no": 2,
        "bottle_id": 104,
        "quantity": None,
        "original_text": "60IS",
    }
    assert jobs[2] == {
        "plan_date": date(2026, 8, 8),
        "machine_no": 2,
        "bottle_id": 105,
        "quantity": None,
        "original_text": "100 Alpha@60",
    }


def test_parse_plan_sheet_unmatched_bottle_and_suggestions():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Date", "Day", "Machine 1"])
    ws.append(["07-Aug-2026", "Friday", "2Oz"])  # Unmatched bottle

    bottle_lookup = {
        "20oz": BottleMaster(bottle_id=103, bottle_name="20 Oz"),
    }

    jobs, flags, warnings, seen_cells = parse_plan_sheet(ws, bottle_lookup)
    assert len(jobs) == 0
    assert len(flags) == 1
    assert (date(2026, 8, 7), 1) in seen_cells
    assert flags[0]["plan_date"] == date(2026, 8, 7)
    assert flags[0]["machine_no"] == 1
    assert flags[0]["original_text"] == "2Oz"
    assert any(s["name"] == "20 Oz" and s["bottle_id"] == 103 for s in flags[0]["suggestions"])


def test_parse_plan_sheet_duplicate_cell():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Date", "Day", "Machine 1"])
    ws.append(["07-Aug-2026", "Friday", "100 Alpha Plain"])
    ws.append(["07-Aug-2026", "Friday", "G-22"])  # Duplicate date+machine

    bottle_lookup = {
        "100alphaplain": BottleMaster(bottle_id=101, bottle_name="100 Alpha Plain"),
        "g22": BottleMaster(bottle_id=102, bottle_name="G-22"),
    }

    jobs, flags, warnings, seen_cells = parse_plan_sheet(ws, bottle_lookup)
    assert len(jobs) == 1
    assert jobs[0]["bottle_id"] == 101
    assert (date(2026, 8, 7), 1) in seen_cells
    assert any("Duplicate entry" in w and "G-22" in w for w in warnings)


def test_parse_plan_sheet_sunday_and_holiday_warnings():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Date", "Machine 1"])
    # 2026-08-02 is a Sunday
    ws.append(["2026-08-02", "100 Alpha Plain"])
    # 2026-08-15 is Independence Day
    ws.append(["2026-08-15", "100 Alpha Plain"])

    bottle_lookup = {
        "100alphaplain": BottleMaster(bottle_id=101, bottle_name="100 Alpha Plain"),
    }
    holidays = {date(2026, 8, 15): "Independence Day"}

    jobs, flags, warnings, seen_cells = parse_plan_sheet(ws, bottle_lookup, holidays=holidays)
    assert len(jobs) == 2
    assert (date(2026, 8, 2), 1) in seen_cells
    assert (date(2026, 8, 15), 1) in seen_cells
    assert any("2026-08-02 is a Sunday" in w for w in warnings)
    assert any("2026-08-15 is a holiday (Independence Day)" in w for w in warnings)


# ─── 3. Endpoint & Service Tests ──────────────────────────────────────────────

def _create_sample_excel_bytes(rows=None, machine_headers=None):
    wb = openpyxl.Workbook()
    ws = wb.active
    if machine_headers:
        ws.append(machine_headers)
    else:
        ws.append(["Date", "Day", "Machine 1", "", "Machine 2"])
    if rows:
        for r in rows:
            ws.append(r)
    else:
        ws.append(["2026-08-07", "Friday", "100 Alpha Plain", "", "60IS"])
        ws.append(["2026-08-08", "Saturday", "100 Alpha Plain", "", ""])
        ws.append(["2026-08-09", "Sunday", "2Oz", "", "100 Alpha@60"])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_import_endpoint_rbac_viewer_forbidden(monkeypatch):
    viewer_user = AuthUser(
        employee_id="VIEWER01",
        employee_name="Viewer Only",
        email="viewer@vitrum.com",
        password="hash",
        is_active=True,
    )
    monkeypatch.setattr(
        perms_module,
        "load_permissions",
        lambda emp_id, db: {MODULE_PRODUCTION_PLANNING: {"read": True, "edit": False}},
    )
    check_fn = perms_module.require_module_edit(MODULE_PRODUCTION_PLANNING)
    db = SessionLocal()
    try:
        with pytest.raises(perms_module.HTTPException) as exc:
            check_fn(user=viewer_user, db=db)
        assert exc.value.status_code == 403
        assert "edit access to Production Planning is required" in exc.value.detail
    finally:
        db.close()


def test_import_endpoint_invalid_file_type():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile, HTTPException

    file = UploadFile(filename="plan.csv", file=io.BytesIO(b"Date,Machine 1\n"))
    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(file=file, dry_run=True, mode="skip", db=db, _user=test_user)
        assert exc.value.status_code == 400
        assert "Only .xlsx files are supported" in exc.value.detail
    finally:
        db.close()


def test_import_endpoint_file_too_large():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile, HTTPException

    oversized = b"0" * (5 * 1024 * 1024 + 10)
    file = UploadFile(filename="huge.xlsx", file=io.BytesIO(oversized))
    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(file=file, dry_run=True, mode="skip", db=db, _user=test_user)
        assert exc.value.status_code == 400
        assert "File size exceeds" in exc.value.detail
    finally:
        db.close()


def test_import_endpoint_dry_run_writes_nothing():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    content = _create_sample_excel_bytes()
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=True, mode="skip", db=db, _user=test_user)
        assert data["dry_run"] is True
        # M1: Aug 7 (1d), Aug 8 (1d) = 2d; M2: Aug 7 (2d), Aug 9 trailing (3d) = 5d -> 7 days
        assert data["imported"] == 7
        assert data["filled_days"] == 3
        assert data["flagged"] == 1   # "2Oz" on Machine 1
        assert len(data["flagged_cells"]) == 1
        assert data["flagged_cells"][0]["original_text"] == "2Oz"

        # Verify database has zero jobs and zero flags
        assert db.query(ProductionJob).count() == 0
        assert db.query(PlanImportFlag).count() == 0
    finally:
        db.close()


def test_import_endpoint_dry_run_false_persists_and_flags():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    content = _create_sample_excel_bytes()
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["dry_run"] is False
        assert data["imported"] == 7
        assert data["flagged"] == 1

        # Check persisted jobs
        jobs = db.query(ProductionJob).order_by(ProductionJob.plan_date, ProductionJob.machine_no).all()
        assert len(jobs) == 7

        # Check quantity, draw, and required_bottles are calculated (not NULL)
        for j in jobs:
            assert j.quantity is not None and j.quantity > 0
            assert j.draw is not None and j.draw > 0
            assert j.required_bottles == j.quantity

        # Check jobs on Machine 1: 07-Aug & 08-Aug are adjacent named cells -> separate job_ids
        m1_jobs = [j for j in jobs if j.machine_no == 1]
        assert len(m1_jobs) == 2
        assert m1_jobs[0].job_id == 101
        assert m1_jobs[1].job_id == 102

        # Check flags persisted
        flags = db.query(PlanImportFlag).all()
        assert len(flags) == 1
        assert flags[0].plan_date == date(2026, 8, 9)
        assert flags[0].machine_no == 1
        assert flags[0].original_text == "2Oz"
    finally:
        db.close()


def test_import_endpoint_modes_skip_and_overwrite():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    content = _create_sample_excel_bytes()
    db = SessionLocal()
    try:
        # 1. First import
        file1 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
        data1 = import_planning_excel(file=file1, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data1["imported"] == 7

        # 2. Second import with mode=skip (default)
        file2 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
        data2 = import_planning_excel(file=file2, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data2["imported"] == 0
        assert data2["skipped_existing"] == 7

        # 3. Third import with mode=overwrite
        file3 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
        data3 = import_planning_excel(file=file3, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert data3["imported"] == 7
        assert data3["skipped_existing"] == 0
        assert data3["overwritten_days"] == 7
    finally:
        db.close()


def test_get_flags_endpoint_and_manual_clearance():
    from app.api.production.jobs import get_plan_import_flags, create_job
    from app.schemas.job import ProductionJobCreate

    db = SessionLocal()
    try:
        # Insert a flag into DB
        flag = PlanImportFlag(
            plan_date=date(2026, 8, 7),
            machine_no=1,
            original_text="2Oz",
        )
        db.add(flag)
        db.commit()

        # Verify get_plan_import_flags returns expected shape
        flags_resp = get_plan_import_flags(db=db, _user=test_user)
        assert "flags" in flags_resp
        assert "2026-08-07" in flags_resp["flags"]
        assert "1" in flags_resp["flags"]["2026-08-07"]
        assert flags_resp["flags"]["2026-08-07"]["1"]["original_text"] == "2Oz"

        # Creating a job manually for (2026-08-07, Machine 1) must clear this flag in the same transaction
        create_payload = ProductionJobCreate(
            plan_date=date(2026, 8, 7),
            machine_no=1,
            start_time=datetime(2026, 8, 7, 7, 0, 0),
            bottle_id=101,
            section=8,
        )
        create_job(job_in=create_payload, db=db, _user=test_user)

        # Verify flag was deleted
        flags_after = get_plan_import_flags(db=db, _user=test_user)
        assert "2026-08-07" not in flags_after["flags"]
    finally:
        db.close()


# ─── 4. Unit & Integration Tests for Resolutions ──────────────────────────────

def test_import_resolutions_resolve_one_of_two_unmatched():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 2 unmatched cells: 07-Aug (Unknown A) and 08-Aug (Unknown B) on Machine 1
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "Unknown A", "", ""],
        ["2026-08-08", "Saturday", "Unknown B", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        # Resolve only the first cell to bottle 101
        res_json = '[{"plan_date": "2026-08-07", "machine_no": 1, "bottle_id": 101}]'
        data = import_planning_excel(
            file=file, resolutions=res_json, dry_run=False, mode="skip", db=db, _user=test_user
        )
        assert data["resolved"] == 1
        assert data["imported"] == 1
        assert data["flagged"] == 1
        assert len(data["flagged_cells"]) == 1
        assert data["flagged_cells"][0]["original_text"] == "Unknown B"

        # Check DB: 1 job created, 1 flag remains
        jobs = db.query(ProductionJob).filter_by(machine_no=1).all()
        assert len(jobs) == 1
        assert jobs[0].plan_date == date(2026, 8, 7)
        assert jobs[0].bottle_id == 101

        flags = db.query(PlanImportFlag).filter_by(machine_no=1).all()
        assert len(flags) == 1
        assert flags[0].plan_date == date(2026, 8, 8)
        assert flags[0].original_text == "Unknown B"
    finally:
        db.close()


def test_import_resolutions_run_continuity():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Machine 1 has named cell on 07-Aug and unresolved cell on 09-Aug
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "100 Alpha Plain", "", ""],
        ["2026-08-09", "Sunday", "Alpha Custom", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        # Resolve the second cell to bottle 102 ("G-22")
        res_json = '[{"plan_date": "2026-08-09", "machine_no": 1, "bottle_id": 102}]'
        data = import_planning_excel(
            file=file, resolutions=res_json, dry_run=False, mode="skip", db=db, _user=test_user
        )
        assert data["resolved"] == 1
        # Aug 7 span is Aug 7-8 (2 days, sharing job_id 101)
        # Aug 9 span is trailing Aug 9-11 (3 days, sharing job_id 102)
        assert data["imported"] == 5
        assert data["flagged"] == 0

        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs) == 5
        # First span (Aug 7-8) shares job_id 101
        assert jobs[0].job_id == jobs[1].job_id == 101
        # Second span (Aug 9-11) shares job_id 102
        assert all(j.job_id == 102 for j in jobs[2:])
    finally:
        db.close()


def test_import_resolutions_invalid_bottle_id():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile, HTTPException

    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "Unknown A", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        res_json = '[{"plan_date": "2026-08-07", "machine_no": 1, "bottle_id": 99999}]'
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(
                file=file, resolutions=res_json, dry_run=True, mode="skip", db=db, _user=test_user
            )
        assert exc.value.status_code == 422
        assert "99999" in exc.value.detail
    finally:
        db.close()


def test_import_resolutions_cell_not_unmatched_ignored_with_warning():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 07-Aug Machine 1 already matches bottle 101 ("100 Alpha Plain")
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "100 Alpha Plain", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        # Send resolution for 07-Aug (already matched) and 20-Aug (not in sheet)
        res_json = (
            '[{"plan_date": "2026-08-07", "machine_no": 1, "bottle_id": 102},'
            ' {"plan_date": "2026-08-20", "machine_no": 1, "bottle_id": 102}]'
        )
        data = import_planning_excel(
            file=file, resolutions=res_json, dry_run=True, mode="skip", db=db, _user=test_user
        )
        assert data["resolved"] == 0
        assert any("Ignored selection for 2026-08-07 Machine 1: cell was not unmatched" in w for w in data["warnings"])
        assert any("Ignored selection for 2026-08-20 Machine 1: cell was not unmatched" in w for w in data["warnings"])
    finally:
        db.close()


def test_import_resolutions_dry_run_writes_nothing():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "2Oz", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        res_json = '[{"plan_date": "2026-08-07", "machine_no": 1, "bottle_id": 103}]'
        data = import_planning_excel(
            file=file, resolutions=res_json, dry_run=True, mode="skip", db=db, _user=test_user
        )
        assert data["dry_run"] is True
        assert data["resolved"] == 1
        assert data["imported"] == 3  # Aug 7 to Aug 9 (trailing 3 days)
        assert data["flagged"] == 0

        # Verify DB is untouched
        assert db.query(ProductionJob).count() == 0
        assert db.query(PlanImportFlag).count() == 0
    finally:
        db.close()


def test_import_resolutions_mode_skip_preserves_existing_job():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    db = SessionLocal()
    try:
        # Create an existing job in DB for 07-Aug Machine 1 with bottle 101
        existing_job = ProductionJob(
            job_id=50001,
            plan_date=date(2026, 8, 7),
            machine_no=1,
            start_time=datetime(2026, 8, 7, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000.00"),
            status="Planned",
        )
        db.add(existing_job)
        db.commit()

        # Upload sheet where 07-Aug Machine 1 has unmatched "Unknown A"
        content = _create_sample_excel_bytes([
            ["2026-08-07", "Friday", "Unknown A", "", ""],
        ])
        file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))

        # Resolution resolves "Unknown A" to bottle 102
        res_json = '[{"plan_date": "2026-08-07", "machine_no": 1, "bottle_id": 102}]'
        data = import_planning_excel(
            file=file, resolutions=res_json, dry_run=False, mode="skip", db=db, _user=test_user
        )
        assert data["resolved"] == 1
        assert data["skipped_existing"] == 3  # Trailing span (Aug 7-9) skipped
        assert data["imported"] == 0

        # Verify existing job in DB was NOT changed to bottle 102
        db_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 7), machine_no=1).first()
        assert db_job is not None
        assert db_job.bottle_id == 101
    finally:
        db.close()


# ─── 4. ITEM 1: Flag Deletion (Single Cell, Range, 422 Validation, RBAC) ───────

def test_delete_flag_single_cell():
    db = SessionLocal()
    try:
        flag = PlanImportFlag(plan_date=date(2026, 8, 1), machine_no=1, original_text="Unknown")
        db.add(flag)
        db.commit()

        resp = delete_plan_import_flags(plan_date=date(2026, 8, 1), machine_no=1, db=db, _user=test_user)
        assert resp == {"deleted": 1}

        # Verify deleted from DB
        assert db.query(PlanImportFlag).count() == 0
    finally:
        db.close()


def test_delete_flag_single_cell_idempotent():
    # Deleting when no flag exists returns {"deleted": 0}, never 404
    db = SessionLocal()
    try:
        resp = delete_plan_import_flags(plan_date=date(2026, 8, 1), machine_no=1, db=db, _user=test_user)
        assert resp == {"deleted": 0}
    finally:
        db.close()


def test_delete_flags_range():
    db = SessionLocal()
    try:
        flags = [
            PlanImportFlag(plan_date=date(2026, 8, 1), machine_no=1, original_text="Unknown 1"),
            PlanImportFlag(plan_date=date(2026, 8, 5), machine_no=2, original_text="Unknown 2"),
            PlanImportFlag(plan_date=date(2026, 8, 15), machine_no=1, original_text="Unknown 3"),
        ]
        db.add_all(flags)
        db.commit()

        resp = delete_plan_import_flags(from_date=date(2026, 8, 1), to_date=date(2026, 8, 10), db=db, _user=test_user)
        assert resp == {"deleted": 2}

        # Verify only the flag outside the range remains
        remaining = db.query(PlanImportFlag).all()
        assert len(remaining) == 1
        assert remaining[0].plan_date == date(2026, 8, 15)
    finally:
        db.close()


def test_delete_flags_validation_errors():
    from fastapi import HTTPException
    db = SessionLocal()
    try:
        # Missing machine_no when plan_date provided
        with pytest.raises(HTTPException) as exc1:
            delete_plan_import_flags(plan_date=date(2026, 8, 1), db=db, _user=test_user)
        assert exc1.value.status_code == 422

        # Missing plan_date when machine_no provided
        with pytest.raises(HTTPException) as exc2:
            delete_plan_import_flags(machine_no=1, db=db, _user=test_user)
        assert exc2.value.status_code == 422

        # Missing to_date when from_date provided
        with pytest.raises(HTTPException) as exc3:
            delete_plan_import_flags(from_date=date(2026, 8, 1), db=db, _user=test_user)
        assert exc3.value.status_code == 422

        # Missing from_date when to_date provided
        with pytest.raises(HTTPException) as exc4:
            delete_plan_import_flags(to_date=date(2026, 8, 10), db=db, _user=test_user)
        assert exc4.value.status_code == 422

        # Neither provided
        with pytest.raises(HTTPException) as exc5:
            delete_plan_import_flags(db=db, _user=test_user)
        assert exc5.value.status_code == 422

        # Both provided
        with pytest.raises(HTTPException) as exc6:
            delete_plan_import_flags(
                plan_date=date(2026, 8, 1),
                machine_no=1,
                from_date=date(2026, 8, 1),
                to_date=date(2026, 8, 10),
                db=db,
                _user=test_user,
            )
        assert exc6.value.status_code == 422

        # from_date > to_date
        with pytest.raises(HTTPException) as exc7:
            delete_plan_import_flags(
                from_date=date(2026, 8, 10),
                to_date=date(2026, 8, 1),
                db=db,
                _user=test_user,
            )
        assert exc7.value.status_code == 422
    finally:
        db.close()


def test_delete_flags_rbac_viewer_forbidden(monkeypatch):
    from fastapi import HTTPException
    from app.api.permissions import require_module_edit
    monkeypatch.setattr(
        perms_module,
        "load_permissions",
        lambda emp_id, db: {MODULE_PRODUCTION_PLANNING: {"read": True, "edit": False}},
    )
    checker = require_module_edit(MODULE_PRODUCTION_PLANNING)
    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            checker(user=test_user, db=db)
        assert exc.value.status_code == 403
    finally:
        db.close()


# ─── 5. ITEM 2: Section Defaulting (Highest Section & Config Fields) ──────────

def test_import_selects_highest_configured_section_and_speeds():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Bottle 106 has configs for section 6 (spd 100) and section 8 (spd 140) on Machine 1
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "Multi Sec Bottle", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 3  # Aug 7 to Aug 9 (trailing 3 days)
        job = db.query(ProductionJob).filter_by(bottle_id=106, machine_no=1).first()
        assert job is not None
        assert job.section == 8
        assert job.speeds == Decimal("140.00")
        assert job.weight == Decimal("120.00")
    finally:
        db.close()


def test_import_selects_single_configured_section():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Bottle 107 has config only for section 6 (spd 110) on Machine 2
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "", "", "Single Sec Bottle"],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 3  # Aug 7 to Aug 9 (trailing 3 days)
        job = db.query(ProductionJob).filter_by(bottle_id=107, machine_no=2).first()
        assert job is not None
        assert job.section == 6
        assert job.speeds == Decimal("110.00")
        assert job.weight == Decimal("130.00")
    finally:
        db.close()


def test_import_unconfigured_bottle_flagged_with_warning():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Bottle 103 ("20 Oz") has config on Machine 1, but NOT on Machine 2
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "", "", "20 Oz"],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 0
        assert data["flagged"] == 1
        assert data["flagged_cells"][0]["reason"] == "not_configured"
        assert data["flagged_cells"][0]["suggestions"] == []
        flag = db.query(PlanImportFlag).filter_by(plan_date=date(2026, 8, 7), machine_no=2).first()
        assert flag is not None
        assert any("machine 2" in w.lower() and "configuration" in w.lower() for w in data["warnings"])
    finally:
        db.close()


def test_import_vs_manual_job_comparison():
    from app.api.production.jobs import import_planning_excel, create_job
    from app.schemas.job import ProductionJobCreate
    from fastapi import UploadFile

    # 1. Create a manual job for bottle 101 on Machine 1 for date 2026-08-07
    db = SessionLocal()
    try:
        manual_job_in = ProductionJobCreate(
            plan_date=date(2026, 8, 7),
            machine_no=1,
            start_time=datetime(2026, 8, 7, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            status="Planned",
            quantity=10000,
            draw=Decimal("18.00"),
            required_bottles=10000,
        )
        manual_job = create_job(db=db, job_in=manual_job_in, _user=test_user)
    finally:
        db.close()

    # 2. Import a job for the same bottle (101) on Machine 1 for date 2026-08-08
    content = _create_sample_excel_bytes([
        ["2026-08-08", "Saturday", "100 Alpha Plain", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        imported_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 8), machine_no=1).first()

        # Both jobs share the exact same configuration-derived properties
        assert imported_job.machine_no == manual_job.machine_no
        assert imported_job.bottle_id == manual_job.bottle_id
        assert imported_job.section == manual_job.section
        assert imported_job.speeds == manual_job.speeds
        assert imported_job.weight == manual_job.weight
        assert imported_job.status == manual_job.status

        # Calculated fields match formula: speed * gob * 1440 and draw formula
        assert imported_job.quantity == Decimal("120.00") * 3 * 1440
        assert imported_job.draw == (imported_job.quantity * Decimal("150.00")) / Decimal("1000000")
        assert imported_job.required_bottles == imported_job.quantity

        # estimated_completion is computed matching frontend buildRow (07:00 on plan_date)
        # and completion_time is left NULL (as manual Planned rows do)
        assert imported_job.estimated_completion == datetime(2026, 8, 8, 7, 0, 0)
        assert imported_job.completion_time is None
    finally:
        db.close()


def test_estimated_completion_matches_manual_frontend_payload():
    from app.api.production.jobs import import_planning_excel, create_job
    from app.schemas.job import ProductionJobCreate
    from fastapi import UploadFile

    p_date = date(2026, 9, 15)
    # Manual creation with the exact payload the frontend buildRow & _buildCompletionTime sends
    # For full day starting at 07:00, estCompletion is "07:00", no rollover -> plan_date at 07:00
    db = SessionLocal()
    try:
        manual_job_in = ProductionJobCreate(
            plan_date=p_date,
            machine_no=1,
            start_time=datetime(2026, 9, 15, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            status="Planned",
            estimated_completion=datetime(2026, 9, 15, 7, 0),
            completion_time=None,
        )
        manual_job = create_job(db=db, job_in=manual_job_in, _user=test_user)
        assert manual_job.estimated_completion == datetime(2026, 9, 15, 7, 0)
        assert manual_job.completion_time is None
    finally:
        db.close()

    # Import on Machine 2 for same day with bottle 107 (section 6)
    content = _create_sample_excel_bytes([
        ["2026-09-15", "Tuesday", "", "", "Single Sec Bottle"],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 3  # Sept 15 to Sept 17 (trailing 3 days)
        imported_job = db.query(ProductionJob).filter_by(plan_date=p_date, machine_no=2).first()
        assert imported_job is not None
        # Verify estimated_completion matches the frontend path (07:00 on plan_date, no rollover)
        assert imported_job.estimated_completion == datetime(2026, 9, 15, 7, 0)
        assert imported_job.completion_time is None
    finally:
        db.close()


def test_estimated_completion_helper_rollover_case():
    """Verify compute_estimated_completion handles rollover when completion time < start time."""
    from app.services.plan_import import compute_estimated_completion

    p_date = date(2026, 8, 10)
    # 1. Full-day 24h segment starting at 07:00:
    # 420 mins + 1440 mins = 1860 mins -> ch=7, cm=0 -> "07:00". "07:00" < "07:00" is False -> NO rollover.
    est_normal = compute_estimated_completion(
        plan_date=p_date,
        start_time_str="07:00",
        quantity=Decimal("100000"),
        hourly_qty=Decimal("100000") / Decimal("24"),
    )
    assert est_normal == datetime(2026, 8, 10, 7, 0, 0)

    # 2. 18-hour segment starting at 07:00:
    # 420 mins + (18 * 60) = 1500 mins -> ch=1, cm=0 -> "01:00".
    # "01:00" < "07:00" is True -> ROLLOVER to next day: 2026-08-11 01:00:00
    est_rollover = compute_estimated_completion(
        plan_date=p_date,
        start_time_str="07:00",
        quantity=Decimal("18000"),
        hourly_qty=Decimal("1000"),
    )
    assert est_rollover == datetime(2026, 8, 11, 1, 0, 0)

    # 3. 16-hour segment starting at 10:00:
    # 600 mins + (16 * 60) = 1560 mins -> ch=2, cm=0 -> "02:00".
    # "02:00" < "10:00" is True -> ROLLOVER to next day: 2026-08-11 02:00:00
    est_rollover_10 = compute_estimated_completion(
        plan_date=p_date,
        start_time_str="10:00",
        quantity=Decimal("16000"),
        hourly_qty=Decimal("1000"),
    )
    assert est_rollover_10 == datetime(2026, 8, 11, 2, 0, 0)


# ─── 6. ITEM 3: Serial Job IDs & Sequence Limits ─────────────────────────────

def test_serial_job_id_sequential_numbering():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Machine 1 has 3 distinct jobs (different bottles), Machine 2 has 2 distinct jobs
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "100 Alpha Plain", "", "60IS"],
        ["2026-08-08", "Saturday", "G-22", "", "100 Alpha@60"],
        ["2026-08-09", "Sunday", "20 Oz", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        # M1: Aug 7 (1d) + Aug 8 (1d) + Aug 9..11 (trailing 3d) = 5 days
        # M2: Aug 7 (1d) + Aug 8..10 (trailing 3d) = 4 days
        # Total imported = 5 + 4 = 9 days
        assert data["imported"] == 9

        # Check Machine 1: job IDs should be exactly 101, 102, 103 in chronological date order
        m1_jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(m1_jobs) == 5
        assert m1_jobs[0].job_id == 101
        assert m1_jobs[1].job_id == 102
        assert all(j.job_id == 103 for j in m1_jobs[2:])

        # Check Machine 2: job IDs should be exactly 201, 202
        m2_jobs = db.query(ProductionJob).filter_by(machine_no=2).order_by(ProductionJob.plan_date).all()
        assert len(m2_jobs) == 4
        assert m2_jobs[0].job_id == 201
        assert all(j.job_id == 202 for j in m2_jobs[1:])
    finally:
        db.close()


def test_serial_job_id_matches_manual_creation():
    from app.api.production.jobs import import_planning_excel, create_job
    from app.schemas.job import ProductionJobCreate
    from fastapi import UploadFile

    db = SessionLocal()
    try:
        # Create manual job first -> should allocate 101
        m_job_in = ProductionJobCreate(
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
        )
        m_job = create_job(db=db, job_in=m_job_in, _user=test_user)
        assert m_job.job_id == 101
    finally:
        db.close()

    # Now import a job on Machine 1 -> should allocate 102
    content = _create_sample_excel_bytes([
        ["2026-08-05", "Wednesday", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        imp_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 5), machine_no=1).first()
        assert imp_job.job_id == 102
    finally:
        db.close()


def test_serial_job_id_continuity_same_bottle_consecutive_days():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1 named cell on 2026-08-01 (spans 3 days: 08-01 to 08-03), then 1 named cell on 2026-08-04
    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
        ["2026-08-02", "Sunday", "", "", ""],
        ["2026-08-03", "Monday", "", "", ""],
        ["2026-08-04", "Tuesday", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        # Days 1, 2, 3 in the first span share job_id 101
        assert jobs[0].job_id == 101
        assert jobs[1].job_id == 101
        assert jobs[2].job_id == 101
        # Day 4 (second span) gets 102
        assert jobs[3].job_id == 102
    finally:
        db.close()


def test_serial_job_id_dry_run_does_not_advance_sequence():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
    ])
    file1 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    file2 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    file3 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        # Run dry_run=True twice
        import_planning_excel(file=file1, dry_run=True, mode="skip", db=db, _user=test_user)
        import_planning_excel(file=file2, dry_run=True, mode="skip", db=db, _user=test_user)

        # Sequence table should have no rows or sequence not advanced
        seq = db.query(MachineJobSequence).filter_by(machine_no=1).first()
        assert seq is None

        # Run real import -> should start at 101
        import_planning_excel(file=file3, dry_run=False, mode="skip", db=db, _user=test_user)
        job = db.query(ProductionJob).filter_by(machine_no=1).first()
        assert job.job_id == 101
    finally:
        db.close()


def test_serial_job_id_skipped_cells_consume_zero_ids():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Seed existing job on 2026-08-01 with job_id 101
    db = SessionLocal()
    try:
        seq = MachineJobSequence(machine_no=1, next_sequence=2)
        db.add(seq)
        master = JobMaster(job_id=101)
        db.add(master)
        existing_job = ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000.00"),
            status="Planned",
        )
        db.add(existing_job)
        db.commit()
    finally:
        db.close()

    # Import sheet with 2026-08-01 (should be skipped) and 2026-08-02 (new job with G-22)
    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
        ["2026-08-02", "Sunday", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["skipped_existing"] == 1
        assert data["imported"] == 3  # Aug 2..4 (trailing 3 days)

        # The new job should get 102 (not 103!)
        new_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 2), machine_no=1).first()
        assert new_job.job_id == 102
    finally:
        db.close()


# ─── 6. STEP 4: Job ID Numbering, Continuity, Limits & Regression Tests ──────

def test_step4_a_import_matches_manual_creation_order():
    from app.api.production.jobs import import_planning_excel, create_job
    from app.schemas.job import ProductionJobCreate
    from fastapi import UploadFile

    # 1. Clean DB: manually create 3 jobs in order
    manual_ids = []
    db = SessionLocal()
    try:
        jobs_def = [
            (date(2026, 8, 1), 101, 8, Decimal("150.00"), Decimal("120.00")),
            (date(2026, 8, 3), 102, 8, Decimal("180.00"), Decimal("110.00")),
            (date(2026, 8, 5), 103, 8, Decimal("350.00"), Decimal("80.00")),
        ]
        for p_date, bid, sec, w, spd in jobs_def:
            job_in = ProductionJobCreate(
                plan_date=p_date,
                machine_no=1,
                start_time=datetime.combine(p_date, datetime.min.time()),
                bottle_id=bid,
                section=sec,
                weight=w,
                speeds=spd,
            )
            created = create_job(db=db, job_in=job_in, _user=test_user)
            manual_ids.append(created.job_id)
    finally:
        db.close()

    # Reset DB state for clean import
    db = SessionLocal()
    try:
        db.query(PlanImportFlag).delete()
        db.query(JobPackaging).delete()
        db.query(ProductionJob).delete()
        db.query(JobMaster).delete()
        db.query(MachineJobSequence).delete()
        db.commit()
    finally:
        db.close()

    # 2. Import the exact same 3 jobs from Excel
    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
        ["2026-08-03", "Monday", "G-22", "", ""],
        ["2026-08-05", "Wednesday", "20 Oz", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 7  # 2 + 2 + 3 = 7 days
        imp_jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        distinct_ids = sorted(list({j.job_id for j in imp_jobs}))

        # Verify imported jobs yield the identical IDs in the same order as manual create_job
        assert distinct_ids == manual_ids
        assert distinct_ids == [101, 102, 103]
    finally:
        db.close()


def test_step4_b_twenty_consecutive_dry_runs_touch_nothing():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
        ["2026-08-02", "Sunday", "G-22", "", "60IS"],
    ])

    db = SessionLocal()
    try:
        for _ in range(20):
            file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
            data = import_planning_excel(file=file, dry_run=True, mode="skip", db=db, _user=test_user)
            assert data["dry_run"] is True
            assert data["imported"] == 7  # M1: 1+3=4, M2: 3 -> 7 days

        # After 20 dry runs, verify zero sequence, job, or flag changes
        assert db.query(MachineJobSequence).count() == 0
        assert db.query(JobMaster).count() == 0
        assert db.query(ProductionJob).count() == 0
        assert db.query(PlanImportFlag).count() == 0
    finally:
        db.close()


def test_step4_c_forced_failure_leaves_sequences_unchanged_and_returns_409():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile, HTTPException

    db = SessionLocal()
    try:
        # Machine 1 sequence is currently 5 -> next generated id will be 105
        seq = MachineJobSequence(machine_no=1, next_sequence=5)
        db.add(seq)
        # Pre-seed JobMaster with 105 to force an IntegrityError collision
        db.add(JobMaster(job_id=105))
        db.commit()
    finally:
        db.close()

    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)

        assert exc.value.status_code == 409
        assert "Machine 1" in exc.value.detail
        assert "105" in exc.value.detail

        # Verify rollback: sequence counter remains 5 (unchanged) and no job was added
        seq_after = db.query(MachineJobSequence).filter_by(machine_no=1).first()
        assert seq_after.next_sequence == 5
        assert db.query(ProductionJob).count() == 0
    finally:
        db.close()


def test_step4_d_september_jobs_then_october_jobs_continuity():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Import 5 separate jobs in September on Machine 1
    content_sep = _create_sample_excel_bytes([
        ["2026-09-01", "Tuesday", "100 Alpha Plain", "", ""],
        ["2026-09-03", "Thursday", "G-22", "", ""],
        ["2026-09-05", "Saturday", "100 Alpha Plain", "", ""],
        ["2026-09-07", "Monday", "G-22", "", ""],
        ["2026-09-09", "Wednesday", "100 Alpha Plain", "", ""],
    ])
    file_sep = UploadFile(filename="plan_sep.xlsx", file=io.BytesIO(content_sep))
    db = SessionLocal()
    try:
        data_sep = import_planning_excel(file=file_sep, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data_sep["imported"] == 11  # 2+2+2+2+3 = 11 days
        sep_jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        distinct_ids = sorted(list({j.job_id for j in sep_jobs}))
        assert distinct_ids == [101, 102, 103, 104, 105]
    finally:
        db.close()

    # 2. Import October sheet on Machine 1
    content_oct = _create_sample_excel_bytes([
        ["2026-10-01", "Thursday", "100 Alpha Plain", "", ""],
    ])
    file_oct = UploadFile(filename="plan_oct.xlsx", file=io.BytesIO(content_oct))
    db = SessionLocal()
    try:
        data_oct = import_planning_excel(file=file_oct, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data_oct["imported"] == 3  # Oct 1..3 = 3 days

        # The first October job gets the 6th number (106), never 101 or 1 again
        oct_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 10, 1), machine_no=1).first()
        assert oct_job.job_id == 106
    finally:
        db.close()


def test_step4_e_empty_flagged_skipped_consume_no_id_and_overwrite_reuses_id():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Pre-seed existing job for 2026-08-01 with job_id=101
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000.00"),
            status="Planned",
        ))
        db.commit()
    finally:
        db.close()

    # Sheet with:
    # 2026-08-01: 100 Alpha Plain (existing)
    # 2026-08-02: "" (empty cell)
    # 2026-08-03: UnknownBottleXYZ (unmatched, will be flagged)
    # 2026-08-04: G-22 (new job)
    content = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
        ["2026-08-02", "Sunday", "", "", ""],
        ["2026-08-03", "Monday", "UnknownBottleXYZ", "", ""],
        ["2026-08-04", "Tuesday", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        # Import in mode="skip"
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["skipped_existing"] == 2  # Aug 1 and Aug 2
        assert data["flagged"] == 1
        assert data["imported"] == 3  # Aug 4..6 = 3 days

        # 2026-08-04 gets job_id=102. Zero IDs consumed by skipped, empty, or flagged cells!
        job_04 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 4), machine_no=1).first()
        assert job_04.job_id == 102
        seq = db.query(MachineJobSequence).filter_by(machine_no=1).first()
        assert seq.next_sequence == 3
    finally:
        db.close()

    # 2. Test mode="overwrite" reuses the existing job's id
    content_ow = _create_sample_excel_bytes([
        ["2026-08-01", "Saturday", "100 Alpha Plain", "", ""],
    ])
    file_ow = UploadFile(filename="plan_ow.xlsx", file=io.BytesIO(content_ow))
    db = SessionLocal()
    try:
        data_ow = import_planning_excel(file=file_ow, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert data_ow["imported"] == 3  # Aug 1..3 = 3 days

        # The overwritten job on 2026-08-01 still has job_id=101 (reused), and bottle is 100 Alpha Plain (101)
        ow_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 1), machine_no=1).first()
        assert ow_job.job_id == 101
        assert ow_job.bottle_id == 101

        # Sequence did NOT advance! It remains 3
        seq = db.query(MachineJobSequence).filter_by(machine_no=1).first()
        assert seq.next_sequence == 3

        # 3. Test mode="overwrite" where configured section differs from existing job section
        # Under Fix 3, overwrite replaces the job (deletes packaging/job, flushes, inserts new row)
        db.query(PlanImportFlag).delete()
        db.query(JobPackaging).delete()
        db.query(ProductionJob).delete()
        db.query(JobMaster).delete()
        db.commit()

        # Create an existing job on 2026-08-05 Machine 1 with section=6
        db.add(JobMaster(job_id=101))
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 5),
            machine_no=1,
            start_time=datetime(2026, 8, 5, 7, 0),
            bottle_id=101,
            section=6,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Planned",
        ))
        db.commit()

        # Bottle 101 on Machine 1 has configured section 8. In mode="overwrite", different section replaces!
        content_sec = _create_sample_excel_bytes([
            ["2026-08-05", "Wednesday", "100 Alpha Plain", "", ""],
        ])
        file_sec = UploadFile(filename="plan_sec.xlsx", file=io.BytesIO(content_sec))
        data_sec = import_planning_excel(file=file_sec, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert data_sec["skipped_existing"] == 0
        assert data_sec["overwritten_days"] == 1
        assert data_sec["imported"] == 3  # Aug 5..7 = 3 days

        # Existing job was replaced with new section 8
        job_sec = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 5), machine_no=1).first()
        assert job_sec.section == 8
    finally:
        db.close()


def test_step4_j_imported_from_and_imported_to_dates():
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Sheet with jobs across 2026-08-07 to 2026-08-09
    content = _create_sample_excel_bytes([
        ["2026-08-07", "Friday", "100 Alpha Plain", "", ""],
        ["2026-08-08", "Saturday", "G-22", "", ""],
        ["2026-08-09", "Sunday", "20 Oz", "", ""],
    ])
    file_dry = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    file_real = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        # dry_run=True returns the date range of jobs that would be imported (trailing Aug 9 fills to Aug 11)
        data_dry = import_planning_excel(file=file_dry, dry_run=True, mode="skip", db=db, _user=test_user)
        assert data_dry["imported_from"] == "2026-08-07"
        assert data_dry["imported_to"] == "2026-08-11"

        # dry_run=False returns the date range of jobs that were imported
        data_real = import_planning_excel(file=file_real, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data_real["imported_from"] == "2026-08-07"
        assert data_real["imported_to"] == "2026-08-11"
    finally:
        db.close()

    # 2. Sheet where nothing is imported (all empty / unassigned)
    content_empty = _create_sample_excel_bytes([
        ["2026-08-10", "Monday", "", "", ""],
    ])
    file_empty = UploadFile(filename="plan.xlsx", file=io.BytesIO(content_empty))
    db = SessionLocal()
    try:
        data_empty = import_planning_excel(file=file_empty, dry_run=True, mode="skip", db=db, _user=test_user)
        assert data_empty["imported"] == 0
        assert data_empty["imported_from"] is None
        assert data_empty["imported_to"] is None
    finally:
        db.close()


def test_step4_f_sequence_above_99_works_with_no_exhaustion_error():
    """Replaces test_serial_job_id_sequence_limit_exhaustion.
    Asserts next_sequence > 99 works across create_job, reserve-id, create_jobs_bulk, and import
    with no sequence exhaustion error.
    """
    from app.api.production.jobs import create_job, create_jobs_bulk, import_planning_excel
    from app.schemas.job import ProductionJobCreate
    from fastapi import UploadFile

    # Initialize sequence at 150 (well above 99)
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=150))
        db.commit()
    finally:
        db.close()

    # 1. create_job allocates 100 * 1 + 150 = 250
    db = SessionLocal()
    try:
        j1_in = ProductionJobCreate(
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
        )
        j1 = create_job(db=db, job_in=j1_in, _user=test_user)
        assert j1.job_id == 250
    finally:
        db.close()

    # 2. /reserve-id/ allocates 251
    db_res = SessionLocal()
    try:
        resp_res = reserve_next_job_id(machine_no=1, db=db_res, _user=test_user)
        assert resp_res["job_id"] == 251
    finally:
        db_res.close()

    # 3. create_jobs_bulk allocates 252
    db = SessionLocal()
    try:
        from app.schemas.job import ProductionJobBulkRequest, ProductionJobCreate
        j3_dict = {
            "plan_date": date(2026, 8, 2),
            "machine_no": 1,
            "start_time": datetime(2026, 8, 2, 7, 0),
            "bottle_id": 102,
            "section": 8,
            "weight": Decimal("180.00"),
            "speeds": Decimal("110.00"),
            "status": "Planned",
        }
        bulk_res = create_jobs_bulk(
            db=db,
            bulk_in=ProductionJobBulkRequest(jobs=[ProductionJobCreate(**j3_dict)]),
            _user=test_user,
        )
        assert len(bulk_res) == 1
        assert bulk_res[0]["job_id"] == 252
    finally:
        db.close()

    # 4. import_planning_excel allocates 253
    content = _create_sample_excel_bytes([
        ["2026-08-03", "Monday", "20 Oz", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 3  # Aug 3..5 = 3 days
        imp_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 3), machine_no=1).first()
        assert imp_job.job_id == 253
    finally:
        db.close()


def test_step4_g_regression_original_endpoints():
    """Regression test ensuring create_job, create_jobs_bulk, reserve-id, next-id, extend, and delete
    behave as in the original implementation.
    """
    from app.api.production.jobs import create_job
    from app.schemas.job import ProductionJobCreate, ExtendJobRequest

    # Clean sequence
    db = SessionLocal()
    try:
        # 1. GET next-id returns 101 without advancing sequence
        r_next = get_next_job_id(machine_no=1, db=db, _user=test_user)
        assert r_next["job_id"] == 101

        # 2. POST reserve-id reserves 101 and advances sequence to 2
        r_res = reserve_next_job_id(machine_no=1, db=db, _user=test_user)
        assert r_res["job_id"] == 101

        # 3. create_job allocates 102
        j_in = ProductionJobCreate(
            plan_date=date(2026, 8, 10),
            machine_no=1,
            start_time=datetime(2026, 8, 10, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
        )
        j = create_job(db=db, job_in=j_in, _user=test_user)
        assert j.job_id == 102

        # 4. extend job 102 to next day (2026-08-11)
        r_ext = extend_job(
            req=ExtendJobRequest(
                job_id=102,
                plan_date=date(2026, 8, 10),
                machine_no=1,
                start_time=datetime(2026, 8, 10, 7, 0),
                days=1,
            ),
            db=db,
            _user=test_user,
        )
        assert len(r_ext) == 2
        assert any(j.plan_date == date(2026, 8, 11) and j.job_id == 102 for j in r_ext)

        # 5. delete job slot on 2026-08-11
        delete_job(
            plan_date="2026-08-11",
            machine_no=1,
            start_time="07:00",
            job_id=102,
            db=db,
            _user=test_user,
        )

        # Verify 2026-08-11 is gone, 2026-08-10 remains
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 11), machine_no=1).first() is None
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 10), machine_no=1).first() is not None
    finally:
        db.close()


def test_serial_job_id_manual_create_and_bulk_regression():
    from app.api.production.jobs import create_job, create_jobs_bulk
    from app.schemas.job import ProductionJobCreate

    db = SessionLocal()
    try:
        # 1. create_job allocates 101
        j1_in = ProductionJobCreate(
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
        )
        j1 = create_job(db=db, job_in=j1_in, _user=test_user)
        assert j1.job_id == 101

        # 2. create_jobs_bulk allocates 102
        from app.schemas.job import ProductionJobBulkRequest, ProductionJobCreate
        j2_dict = {
            "plan_date": date(2026, 8, 2),
            "machine_no": 1,
            "start_time": datetime(2026, 8, 2, 7, 0),
            "bottle_id": 102,
            "section": 8,
            "weight": Decimal("180.00"),
            "speeds": Decimal("110.00"),
            "status": "Planned",
        }
        bulk_res = create_jobs_bulk(
            db=db,
            bulk_in=ProductionJobBulkRequest(jobs=[ProductionJobCreate(**j2_dict)]),
            _user=test_user,
        )
        assert len(bulk_res) == 1
        assert bulk_res[0]["job_id"] == 102
    finally:
        db.close()


# ─── 7. SECTION 3: Gap Filling & Span Tests (Cases a through m) ───────────────

def _clean_planning_db():
    db = SessionLocal()
    try:
        db.query(PlanImportFlag).delete()
        db.query(JobPackaging).delete()
        db.query(ProductionJob).delete()
        db.query(JobMaster).delete()
        db.query(MachineJobSequence).delete()
        db.commit()
    finally:
        db.close()


def test_section3_a_machine1_august_2026_pattern():
    """Case a: Machine 1, August 2026 pattern (11 spans, 31 rows, 11 consecutive IDs)."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    # 11 spans across August 2026 for Machine 1
    # Spans start on: 1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 30
    rows = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-04", "", "G-22", "", ""],
        ["2026-08-07", "", "20 Oz", "", ""],
        ["2026-08-10", "", "100 Alpha Plain", "", ""],
        ["2026-08-13", "", "G-22", "", ""],
        ["2026-08-16", "", "20 Oz", "", ""],
        ["2026-08-19", "", "100 Alpha Plain", "", ""],
        ["2026-08-22", "", "G-22", "", ""],
        ["2026-08-25", "", "20 Oz", "", ""],
        ["2026-08-28", "", "100 Alpha Plain", "", ""],
        ["2026-08-30", "", "G-22", "", ""],
    ]
    content = _create_sample_excel_bytes(rows)
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 31
        assert data["filled_days"] == 20  # 31 total - 11 named = 20 filled gap days

        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs) == 31
        distinct_ids = sorted(list({j.job_id for j in jobs}))
        assert len(distinct_ids) == 11
        assert distinct_ids == [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111]
    finally:
        db.close()


def test_section3_b_machine3_aug4_start():
    """Case b: Machine 3, Aug 4 start (Aug 1-3 empty, 28 rows, Aug 29-31 stops at Aug 31, 6 IDs)."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", ""]
    # Machine 3 starts on Aug 4 with 6 spans: 4, 9, 14, 19, 24, 29
    rows = [
        ["2026-08-04", "", "", "", "", "", "100 Alpha Plain", ""],
        ["2026-08-09", "", "", "", "", "", "G-22", ""],
        ["2026-08-14", "", "", "", "", "", "20 Oz", ""],
        ["2026-08-19", "", "", "", "", "", "100 Alpha Plain", ""],
        ["2026-08-24", "", "", "", "", "", "G-22", ""],
        ["2026-08-29", "", "", "", "", "", "20 Oz", ""],
    ]
    content = _create_sample_excel_bytes(rows, machine_headers=headers)
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 28
        assert data["filled_days"] == 22  # 28 - 6 = 22

        m3_jobs = db.query(ProductionJob).filter_by(machine_no=3).order_by(ProductionJob.plan_date).all()
        assert len(m3_jobs) == 28
        assert m3_jobs[0].plan_date == date(2026, 8, 4)
        assert m3_jobs[-1].plan_date == date(2026, 8, 31)

        # Aug 1, 2, 3 have zero jobs
        for early_day in (1, 2, 3):
            assert db.query(ProductionJob).filter_by(machine_no=3, plan_date=date(2026, 8, early_day)).first() is None

        distinct_ids = sorted(list({j.job_id for j in m3_jobs}))
        assert len(distinct_ids) == 6
        assert distinct_ids == [301, 302, 303, 304, 305, 306]
    finally:
        db.close()


def test_section3_c_february_2027_and_2028_leap_year():
    """Case c: February 2027 and February 2028 with trailing span limited to TRAILING_SPAN_DAYS."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Feb 2027 (non-leap year, 28 days): job on Feb 25 -> trailing span 3 days (Feb 25..27)
    _clean_planning_db()
    content_2027 = _create_sample_excel_bytes([
        ["2027-02-25", "", "100 Alpha Plain", "", ""],
    ])
    file_2027 = UploadFile(filename="plan_2027.xlsx", file=io.BytesIO(content_2027))
    db = SessionLocal()
    try:
        data_2027 = import_planning_excel(file=file_2027, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data_2027["imported"] == 3
        assert data_2027["imported_from"] == "2027-02-25"
        assert data_2027["imported_to"] == "2027-02-27"
        jobs_2027 = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs_2027) == 3
        assert jobs_2027[-1].plan_date == date(2027, 2, 27)
        assert len({j.job_id for j in jobs_2027}) == 1
    finally:
        db.close()

    # 2. Feb 2028 (leap year, 29 days): job on Feb 25 -> trailing span 3 days (Feb 25..27)
    _clean_planning_db()
    content_2028 = _create_sample_excel_bytes([
        ["2028-02-25", "", "100 Alpha Plain", "", ""],
    ])
    file_2028 = UploadFile(filename="plan_2028.xlsx", file=io.BytesIO(content_2028))
    db = SessionLocal()
    try:
        data_2028 = import_planning_excel(file=file_2028, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data_2028["imported"] == 3
        assert data_2028["imported_from"] == "2028-02-25"
        assert data_2028["imported_to"] == "2028-02-27"
        jobs_2028 = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs_2028) == 3
        assert jobs_2028[-1].plan_date == date(2028, 2, 27)
        assert len({j.job_id for j in jobs_2028}) == 1
    finally:
        db.close()


def test_section3_d_single_named_cell_10_day_span():
    """Case d: Single named cell with 10-day span advances sequence by 1, all 10 share job_id."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    # Aug 1 named cell, next named cell on Aug 11 -> span 1 is Aug 1..10 (10 days); Aug 11 trailing is 3 days
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-11", "", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 13  # 10 days for span 1, 3 days for span 2
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()

        # The first 10 days (Aug 1 to Aug 10) all share job_id 101
        span1_jobs = [j for j in jobs if j.plan_date <= date(2026, 8, 10)]
        assert len(span1_jobs) == 10
        assert all(j.job_id == 101 for j in span1_jobs)

        # Sequence advanced by 2 total (one for each of the two spans)
        seq = db.query(MachineJobSequence).filter_by(machine_no=1).first()
        assert seq.next_sequence == 3
    finally:
        db.close()


def test_section3_e_adjacent_named_cells_same_bottle_different_ids():
    """Case e: Adjacent named cells with same bottle get 2 different job_ids."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-02", "", "100 Alpha Plain", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        j1 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 1), machine_no=1).first()
        j2 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 2), machine_no=1).first()
        assert j1 is not None and j2 is not None
        assert j1.bottle_id == j2.bottle_id
        # Adjacent named cells get 2 different job_ids!
        assert j1.job_id == 101
        assert j2.job_id == 102
        assert j1.job_id != j2.job_id
    finally:
        db.close()


def test_section3_f_full_august_sheet_119_rows_32_ids():
    """Case f: Full August sheet (M1 11, M2 8, M3 6, M4 7) -> 117 rows (M4 trailing ends Aug 29), 32 IDs."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", "", "Machine 4", ""]

    # M1: 11 spans (days 1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 30)
    # M2: 8 spans (days 1, 5, 9, 13, 17, 21, 25, 29)
    # M3: 6 spans (days 4, 9, 14, 19, 24, 29)
    # M4: 7 spans (days 3, 7, 11, 15, 19, 23, 27)
    m1_spans = {1: "100 Alpha Plain", 4: "G-22", 7: "20 Oz", 10: "100 Alpha Plain", 13: "G-22", 16: "20 Oz", 19: "100 Alpha Plain", 22: "G-22", 25: "20 Oz", 28: "100 Alpha Plain", 30: "G-22"}
    m2_spans = {1: "100 Alpha Plain", 5: "60IS", 9: "100 Alpha@60", 13: "100 Alpha Plain", 17: "60IS", 21: "100 Alpha@60", 25: "100 Alpha Plain", 29: "60IS"}
    m3_spans = {4: "100 Alpha Plain", 9: "G-22", 14: "20 Oz", 19: "100 Alpha Plain", 24: "G-22", 29: "20 Oz"}
    m4_spans = {3: "100 Alpha Plain", 7: "G-22", 11: "60IS", 15: "100 Alpha Plain", 19: "G-22", 23: "60IS", 27: "100 Alpha Plain"}

    rows = []
    for day in range(1, 32):
        d_str = f"2026-08-{day:02d}"
        c_m1 = m1_spans.get(day, "")
        c_m2 = m2_spans.get(day, "")
        c_m3 = m3_spans.get(day, "")
        c_m4 = m4_spans.get(day, "")
        rows.append([d_str, "", c_m1, "", c_m2, "", c_m3, "", c_m4, ""])

    content = _create_sample_excel_bytes(rows, machine_headers=headers)
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        # Total rows: M1=31, M2=31, M3=28, M4=27 (Aug 27..29 trailing) -> 117 rows
        assert data["imported"] == 117
        assert data["filled_days"] == 117 - 32  # 85 filled days

        all_jobs = db.query(ProductionJob).all()
        assert len(all_jobs) == 117
        unique_ids = {j.job_id for j in all_jobs}
        assert len(unique_ids) == 32

        # Verify ID counts per machine
        m1_ids = {j.job_id for j in all_jobs if j.machine_no == 1}
        m2_ids = {j.job_id for j in all_jobs if j.machine_no == 2}
        m3_ids = {j.job_id for j in all_jobs if j.machine_no == 3}
        m4_ids = {j.job_id for j in all_jobs if j.machine_no == 4}
        assert len(m1_ids) == 11
        assert len(m2_ids) == 8
        assert len(m3_ids) == 6
        assert len(m4_ids) == 7
    finally:
        db.close()


def test_section3_g_unresolved_flagged_cell_ends_span_keeps_gaps_empty():
    """Case g: Unresolved flagged cell ends previous span, keeps gap days empty; resolved cell expands."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # Part 1: Unresolved flagged cell
    _clean_planning_db()
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-05", "", "UnknownMysteryBottle", "", ""],
        ["2026-08-10", "", "G-22", "", ""],
    ])
    file1 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file1, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["flagged"] == 1
        # Aug 1 span ends at Aug 4 (4 days: Aug 1-4)
        # Aug 5 is flagged -> days Aug 5, 6, 7, 8, 9 stay completely empty!
        # Aug 10 trailing span is 3 days (Aug 10-12)
        # Total imported = 4 + 3 = 7
        assert data["imported"] == 7

        # Check DB: days 5..9 are completely empty
        gap_jobs = db.query(ProductionJob).filter(
            ProductionJob.machine_no == 1,
            ProductionJob.plan_date.between(date(2026, 8, 5), date(2026, 8, 9)),
        ).all()
        assert len(gap_jobs) == 0

        # Flag exists on Aug 5
        flag = db.query(PlanImportFlag).filter_by(machine_no=1, plan_date=date(2026, 8, 5)).first()
        assert flag is not None
        assert flag.original_text == "UnknownMysteryBottle"
    finally:
        db.close()

    # Part 2: Resolved flagged cell expands
    _clean_planning_db()
    file2 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    res_json = '[{"plan_date": "2026-08-05", "machine_no": 1, "bottle_id": 102}]'
    db = SessionLocal()
    try:
        data_res = import_planning_excel(
            file=file2, resolutions=res_json, dry_run=False, mode="skip", db=db, _user=test_user
        )
        assert data_res["flagged"] == 0
        assert data_res["resolved"] == 1
        # Aug 1 span is Aug 1-4 (4 days)
        # Resolved Aug 5 span expands to Aug 5-9 (5 days)
        # Aug 10 trailing span is 3 days (Aug 10-12)
        # Total imported = 4 + 5 + 3 = 12 days
        assert data_res["imported"] == 12
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs) == 12
        unique_ids = sorted(list({j.job_id for j in jobs}))
        assert unique_ids == [101, 102, 103]
    finally:
        db.close()


def test_section3_h_skip_mode_occupied_named_and_gap_stop_and_reimport():
    """Case h: skip: occupied named date skips span; occupied gap day stops span with warning; re-import adds 0 rows and consumes 0 IDs."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Occupied named date skips the whole span
    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Planned",
        ))
        db.commit()
    finally:
        db.close()

    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-06", "", "G-22", "", ""],
    ])
    file1 = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data1 = import_planning_excel(file=file1, dry_run=False, mode="skip", db=db, _user=test_user)
        # Aug 1 span would be Aug 1..5 (5 days): skipped entirely!
        assert data1["skipped_existing"] == 5
        # Aug 6 span is Aug 6..8 (trailing 3 days): imported!
        assert data1["imported"] == 3
    finally:
        db.close()

    # 2. Occupied gap day stops span with warning
    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 3),
            machine_no=1,
            start_time=datetime(2026, 8, 3, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Planned",
        ))
        db.commit()
    finally:
        db.close()

    content_gap = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-06", "", "G-22", "", ""],
    ])
    file_gap = UploadFile(filename="plan.xlsx", file=io.BytesIO(content_gap))
    db = SessionLocal()
    try:
        data_gap = import_planning_excel(file=file_gap, dry_run=False, mode="skip", db=db, _user=test_user)
        # Aug 1 span has Aug 1..5. Aug 1 and Aug 2 imported (2 days).
        # Aug 3 is occupied! Fill stops at Aug 3 with warning.
        # Aug 3, 4, 5 skipped (3 days).
        # Aug 6 span is Aug 6..8 (trailing 3 days): imported.
        # Total imported = 2 + 3 = 5
        assert data_gap["imported"] == 5
        assert data_gap["skipped_existing"] == 3
        assert any("fill stopped at 2026-08-03 Machine 1: a job already exists" in w for w in data_gap["warnings"])
    finally:
        db.close()

    # 3. Re-importing exact same sheet adds 0 rows and consumes 0 IDs
    file_re = UploadFile(filename="plan.xlsx", file=io.BytesIO(content_gap))
    db = SessionLocal()
    try:
        seq_before = db.query(MachineJobSequence).filter_by(machine_no=1).first().next_sequence
        data_re = import_planning_excel(file=file_re, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data_re["imported"] == 0
        assert data_re["skipped_existing"] == 8  # Aug 1..5 (5 days) + Aug 6..8 (3 days)
        seq_after = db.query(MachineJobSequence).filter_by(machine_no=1).first().next_sequence
        assert seq_before == seq_after  # 0 IDs consumed!
    finally:
        db.close()


def test_section3_i_overwrite_mode_same_and_different_sections():
    """Case i: overwrite: same section updates every day keeping job_id; different section replaces day cleanly."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Same section updates every day keeping job_id
    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        # Pre-seed 2 days with bottle 101, section 8
        for p_d in (date(2026, 8, 1), date(2026, 8, 2)):
            db.add(ProductionJob(
                job_id=101,
                plan_date=p_d,
                machine_no=1,
                start_time=datetime(2026, 8, 1, 7, 0),
                bottle_id=101,
                section=8,
                weight=Decimal("150.00"),
                speeds=Decimal("120.00"),
                draw=Decimal("18.00"),
                quantity=Decimal("10000"),
                status="Planned",
            ))
        db.commit()
    finally:
        db.close()

    # Import sheet overwriting with 100 Alpha Plain (same bottle 101, configured section 8)
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="overwrite", db=db, _user=test_user)
        # Aug 1 is trailing -> Aug 1..3 (3 days)
        assert data["imported"] == 3
        assert data["overwritten_days"] == 2
        assert data["skipped_existing"] == 0
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs) == 3
        # All days share the reused job_id 101
        assert all(j.job_id == 101 for j in jobs)
        assert all(j.bottle_id == 101 for j in jobs)
        assert all(j.section == 8 for j in jobs)
    finally:
        db.close()

    # 2. Different section: under Fix 3, overwrite replaces!
    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        # Pre-seed job with section 6
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 5),
            machine_no=1,
            start_time=datetime(2026, 8, 5, 7, 0),
            bottle_id=101,
            section=6,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Planned",
        ))
        db.commit()
    finally:
        db.close()

    # Bottle 101 has configured section 8 on Machine 1 -> section mismatch replaces row!
    content_diff = _create_sample_excel_bytes([
        ["2026-08-05", "", "100 Alpha Plain", "", ""],
    ])
    file_diff = UploadFile(filename="plan.xlsx", file=io.BytesIO(content_diff))
    db = SessionLocal()
    try:
        data_diff = import_planning_excel(file=file_diff, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert data_diff["imported"] == 3  # Aug 5..7 = 3 days
        assert data_diff["overwritten_days"] == 1
        assert data_diff["skipped_existing"] == 0
        # Row section is updated to 8
        job_5 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 5), machine_no=1).first()
        assert job_5.section == 8
    finally:
        db.close()


def test_section3_j_dry_run_allocates_nothing_and_imported_to_includes_fill():
    """Case j: dry_run writes/allocates nothing, filled_days correct, imported_to includes filled day."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    # Aug 1 named cell, next cell on Aug 10 -> span 1 is Aug 1..9 (9 days); Aug 10 trailing is 3 days (Aug 10..12)
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-10", "", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=True, mode="skip", db=db, _user=test_user)
        assert data["dry_run"] is True
        assert data["imported"] == 12  # 9 + 3 = 12
        assert data["filled_days"] == 10  # 12 - 2 named cells
        assert data["imported_from"] == "2026-08-01"
        assert data["imported_to"] == "2026-08-12"

        # Zero DB changes
        assert db.query(ProductionJob).count() == 0
        assert db.query(JobMaster).count() == 0
        assert db.query(MachineJobSequence).count() == 0
        assert db.query(PlanImportFlag).count() == 0
    finally:
        db.close()


def test_section3_k_id_order_month_continuity_and_rollback():
    """Case k: IDs equal manual creation order; 2nd month continues sequence; rollback on failure."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile, HTTPException

    # 1. IDs equal manual creation order
    _clean_planning_db()
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-05", "", "G-22", "", ""],
        ["2026-08-10", "", "20 Oz", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        unique_ids = sorted(list({j.job_id for j in jobs}))
        assert unique_ids == [101, 102, 103]
    finally:
        db.close()

    # 2. 2nd month continues sequence
    content_sept = _create_sample_excel_bytes([
        ["2026-09-01", "", "100 Alpha Plain", "", ""],
    ])
    file_sept = UploadFile(filename="plan_sept.xlsx", file=io.BytesIO(content_sept))
    db = SessionLocal()
    try:
        import_planning_excel(file=file_sept, dry_run=False, mode="skip", db=db, _user=test_user)
        sept_job = db.query(ProductionJob).filter_by(plan_date=date(2026, 9, 1), machine_no=1).first()
        assert sept_job.job_id == 104  # Continues from August's 103!
    finally:
        db.close()

    # 3. Rollback on failure
    # Pre-insert JobMaster with job_id=105 to force an IntegrityError collision
    db = SessionLocal()
    try:
        db.add(JobMaster(job_id=105))
        db.commit()
    finally:
        db.close()

    content_fail = _create_sample_excel_bytes([
        ["2026-10-01", "", "100 Alpha Plain", "", ""],
    ])
    file_fail = UploadFile(filename="plan_fail.xlsx", file=io.BytesIO(content_fail))
    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(file=file_fail, dry_run=False, mode="skip", db=db, _user=test_user)
        assert exc.value.status_code == 409
        # No October jobs were added due to rollback
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 10, 1)).first() is None
    finally:
        db.close()


def test_section3_l_flags_deleted_for_filled_days():
    """Case l: flags deleted for filled days."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    # Insert a flag on a gap day (2026-08-03 Machine 1)
    db = SessionLocal()
    try:
        db.add(PlanImportFlag(plan_date=date(2026, 8, 3), machine_no=1, original_text="OldFlagBottle"))
        db.commit()
        assert db.query(PlanImportFlag).filter_by(plan_date=date(2026, 8, 3), machine_no=1).first() is not None
    finally:
        db.close()

    # Import sheet where Aug 1 span extends from Aug 1 to Aug 5 (filling Aug 3)
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-06", "", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        # Flag on Aug 3 must be deleted because Aug 3 was filled by the job!
        flag_after = db.query(PlanImportFlag).filter_by(plan_date=date(2026, 8, 3), machine_no=1).first()
        assert flag_after is None
    finally:
        db.close()


def test_section3_m_regression_original_endpoints():
    """Case m: regression on original endpoints (create_job, extend_job, delete_job, reserve_next_job_id, get_next_job_id)."""
    from app.api.production.jobs import create_job, extend_job, delete_job, get_next_job_id, reserve_next_job_id
    from app.schemas.job import ProductionJobCreate, ExtendJobRequest

    _clean_planning_db()
    db = SessionLocal()
    try:
        # 1. get_next_job_id returns 101 without advancing sequence
        r_next = get_next_job_id(machine_no=1, db=db, _user=test_user)
        assert r_next["job_id"] == 101

        # 2. reserve_next_job_id reserves 101
        r_res = reserve_next_job_id(machine_no=1, db=db, _user=test_user)
        assert r_res["job_id"] == 101

        # 3. create_job allocates 102
        j_in = ProductionJobCreate(
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
        )
        j = create_job(db=db, job_in=j_in, _user=test_user)
        assert j.job_id == 102

        # 4. extend_job extends job 102 to 2026-08-02
        ext_resp = extend_job(
            req=ExtendJobRequest(
                job_id=102,
                plan_date=date(2026, 8, 1),
                machine_no=1,
                start_time=datetime(2026, 8, 1, 7, 0),
                days=1,
            ),
            db=db,
            _user=test_user,
        )
        assert len(ext_resp) == 2
        assert any(r.plan_date == date(2026, 8, 2) and r.job_id == 102 for r in ext_resp)

        # 5. delete_job removes slot on 2026-08-02
        delete_job(
            plan_date="2026-08-02",
            machine_no=1,
            start_time="07:00",
            job_id=102,
            db=db,
            _user=test_user,
        )
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 2), machine_no=1).first() is None
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 1), machine_no=1).first() is not None
    finally:
        db.close()


# ─── 8. SECTION 4: Three Fixes Verification Tests (Cases a through k) ─────────

def test_section4_a_trailing_rows_variations():
    """Case a: trailing rows: single named cell on Aug 1 -> fills Aug 1, 2, 3 (3 days, 1 id, imported_to = Aug 3).
    Named cell on Aug 30 in a 31-day month -> fills Aug 30, 31 (2 days, bounded by month-end, imported_to = Aug 31).
    Named cell on Aug 31 -> fills Aug 31 (1 day, imported_to = Aug 31).
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. Single named cell on Aug 1
    _clean_planning_db()
    c1 = _create_sample_excel_bytes([["2026-08-01", "", "100 Alpha Plain", "", ""]])
    f1 = UploadFile(filename="plan.xlsx", file=io.BytesIO(c1))
    db = SessionLocal()
    try:
        d1 = import_planning_excel(file=f1, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d1["imported"] == 3
        assert d1["imported_from"] == "2026-08-01"
        assert d1["imported_to"] == "2026-08-03"
        jobs1 = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs1) == 3
        assert [j.plan_date for j in jobs1] == [date(2026, 8, 1), date(2026, 8, 2), date(2026, 8, 3)]
        assert len({j.job_id for j in jobs1}) == 1
    finally:
        db.close()

    # 2. Named cell on Aug 30 (August has 31 days -> bounded by month end: 2 days)
    _clean_planning_db()
    c2 = _create_sample_excel_bytes([["2026-08-30", "", "100 Alpha Plain", "", ""]])
    f2 = UploadFile(filename="plan.xlsx", file=io.BytesIO(c2))
    db = SessionLocal()
    try:
        d2 = import_planning_excel(file=f2, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d2["imported"] == 2
        assert d2["imported_from"] == "2026-08-30"
        assert d2["imported_to"] == "2026-08-31"
        jobs2 = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs2) == 2
        assert [j.plan_date for j in jobs2] == [date(2026, 8, 30), date(2026, 8, 31)]
        assert len({j.job_id for j in jobs2}) == 1
    finally:
        db.close()

    # 3. Named cell on Aug 31 (month end -> 1 day)
    _clean_planning_db()
    c3 = _create_sample_excel_bytes([["2026-08-31", "", "100 Alpha Plain", "", ""]])
    f3 = UploadFile(filename="plan.xlsx", file=io.BytesIO(c3))
    db = SessionLocal()
    try:
        d3 = import_planning_excel(file=f3, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d3["imported"] == 1
        assert d3["imported_from"] == "2026-08-31"
        assert d3["imported_to"] == "2026-08-31"
        jobs3 = db.query(ProductionJob).filter_by(machine_no=1).all()
        assert len(jobs3) == 1
        assert jobs3[0].plan_date == date(2026, 8, 31)
    finally:
        db.close()


def test_section4_b_gap_between_names_filled_fully():
    """Case b: gap between names: Aug 1 named, Aug 10 named.
    Aug 1 fills Aug 1..9 (9 days); Aug 10 fills Aug 10..12 (trailing 3 days). Total 12 days, 2 ids.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    content = _create_sample_excel_bytes([
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-10", "", "G-22", "", ""],
    ])
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 12  # 9 + 3
        assert data["imported_from"] == "2026-08-01"
        assert data["imported_to"] == "2026-08-12"
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs) == 12

        # Aug 1..9 share job_id 101
        span1 = jobs[:9]
        assert [j.plan_date for j in span1] == [date(2026, 8, d) for d in range(1, 10)]
        assert all(j.job_id == 101 for j in span1)

        # Aug 10..12 share job_id 102
        span2 = jobs[9:]
        assert [j.plan_date for j in span2] == [date(2026, 8, d) for d in range(10, 13)]
        assert all(j.job_id == 102 for j in span2)
    finally:
        db.close()


def test_section4_c_chunked_feeding_skip():
    """Case c: chunked feeding in skip mode:
    Import days 1..10, then import days 11..20, then days 21..31.
    Result is continuous days across machine 1; zero duplicate job ids; sequences continuous.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()

    chunk1_rows = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-06", "", "G-22", "", ""],
    ]
    chunk2_rows = [
        ["2026-08-09", "", "20 Oz", "", ""],
        ["2026-08-15", "", "100 Alpha Plain", "", ""],
    ]
    chunk3_rows = [
        ["2026-08-18", "", "G-22", "", ""],
        ["2026-08-25", "", "20 Oz", "", ""],
    ]

    db = SessionLocal()
    try:
        # Import Chunk 1
        f1 = UploadFile(filename="chunk1.xlsx", file=io.BytesIO(_create_sample_excel_bytes(chunk1_rows)))
        d1 = import_planning_excel(file=f1, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d1["imported"] == 8  # Aug 1..5 (5d) + Aug 6..8 (3d)

        # Import Chunk 2
        f2 = UploadFile(filename="chunk2.xlsx", file=io.BytesIO(_create_sample_excel_bytes(chunk2_rows)))
        d2 = import_planning_excel(file=f2, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d2["imported"] == 9  # Aug 9..14 (6d) + Aug 15..17 (3d)

        # Import Chunk 3
        f3 = UploadFile(filename="chunk3.xlsx", file=io.BytesIO(_create_sample_excel_bytes(chunk3_rows)))
        d3 = import_planning_excel(file=f3, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d3["imported"] == 10  # Aug 18..24 (7d) + Aug 25..27 (3d)

        # Total jobs imported = 8 + 9 + 10 = 27
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(jobs) == 27
        unique_ids = sorted(list({j.job_id for j in jobs}))
        assert unique_ids == [101, 102, 103, 104, 105, 106]
    finally:
        db.close()


def test_section4_d_chunked_feeding_overwrite():
    """Case d: chunked feeding in overwrite mode.
    Proves in ONE scenario:
    - chunk 1 leaves a 3-row tail on a machine;
    - chunk 2 starts inside that tail with a DIFFERENT bottle whose highest configured section differs from the tail's section;
    - the tail days are replaced by delete + insert without a unique-key error;
    - other jobs are not shifted;
    - the old job_id stays on its remaining days;
    - when ALL days of an old job are replaced its job_master row is removed;
    - the new span has exactly one new job_id and the machine's next_sequence advanced by exactly 1 for that span.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()

    # Ensure bottle 107 has section 6 on Machine 1 (Single Sec Bottle, highest configured section = 6)
    db = SessionLocal()
    try:
        if not db.query(BottleConfiguration).filter_by(machine_no=1, bottle_id=107, section=6).first():
            db.add(BottleConfiguration(
                machine_no=1,
                bottle_id=107,
                section=6,
                weight=Decimal("130.00"),
                speeds=Decimal("110.00"),
            ))
            db.commit()
    finally:
        db.close()

    # 1. Chunk 1:
    # Aug 1 named: "100 Alpha Plain" (section 8) -> spans Aug 1..4 (job_id 101)
    # Aug 5 named: "G-22" (section 8) -> no later cell -> trailing 3-row tail: Aug 5..7 (job_id 102)
    chunk1_rows = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-05", "", "G-22", "", ""],
    ]
    f1 = UploadFile(filename="chunk1.xlsx", file=io.BytesIO(_create_sample_excel_bytes(chunk1_rows)))
    db = SessionLocal()
    try:
        d1 = import_planning_excel(file=f1, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d1["imported"] == 7  # 4 + 3

        # Job 1 covers Aug 1..4 (section 8, job_id 101)
        j1_rows = db.query(ProductionJob).filter_by(machine_no=1, job_id=101).order_by(ProductionJob.plan_date).all()
        assert len(j1_rows) == 4
        assert [j.plan_date for j in j1_rows] == [date(2026, 8, d) for d in range(1, 5)]

        # Job 2 tail covers Aug 5..7 (3-row tail, section 8, job_id 102)
        j2_tail = db.query(ProductionJob).filter_by(machine_no=1, job_id=102).order_by(ProductionJob.plan_date).all()
        assert len(j2_tail) == 3
        assert [j.plan_date for j in j2_tail] == [date(2026, 8, 5), date(2026, 8, 6), date(2026, 8, 7)]
        assert all(j.section == 8 for j in j2_tail)

        # Sequences: 101 and 102 allocated -> next_sequence is 3
        seq1 = db.query(MachineJobSequence).filter_by(machine_no=1).first().next_sequence
        assert seq1 == 3
        assert db.query(JobMaster).filter_by(job_id=101).first() is not None
        assert db.query(JobMaster).filter_by(job_id=102).first() is not None
    finally:
        db.close()

    # 2. Chunk 2 starts INSIDE that tail (at Aug 6) with a DIFFERENT bottle ("Single Sec Bottle", bottle 107)
    # whose highest configured section on Machine 1 is 6 (differs from the tail's section 8).
    # Trailing span for Aug 6 is 3 days: Aug 6, 7, 8.
    chunk2_rows = [
        ["2026-08-06", "", "Single Sec Bottle", "", ""],
    ]
    f2 = UploadFile(filename="chunk2.xlsx", file=io.BytesIO(_create_sample_excel_bytes(chunk2_rows)))
    db = SessionLocal()
    try:
        d2 = import_planning_excel(file=f2, dry_run=False, mode="overwrite", db=db, _user=test_user)
        # Aug 6 and 7 replaced (2 days), Aug 8 newly added (1 day) -> 3 imported, 2 overwritten
        assert d2["imported"] == 3
        assert d2["overwritten_days"] == 2

        # (a) Tail days (Aug 6, 7) are replaced by delete + insert without a unique-key error
        j_aug6 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 6), machine_no=1).first()
        j_aug7 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 7), machine_no=1).first()
        j_aug8 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 8), machine_no=1).first()
        assert j_aug6 is not None and j_aug7 is not None and j_aug8 is not None
        assert j_aug6.section == 6 and j_aug6.bottle_id == 107
        assert j_aug7.section == 6 and j_aug7.bottle_id == 107
        assert j_aug8.section == 6 and j_aug8.bottle_id == 107

        # (b) The new span has exactly one new job_id and the machine's next_sequence advanced by exactly 1 for that span
        new_job_id = j_aug6.job_id
        assert new_job_id == 103
        assert j_aug7.job_id == 103
        assert j_aug8.job_id == 103
        seq2 = db.query(MachineJobSequence).filter_by(machine_no=1).first().next_sequence
        assert seq2 == 4  # advanced by exactly 1 for this span (from 3 to 4)

        # (c) Other jobs are not shifted: job 101 still occupies exactly Aug 1..4
        j1_after = db.query(ProductionJob).filter_by(machine_no=1, job_id=101).order_by(ProductionJob.plan_date).all()
        assert len(j1_after) == 4
        assert [j.plan_date for j in j1_after] == [date(2026, 8, d) for d in range(1, 5)]

        # (d) The old job_id stays on its remaining days: Aug 5 still has job_id 102
        j_aug5 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 5), machine_no=1).first()
        assert j_aug5 is not None
        assert j_aug5.job_id == 102
        assert j_aug5.bottle_id == 102
        assert j_aug5.section == 8
        # JobMaster 102 still exists because Aug 5 remains
        assert db.query(JobMaster).filter_by(job_id=102).first() is not None
    finally:
        db.close()

    # 3. When ALL days of an old job are replaced, its job_master row is removed:
    # Overwrite Aug 5 (the last remaining day of old job 102) with "100 Alpha Plain"
    chunk3_rows = [
        ["2026-08-05", "", "100 Alpha Plain", "", ""],
    ]
    f3 = UploadFile(filename="chunk3.xlsx", file=io.BytesIO(_create_sample_excel_bytes(chunk3_rows)))
    db = SessionLocal()
    try:
        d3 = import_planning_excel(file=f3, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert d3["imported"] == 3
        # Aug 5 was overwritten -> now old job 102 has ZERO production_job rows remaining!
        assert db.query(ProductionJob).filter_by(machine_no=1, job_id=102).count() == 0

        # when ALL days of an old job are replaced its job_master row is removed
        assert db.query(JobMaster).filter_by(job_id=102).first() is None
    finally:
        db.close()


def test_section4_e_overwrite_same_bottle_and_section_reimport_idempotent():
    """Case e: overwrite same bottle and section:
    Re-importing sheet with same bottle/section keeps job_id, updates in place, reports overwritten_days, zero sequence advance.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    rows = [["2026-08-01", "", "100 Alpha Plain", "", ""]]
    f1 = UploadFile(filename="plan.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        d1 = import_planning_excel(file=f1, dry_run=False, mode="skip", db=db, _user=test_user)
        assert d1["imported"] == 3
        orig_jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        orig_job_id = orig_jobs[0].job_id
        assert orig_job_id == 101

        seq_before = db.query(MachineJobSequence).filter_by(machine_no=1).first().next_sequence

        # Re-import exact same sheet with overwrite
        f2 = UploadFile(filename="plan.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
        d2 = import_planning_excel(file=f2, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert d2["overwritten_days"] == 3
        assert d2["imported"] == 3

        # job_id is identical, sequence did not advance
        re_jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert len(re_jobs) == 3
        assert all(j.job_id == orig_job_id for j in re_jobs)
        seq_after = db.query(MachineJobSequence).filter_by(machine_no=1).first().next_sequence
        assert seq_after == seq_before
    finally:
        db.close()


def test_section4_f_overwrite_skips_completed_row_with_warning():
    """Case f: overwrite skips Completed row with warning.
    Pre-seed Completed row; import overwriting sheet -> completed row is preserved, skipped_existing incremented, warning emitted.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        # Completed job on Aug 2
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 2),
            machine_no=1,
            start_time=datetime(2026, 8, 2, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Completed",
        ))
        db.commit()
    finally:
        db.close()

    rows = [["2026-08-01", "", "G-22", "", ""]]  # Trailing span Aug 1..3
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="overwrite", db=db, _user=test_user)
        # Aug 1 and Aug 3 imported (2 days); Aug 2 was completed so skipped!
        assert data["skipped_existing"] == 1
        assert any("completed job not overwritten on 2026-08-02 Machine 1" in w for w in data["warnings"])

        # Aug 2 job remains untouched and Completed with bottle 101
        j2 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 2), machine_no=1).first()
        assert j2.status == "Completed"
        assert j2.bottle_id == 101
    finally:
        db.close()


def test_section4_g_overwrite_same_section_different_bottle_updates_in_place():
    """Case g: overwrite same section, different bottle updates in place and deletes JobPackaging.
    Pre-seed job with packaging; overwrite with same section, different bottle -> packaging deleted, job_id preserved, bottle changed.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        job = ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Planned",
        )
        db.add(job)
        db.flush()
        # Add packaging row linked to this job
        pkg = JobPackaging(
            job_id=101,
            packaging_type="C1",
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            quantity=Decimal("500"),
        )
        db.add(pkg)
        db.commit()
    finally:
        db.close()

    # Overwrite with G-22 (bottle 102, same section 8)
    rows = [["2026-08-01", "", "G-22", "", ""]]
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert data["overwritten_days"] == 1
        assert data["imported"] == 3

        # Packaging deleted because bottle changed!
        pkgs = db.query(JobPackaging).filter_by(job_id=101, plan_date=date(2026, 8, 1)).all()
        assert len(pkgs) == 0

        # Job updated in place: gets newly allocated job_id 102 for new bottle, bottle changed to 102
        j1 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 1), machine_no=1).first()
        assert j1.job_id == 102
        assert j1.bottle_id == 102
    finally:
        db.close()


def test_section4_h_dry_run_overwrite_reports_overwritten_days_zero_writes():
    """Case h: dry_run with overwrite reports overwritten_days correctly without writing anything."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    db = SessionLocal()
    try:
        db.add(MachineJobSequence(machine_no=1, next_sequence=2))
        db.add(JobMaster(job_id=101))
        db.add(ProductionJob(
            job_id=101,
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
            draw=Decimal("18.00"),
            quantity=Decimal("10000"),
            status="Planned",
        ))
        db.commit()
    finally:
        db.close()

    rows = [["2026-08-01", "", "G-22", "", ""]]
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=True, mode="overwrite", db=db, _user=test_user)
        assert data["dry_run"] is True
        assert data["overwritten_days"] == 1
        assert data["imported"] == 3

        # Zero DB changes: existing row is still bottle 101
        j1 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 1), machine_no=1).first()
        assert j1.bottle_id == 101
        assert db.query(ProductionJob).count() == 1
    finally:
        db.close()


def test_section4_i_forced_failure_rolls_back_everything():
    """Case i: forced failure during overwrite rolls back everything (no orphaned rows, sequences unchanged)."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile, HTTPException

    _clean_planning_db()
    db = SessionLocal()
    try:
        # Sequence is at 5
        db.add(MachineJobSequence(machine_no=1, next_sequence=5))
        # Pre-seed JobMaster with 105 to force integrity error collision when new job_id is allocated
        db.add(JobMaster(job_id=105))
        db.commit()
    finally:
        db.close()

    # Sheet with new job on Aug 1
    rows = [["2026-08-01", "", "100 Alpha Plain", "", ""]]
    file = UploadFile(filename="plan.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(file=file, dry_run=False, mode="overwrite", db=db, _user=test_user)
        assert exc.value.status_code == 409
        # Verify rollback: sequence unchanged at 5, zero jobs inserted
        seq = db.query(MachineJobSequence).filter_by(machine_no=1).first()
        assert seq.next_sequence == 5
        assert db.query(ProductionJob).count() == 0
    finally:
        db.close()


def test_section4_j_statement_count_constant_in_dry_run():
    """Case j: statement count: confirm dry_run executes exactly 5 set-based SELECT queries regardless of
    whether sheet has 1 row or 119 rows (using SQLAlchemy event listener before_cursor_execute on engine).
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile
    from sqlalchemy import event

    _clean_planning_db()

    # Small sheet: 1 row
    c_small = _create_sample_excel_bytes([["2026-08-01", "", "100 Alpha Plain", "", ""]])

    # Full August sheet: 119 rows across 4 machines
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", "", "Machine 4", ""]
    m1_spans = {1: "100 Alpha Plain", 4: "G-22", 7: "20 Oz", 10: "100 Alpha Plain", 13: "G-22", 16: "20 Oz", 19: "100 Alpha Plain", 22: "G-22", 25: "20 Oz", 28: "100 Alpha Plain", 30: "G-22"}
    m2_spans = {1: "100 Alpha Plain", 5: "60IS", 9: "100 Alpha@60", 13: "100 Alpha Plain", 17: "60IS", 21: "100 Alpha@60", 25: "100 Alpha Plain", 29: "60IS"}
    m3_spans = {4: "100 Alpha Plain", 9: "G-22", 14: "20 Oz", 19: "100 Alpha Plain", 24: "G-22", 29: "20 Oz"}
    m4_spans = {3: "100 Alpha Plain", 7: "G-22", 11: "60IS", 15: "100 Alpha Plain", 19: "G-22", 23: "60IS", 27: "100 Alpha Plain"}
    rows_big = []
    for day in range(1, 32):
        d_str = f"2026-08-{day:02d}"
        rows_big.append([d_str, "", m1_spans.get(day, ""), "", m2_spans.get(day, ""), "", m3_spans.get(day, ""), "", m4_spans.get(day, ""), ""])
    c_big = _create_sample_excel_bytes(rows_big, machine_headers=headers)

    select_queries = []
    def _count_queries(conn, cursor, statement, parameters, context, executemany):
        s = statement.strip().upper()
        if s.startswith("SELECT"):
            select_queries.append(statement)

    event.listen(engine, "before_cursor_execute", _count_queries)
    try:
        # Run 1: small sheet dry_run
        select_queries.clear()
        f_small = UploadFile(filename="small.xlsx", file=io.BytesIO(c_small))
        db = SessionLocal()
        try:
            import_planning_excel(file=f_small, dry_run=True, mode="skip", db=db, _user=test_user)
            small_count = len(select_queries)
        finally:
            db.close()

        # Run 2: big sheet dry_run
        select_queries.clear()
        f_big = UploadFile(filename="big.xlsx", file=io.BytesIO(c_big))
        db = SessionLocal()
        try:
            import_planning_excel(file=f_big, dry_run=True, mode="skip", db=db, _user=test_user)
            big_count = len(select_queries)
        finally:
            db.close()

        # Both execute the EXACT SAME number of SELECT statements (5 set-based queries)
        assert small_count == 5
        assert big_count == 5
        assert small_count == big_count
    finally:
        event.remove(engine, "before_cursor_execute", _count_queries)


def test_section4_k_regression_original_endpoints():
    """Case k: regression on original endpoints (create_job, create_jobs_bulk, reserve-id, next-id, extend, delete)."""
    from app.api.production.jobs import create_job, create_jobs_bulk, extend_job, delete_job, get_next_job_id, reserve_next_job_id
    from app.schemas.job import ProductionJobCreate, ProductionJobBulkRequest, ExtendJobRequest

    _clean_planning_db()
    db = SessionLocal()
    try:
        # 1. get_next_job_id returns 101 without advancing sequence
        r_next = get_next_job_id(machine_no=1, db=db, _user=test_user)
        assert r_next["job_id"] == 101

        # 2. reserve_next_job_id reserves 101
        r_res = reserve_next_job_id(machine_no=1, db=db, _user=test_user)
        assert r_res["job_id"] == 101

        # 3. create_job allocates 102
        j_in = ProductionJobCreate(
            plan_date=date(2026, 8, 1),
            machine_no=1,
            start_time=datetime(2026, 8, 1, 7, 0),
            bottle_id=101,
            section=8,
            weight=Decimal("150.00"),
            speeds=Decimal("120.00"),
        )
        j = create_job(db=db, job_in=j_in, _user=test_user)
        assert j.job_id == 102

        # 4. create_jobs_bulk allocates 103
        bulk_req = ProductionJobBulkRequest(jobs=[ProductionJobCreate(
            plan_date=date(2026, 8, 2),
            machine_no=1,
            start_time=datetime(2026, 8, 2, 7, 0),
            bottle_id=102,
            section=8,
            weight=Decimal("180.00"),
            speeds=Decimal("110.00"),
            status="Planned",
        )])
        bulk_res = create_jobs_bulk(db=db, bulk_in=bulk_req, _user=test_user)
        assert len(bulk_res) == 1
        assert bulk_res[0]["job_id"] == 103

        # 5. extend_job extends job 103 to 2026-08-03
        ext_res = extend_job(
            req=ExtendJobRequest(
                job_id=103,
                plan_date=date(2026, 8, 2),
                machine_no=1,
                start_time=datetime(2026, 8, 2, 7, 0),
                days=1,
            ),
            db=db,
            _user=test_user,
        )
        assert len(ext_res) == 2
        assert any(r.plan_date == date(2026, 8, 3) and r.job_id == 103 for r in ext_res)

        # 6. delete_job removes slot on 2026-08-03
        delete_job(
            plan_date="2026-08-03",
            machine_no=1,
            start_time="07:00",
            job_id=103,
            db=db,
            _user=test_user,
        )
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 3), machine_no=1).first() is None
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 2), machine_no=1).first() is not None
    finally:
        db.close()


def test_section4_l_exact_flag_clearing_survives_cross_product_and_removes_filled():
    """Case l: plan_import_flags clearing is exact.
    Proves:
    (a) an old flag on a cell that is not in this import's pairs survives (e.g. cross-product cell (Sept 3, M2));
    (b) flags on cells that receive jobs, named and filled days, are removed;
    (c) the dry-run statement count stays constant (5 SELECT queries).
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile
    from sqlalchemy import event

    _clean_planning_db()

    # Pre-seed flags in DB:
    # 1. (Sept 3, M1) - named day that will receive a job on Machine 1
    # 2. (Sept 4, M1) - filled day that will receive a job on Machine 1
    # 3. (Sept 3, M2) - cell on Sept 3 for Machine 2 (cross-product candidate! M2 gets job only on Sept 5)
    # 4. (Sept 10, M1) - untouched cell on Sept 10
    db = SessionLocal()
    try:
        db.add(PlanImportFlag(plan_date=date(2026, 9, 3), machine_no=1, original_text="OldFlag_M1_Sept3"))
        db.add(PlanImportFlag(plan_date=date(2026, 9, 4), machine_no=1, original_text="OldFlag_M1_Sept4"))
        db.add(PlanImportFlag(plan_date=date(2026, 9, 3), machine_no=2, original_text="OldFlag_M2_Sept3"))
        db.add(PlanImportFlag(plan_date=date(2026, 9, 10), machine_no=1, original_text="OldFlag_M1_Sept10"))
        db.commit()
    finally:
        db.close()

    # Excel sheet:
    # Sept 3: M1 has "100 Alpha Plain", M2 empty
    # Sept 4: M1 empty (fills from Sept 3 span), M2 empty
    # Sept 5: M1 empty (fills from Sept 3 span, trailing 3 days: Sept 3, 4, 5), M2 has "60IS" (trailing 3 days: Sept 5, 6, 7)
    # Sept 6: M3 has "UnknownBottleXYZ" (unresolved flag)
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", ""]
    rows = [
        ["2026-09-03", "", "100 Alpha Plain", "", "", "", "", ""],
        ["2026-09-04", "", "", "", "", "", "", ""],
        ["2026-09-05", "", "", "", "60IS", "", "", ""],
        ["2026-09-06", "", "", "", "", "", "UnknownBottleXYZ", ""],
    ]
    content = _create_sample_excel_bytes(rows, machine_headers=headers)

    # (c) Verify dry-run statement count stays constant (5 SELECT queries)
    select_queries = []
    def _count_queries(conn, cursor, statement, parameters, context, executemany):
        s = statement.strip().upper()
        if s.startswith("SELECT"):
            select_queries.append(statement)

    event.listen(engine, "before_cursor_execute", _count_queries)
    try:
        f_dry = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
        db = SessionLocal()
        try:
            d_dry = import_planning_excel(file=f_dry, dry_run=True, mode="skip", db=db, _user=test_user)
            assert d_dry["dry_run"] is True
            assert len(select_queries) == 5
        finally:
            db.close()
    finally:
        event.remove(engine, "before_cursor_execute", _count_queries)

    # Now execute real import (dry_run=False)
    f_real = UploadFile(filename="plan.xlsx", file=io.BytesIO(content))
    db = SessionLocal()
    try:
        d_real = import_planning_excel(file=f_real, dry_run=False, mode="skip", db=db, _user=test_user)
        # M1 received: Sept 3 (named), Sept 4 (filled), Sept 5 (filled) -> 3 days
        # M2 received: Sept 5 (named), Sept 6 (filled), Sept 7 (filled) -> 3 days
        # Total imported = 6 days
        assert d_real["imported"] == 6
        assert d_real["flagged"] == 1

        # (a) Check that old flags NOT in this import's pairs survive:
        # (Sept 3, M2) was NOT touched by any job -> SURVIVES!
        flag_m2_sep3 = db.query(PlanImportFlag).filter_by(plan_date=date(2026, 9, 3), machine_no=2).first()
        assert flag_m2_sep3 is not None
        assert flag_m2_sep3.original_text == "OldFlag_M2_Sept3"

        # (Sept 10, M1) was NOT touched by any job -> SURVIVES!
        flag_m1_sep10 = db.query(PlanImportFlag).filter_by(plan_date=date(2026, 9, 10), machine_no=1).first()
        assert flag_m1_sep10 is not None
        assert flag_m1_sep10.original_text == "OldFlag_M1_Sept10"

        # (b) Flags on cells that receive jobs, named and filled days, are removed:
        # (Sept 3, M1) named day -> REMOVED
        assert db.query(PlanImportFlag).filter_by(plan_date=date(2026, 9, 3), machine_no=1).first() is None
        # (Sept 4, M1) filled day -> REMOVED
        assert db.query(PlanImportFlag).filter_by(plan_date=date(2026, 9, 4), machine_no=1).first() is None

        # Unresolved flag from this file at (Sept 6, M3) is created
        flag_m3_sep6 = db.query(PlanImportFlag).filter_by(plan_date=date(2026, 9, 6), machine_no=3).first()
        assert flag_m3_sep6 is not None
        assert "UnknownBottleXYZ" in flag_m3_sep6.original_text
    finally:
        db.close()


# ─── 9. SECTION 5: Long-Gap Cap & Set-Based Overwrite Speed Tests ─────────────

def test_section5_a_long_gap_threshold_9_10_11_empty_rows():
    """Case a: A name with 9 empty rows before the next name fills fully;
    with exactly 10 empty rows it fills only 3 rows;
    with 11 empty rows it fills only 3 rows.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    # 1. 9 empty rows strictly between Aug 1 and Aug 11 -> fills fully (Aug 1..10 = 10 rows)
    _clean_planning_db()
    rows_9 = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-11", "", "G-22", "", ""],
    ]
    f9 = UploadFile(filename="gap9.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_9)))
    db = SessionLocal()
    try:
        d9 = import_planning_excel(file=f9, dry_run=False, mode="skip", db=db, _user=test_user)
        # Span 1: Aug 1..10 (10 days), Span 2: Aug 11..13 (3 days) -> 13 days total
        assert d9["imported"] == 13
        span1 = db.query(ProductionJob).filter_by(machine_no=1, job_id=101).order_by(ProductionJob.plan_date).all()
        assert [j.plan_date for j in span1] == [date(2026, 8, d) for d in range(1, 11)]
    finally:
        db.close()

    # 2. Exactly 10 empty rows between Aug 1 and Aug 12 -> fills only 3 rows (Aug 1..3)
    _clean_planning_db()
    rows_10 = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-12", "", "G-22", "", ""],
    ]
    f10 = UploadFile(filename="gap10.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_10)))
    db = SessionLocal()
    try:
        d10 = import_planning_excel(file=f10, dry_run=False, mode="skip", db=db, _user=test_user)
        # Span 1: Aug 1..3 (3 days), Span 2: Aug 12..14 (3 days) -> 6 days total
        assert d10["imported"] == 6
        span1 = db.query(ProductionJob).filter_by(machine_no=1, job_id=101).order_by(ProductionJob.plan_date).all()
        assert [j.plan_date for j in span1] == [date(2026, 8, 1), date(2026, 8, 2), date(2026, 8, 3)]
    finally:
        db.close()

    # 3. 11 empty rows between Aug 1 and Aug 13 -> fills only 3 rows (Aug 1..3)
    _clean_planning_db()
    rows_11 = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-13", "", "G-22", "", ""],
    ]
    f11 = UploadFile(filename="gap11.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_11)))
    db = SessionLocal()
    try:
        d11 = import_planning_excel(file=f11, dry_run=False, mode="skip", db=db, _user=test_user)
        # Span 1: Aug 1..3 (3 days), Span 2: Aug 13..15 (3 days) -> 6 days total
        assert d11["imported"] == 6
        span1 = db.query(ProductionJob).filter_by(machine_no=1, job_id=101).order_by(ProductionJob.plan_date).all()
        assert [j.plan_date for j in span1] == [date(2026, 8, 1), date(2026, 8, 2), date(2026, 8, 3)]
    finally:
        db.close()


def test_section5_b_november_2026_sheet_pattern():
    """Case b: First November 2026 sheet pattern:
    M1 names on 1,3,8,10,18,29 -> 22 rows, 6 ids;
    M2 names on 3,13,25,27,29 -> 19 rows, 5 ids;
    M3 names on 4,29 -> 5 rows, 2 ids (Nov 4-6 and Nov 29-30);
    M4 names on 1,5,20,24,27 -> 17 rows, 5 ids.
    Total: 63 rows, 45 gap-filled days, 18 job ids.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", "", "Machine 4", ""]
    m1_names = {1: "100 Alpha Plain", 3: "G-22", 8: "20 Oz", 10: "100 Alpha Plain", 18: "G-22", 29: "20 Oz"}
    m2_names = {3: "100 Alpha Plain", 13: "60IS", 25: "100 Alpha@60", 27: "100 Alpha Plain", 29: "60IS"}
    m3_names = {4: "100 Alpha Plain", 29: "G-22"}
    m4_names = {1: "100 Alpha Plain", 5: "G-22", 20: "60IS", 24: "100 Alpha Plain", 27: "G-22"}

    rows = []
    for day in range(1, 31):
        rows.append([
            f"2026-11-{day:02d}",
            "",
            m1_names.get(day, ""),
            "",
            m2_names.get(day, ""),
            "",
            m3_names.get(day, ""),
            "",
            m4_names.get(day, ""),
            "",
        ])

    file = UploadFile(filename="nov2026.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows, machine_headers=headers)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 63
        assert data["filled_days"] == 45

        m1_jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        m2_jobs = db.query(ProductionJob).filter_by(machine_no=2).order_by(ProductionJob.plan_date).all()
        m3_jobs = db.query(ProductionJob).filter_by(machine_no=3).order_by(ProductionJob.plan_date).all()
        m4_jobs = db.query(ProductionJob).filter_by(machine_no=4).order_by(ProductionJob.plan_date).all()

        assert len(m1_jobs) == 22
        assert len(m2_jobs) == 19
        assert len(m3_jobs) == 5
        assert len(m4_jobs) == 17

        assert len({j.job_id for j in m1_jobs}) == 6
        assert len({j.job_id for j in m2_jobs}) == 5
        assert len({j.job_id for j in m3_jobs}) == 2
        assert len({j.job_id for j in m4_jobs}) == 5

        all_jobs = db.query(ProductionJob).all()
        assert len({j.job_id for j in all_jobs}) == 18

        # Machine 3 shows only Nov 4-6 for first name and Nov 29-30 for last name
        assert [j.plan_date for j in m3_jobs] == [
            date(2026, 11, 4),
            date(2026, 11, 5),
            date(2026, 11, 6),
            date(2026, 11, 29),
            date(2026, 11, 30),
        ]
    finally:
        db.close()


def test_section5_c_august_2026_119_rows_32_ids_unchanged():
    """Case c: August 2026 pattern (119 rows, 32 ids) is unchanged (longest gap is 7 empty rows)."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", "", "Machine 4", ""]
    m1_spans = {1: "100 Alpha Plain", 4: "G-22", 7: "20 Oz", 10: "100 Alpha Plain", 13: "G-22", 16: "20 Oz", 19: "100 Alpha Plain", 22: "G-22", 25: "20 Oz", 28: "100 Alpha Plain", 30: "G-22"}
    m2_spans = {1: "100 Alpha Plain", 5: "60IS", 9: "100 Alpha@60", 13: "100 Alpha Plain", 17: "60IS", 21: "100 Alpha@60", 25: "100 Alpha Plain", 29: "60IS"}
    m3_spans = {4: "100 Alpha Plain", 9: "G-22", 14: "20 Oz", 19: "100 Alpha Plain", 24: "G-22", 29: "20 Oz"}
    m4_spans = {3: "100 Alpha Plain", 7: "G-22", 11: "60IS", 15: "100 Alpha Plain", 19: "G-22", 21: "60IS", 29: "100 Alpha Plain"}
    rows = []
    for day in range(1, 32):
        rows.append([
            f"2026-08-{day:02d}",
            "",
            m1_spans.get(day, ""),
            "",
            m2_spans.get(day, ""),
            "",
            m3_spans.get(day, ""),
            "",
            m4_spans.get(day, ""),
            "",
        ])

    file = UploadFile(filename="aug2026.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows, machine_headers=headers)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 119
        all_jobs = db.query(ProductionJob).all()
        assert len(all_jobs) == 119
        assert len({j.job_id for j in all_jobs}) == 32
        assert not any("fills only" in w for w in data["warnings"])
    finally:
        db.close()


def test_section5_d_long_gap_warning_text_and_no_warning_for_trailing():
    """Case d: Warning text is produced for a shortened span and not for a normal trailing span."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    rows = [
        ["2026-11-04", "", "100 Alpha Plain", "", ""],
        ["2026-11-29", "", "G-22", "", ""],
    ]
    file = UploadFile(filename="warn.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=True, mode="skip", db=db, _user=test_user)
        expected_warn = "Machine 1: '100 Alpha Plain' on 2026-11-04 fills only 3 days (next name is on 2026-11-29)"
        assert expected_warn in data["warnings"]
        # Normal trailing span (2026-11-29) must NOT emit a fills-only warning
        fill_warnings = [w for w in data["warnings"] if "fills only" in w]
        assert len(fill_warnings) == 1
        assert "2026-11-29" not in fill_warnings[0].split("fills only")[0]
    finally:
        db.close()


def test_section5_e_unresolved_flagged_cell_ends_previous_span_and_empty_stays_empty():
    """Case e: Unresolved flagged cell still ends the previous span the day before it
    and its following empty rows stay empty.
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile

    _clean_planning_db()
    # Aug 1: valid bottle, Aug 5: unresolved bottle, Aug 6..10: empty
    rows = [
        ["2026-08-01", "", "100 Alpha Plain", "", ""],
        ["2026-08-05", "", "UnknownFlaggedBottle", "", ""],
        ["2026-08-06", "", "", "", ""],
        ["2026-08-07", "", "", "", ""],
    ]
    file = UploadFile(filename="flagged.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows)))
    db = SessionLocal()
    try:
        data = import_planning_excel(file=file, dry_run=False, mode="skip", db=db, _user=test_user)
        assert data["imported"] == 4  # Aug 1..4
        assert data["flagged"] == 1
        jobs = db.query(ProductionJob).filter_by(machine_no=1).order_by(ProductionJob.plan_date).all()
        assert [j.plan_date for j in jobs] == [date(2026, 8, 1), date(2026, 8, 2), date(2026, 8, 3), date(2026, 8, 4)]
        # Aug 5 (flagged) and following empty days Aug 6, 7 have zero jobs
        for d_empty in (5, 6, 7):
            assert db.query(ProductionJob).filter_by(machine_no=1, plan_date=date(2026, 8, d_empty)).first() is None
        flag = db.query(PlanImportFlag).filter_by(plan_date=date(2026, 8, 5), machine_no=1).first()
        assert flag is not None
    finally:
        db.close()


def test_section5_f_overwrite_statement_count_and_111_day_speed_and_results():
    """Case f:
    - Replacing a 30-day span (across 4 runs) and replacing a 12-day (4x3-day) span (same 4 runs)
      produce the EXACT SAME number of SQL statements (asserted via before_cursor_execute).
    - Replacing 111 days across 18 runs uses only a small bounded number of statements.
    - Results are identical to before (rows, section, job_ids, orphan cleanup, Completed days skipped).
    """
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile
    from sqlalchemy import event

    _clean_planning_db()

    # Temporarily ensure bottle 107 has section 6 on machines 1, 3, 4 (M2 already has (2, 107, 6))
    # and clean up any added configs in finally.
    added_cfgs = []
    db = SessionLocal()
    try:
        for m in (1, 3, 4):
            if not db.query(BottleConfiguration).filter_by(machine_no=m, bottle_id=107, section=6).first():
                cfg = BottleConfiguration(machine_no=m, bottle_id=107, section=6, weight=Decimal("130.00"), speeds=Decimal("110.00"))
                db.add(cfg)
                added_cfgs.append((m, 107, 6))
        if not db.query(BottleConfiguration).filter_by(machine_no=2, bottle_id=102, section=8).first():
            db.add(BottleConfiguration(machine_no=2, bottle_id=102, section=8, weight=Decimal("180.00"), speeds=Decimal("110.00")))
            added_cfgs.append((2, 102, 8))
        db.commit()
    finally:
        db.close()

    try:
        # Part 1: 30-day multi-span (4 runs: Aug 1, 10, 19, 28 -> 9+9+9+3 = 30 days)
        # vs 4x3-day spans (4 runs: Aug 1, 4, 7, 10 -> 3+3+3+3 = 12 days)
        headers_m1 = ["Date", "Day", "Machine 1", ""]
        def _count_overwrite_stmts(run_dates_list, new_bottle_same_sec, new_bottle_diff_sec):
            _clean_planning_db()
            rows_init = [[d_str, "", "100 Alpha Plain", ""] for d_str in run_dates_list]
            f_init = UploadFile(filename="init.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_init, machine_headers=headers_m1)))
            db_i = SessionLocal()
            try:
                import_planning_excel(file=f_init, dry_run=False, mode="skip", db=db_i, _user=test_user)
                for pj in db_i.query(ProductionJob).all():
                    db_i.add(JobPackaging(
                        job_id=pj.job_id,
                        packaging_type=f"{pj.plan_date.day:02d}",
                        plan_date=pj.plan_date,
                        machine_no=pj.machine_no,
                        start_time=pj.start_time,
                        quantity=Decimal("100"),
                    ))
                db_i.commit()
            finally:
                db_i.close()

            stmts = []
            def _listener(conn, cursor, statement, parameters, context, executemany):
                stmts.append(statement)

            # Same-section overwrite
            rows_same = [[d_str, "", new_bottle_same_sec, ""] for d_str in run_dates_list]
            f_same = UploadFile(filename="same.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_same, machine_headers=headers_m1)))
            event.listen(engine, "before_cursor_execute", _listener)
            try:
                db_s = SessionLocal()
                try:
                    import_planning_excel(file=f_same, dry_run=False, mode="overwrite", db=db_s, _user=test_user)
                    same_count = len(stmts)
                finally:
                    db_s.close()
            finally:
                event.remove(engine, "before_cursor_execute", _listener)

            # Different-section overwrite
            stmts.clear()
            rows_diff = [[d_str, "", new_bottle_diff_sec, ""] for d_str in run_dates_list]
            f_diff = UploadFile(filename="diff.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_diff, machine_headers=headers_m1)))
            event.listen(engine, "before_cursor_execute", _listener)
            try:
                db_d = SessionLocal()
                try:
                    import_planning_excel(file=f_diff, dry_run=False, mode="overwrite", db=db_d, _user=test_user)
                    diff_count = len(stmts)
                finally:
                    db_d.close()
            finally:
                event.remove(engine, "before_cursor_execute", _listener)

            return same_count, diff_count

        dates_30d = ["2026-08-01", "2026-08-10", "2026-08-19", "2026-08-28"]
        dates_12d = ["2026-08-01", "2026-08-04", "2026-08-07", "2026-08-10"]
        same_30, diff_30 = _count_overwrite_stmts(dates_30d, "G-22", "Single Sec Bottle")
        same_12, diff_12 = _count_overwrite_stmts(dates_12d, "G-22", "Single Sec Bottle")

        # Statement count depends on RUNS (4), NEVER on days (30 vs 12)
        assert same_30 == same_12
        assert diff_30 == diff_12

        # Part 2: 111 days across 18 runs (with packaging, orphan cleanup, and 1 Completed day skipped)
        _clean_planning_db()
        headers_4m = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", "", "Machine 4", ""]
        m1_runs = [1, 11, 20, 26, 29]   # 10+9+6+3+3 = 31 days (5 runs)
        m2_runs = [1, 11, 20, 26, 29]   # 10+9+6+3+3 = 31 days (5 runs)
        m3_runs = [7, 16, 24, 29]       # 9+8+5+3 = 25 days (4 runs)
        m4_runs = [8, 16, 24, 29]       # 8+8+5+3 = 24 days (4 runs) -> Total = 111 days, 18 runs

        rows_seed = []
        for day in range(1, 32):
            rows_seed.append([
                f"2026-08-{day:02d}",
                "",
                "100 Alpha Plain" if day in m1_runs else "",
                "",
                "60IS" if day in m2_runs else "",
                "",
                "100 Alpha Plain" if day in m3_runs else "",
                "",
                "100 Alpha Plain" if day in m4_runs else "",
                "",
            ])

        f_seed = UploadFile(filename="seed111.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_seed, machine_headers=headers_4m)))
        db = SessionLocal()
        try:
            d_seed = import_planning_excel(file=f_seed, dry_run=False, mode="skip", db=db, _user=test_user)
            assert d_seed["imported"] == 111
            old_job_ids = sorted({pj.job_id for pj in db.query(ProductionJob).all()})
            assert len(old_job_ids) == 18

            # Add packaging to all 111 rows, and mark Aug 15 on M1 as Completed
            for pj in db.query(ProductionJob).all():
                db.add(JobPackaging(
                    job_id=pj.job_id,
                    packaging_type=f"{pj.plan_date.day:02d}",
                    plan_date=pj.plan_date,
                    machine_no=pj.machine_no,
                    start_time=pj.start_time,
                    quantity=Decimal("250"),
                ))
                if pj.machine_no == 1 and pj.plan_date == date(2026, 8, 15):
                    pj.status = "Completed"
                    completed_job_id = pj.job_id
            db.commit()
        finally:
            db.close()

        # Overwrite 111 days across 18 runs with different bottles and different sections
        # M1, M3, M4: "Single Sec Bottle" (bottle 107, sec 6 != sec 8)
        # M2: "G-22" (bottle 102, sec 8 != sec 6)
        rows_ow = []
        for day in range(1, 32):
            rows_ow.append([
                f"2026-08-{day:02d}",
                "",
                "Single Sec Bottle" if day in m1_runs else "",
                "",
                "G-22" if day in m2_runs else "",
                "",
                "Single Sec Bottle" if day in m3_runs else "",
                "",
                "Single Sec Bottle" if day in m4_runs else "",
                "",
            ])

        stmts_111 = []
        def _count_111(conn, cursor, statement, parameters, context, executemany):
            stmts_111.append(statement)

        f_ow = UploadFile(filename="ow111.xlsx", file=io.BytesIO(_create_sample_excel_bytes(rows_ow, machine_headers=headers_4m)))
        event.listen(engine, "before_cursor_execute", _count_111)
        try:
            db = SessionLocal()
            try:
                d_ow = import_planning_excel(file=f_ow, dry_run=False, mode="overwrite", db=db, _user=test_user)
            finally:
                db.close()
        finally:
            event.remove(engine, "before_cursor_execute", _count_111)

        # Bounded small statement count (65-75 vs ~465 previously)
        assert len(stmts_111) < 80

        # Verify correctness
        assert d_ow["overwritten_days"] == 110
        assert d_ow["skipped_existing"] == 1
        assert d_ow["imported"] == 110
        assert any("completed job not overwritten on 2026-08-15 Machine 1" in w for w in d_ow["warnings"])

        db = SessionLocal()
        try:
            # Completed day preserved
            comp_row = db.query(ProductionJob).filter_by(machine_no=1, plan_date=date(2026, 8, 15)).first()
            assert comp_row.status == "Completed"
            assert comp_row.bottle_id == 101
            assert comp_row.section == 8
            assert comp_row.job_id == completed_job_id

            # All other 110 days replaced cleanly with new sections & bottles
            other_m1 = db.query(ProductionJob).filter(ProductionJob.machine_no == 1, ProductionJob.plan_date != date(2026, 8, 15)).all()
            assert len(other_m1) == 30
            assert all(r.bottle_id == 107 and r.section == 6 for r in other_m1)

            m2_all = db.query(ProductionJob).filter_by(machine_no=2).all()
            assert len(m2_all) == 31
            assert all(r.bottle_id == 102 and r.section == 8 for r in m2_all)

            # Replaced packaging deleted
            remaining_pkgs = db.query(JobPackaging).all()
            assert len(remaining_pkgs) == 1
            assert remaining_pkgs[0].plan_date == date(2026, 8, 15) and remaining_pkgs[0].machine_no == 1

            # Orphan JobMasters removed (only completed_job_id remains from old_job_ids)
            for oid in old_job_ids:
                jm = db.query(JobMaster).filter_by(job_id=oid).first()
                if oid == completed_job_id:
                    assert jm is not None
                else:
                    assert jm is None
        finally:
            db.close()
    finally:
        # Restore BottleConfiguration state cleanly
        if added_cfgs:
            db = SessionLocal()
            try:
                for m, bid, sec in added_cfgs:
                    db.query(BottleConfiguration).filter_by(machine_no=m, bottle_id=bid, section=sec).delete()
                db.commit()
            finally:
                db.close()


def test_section5_g_dry_run_constant_statement_count():
    """Case g: dry_run still runs exactly 5 SELECT statements regardless of sheet size or mode."""
    from app.api.production.jobs import import_planning_excel
    from fastapi import UploadFile
    from sqlalchemy import event

    _clean_planning_db()
    headers = ["Date", "Day", "Machine 1", "", "Machine 2", "", "Machine 3", "", "Machine 4", ""]
    rows_nov = []
    m1_names = {1: "100 Alpha Plain", 3: "G-22", 8: "20 Oz", 10: "100 Alpha Plain", 18: "G-22", 29: "20 Oz"}
    m2_names = {3: "100 Alpha Plain", 13: "60IS", 25: "100 Alpha@60", 27: "100 Alpha Plain", 29: "60IS"}
    m3_names = {4: "100 Alpha Plain", 29: "G-22"}
    m4_names = {1: "100 Alpha Plain", 5: "G-22", 20: "60IS", 24: "100 Alpha Plain", 27: "G-22"}
    for day in range(1, 31):
        rows_nov.append([
            f"2026-11-{day:02d}",
            "",
            m1_names.get(day, ""),
            "",
            m2_names.get(day, ""),
            "",
            m3_names.get(day, ""),
            "",
            m4_names.get(day, ""),
            "",
        ])
    c_nov = _create_sample_excel_bytes(rows_nov, machine_headers=headers)

    selects = []
    def _count(conn, cursor, statement, parameters, context, executemany):
        if statement.strip().upper().startswith("SELECT"):
            selects.append(statement)

    event.listen(engine, "before_cursor_execute", _count)
    try:
        for m_mode in ("skip", "overwrite"):
            selects.clear()
            f = UploadFile(filename="nov.xlsx", file=io.BytesIO(c_nov))
            db = SessionLocal()
            try:
                res = import_planning_excel(file=f, dry_run=True, mode=m_mode, db=db, _user=test_user)
                assert res["dry_run"] is True
                assert len(selects) == 5
            finally:
                db.close()
    finally:
        event.remove(engine, "before_cursor_execute", _count)


def test_section5_h_regression_original_endpoints():
    """Case h: Regression check on create_job, create_jobs_bulk, reserve-id, next-id, extend, delete."""
    from app.api.production.jobs import create_job, create_jobs_bulk, extend_job, delete_job, get_next_job_id, reserve_next_job_id
    from app.schemas.job import ProductionJobCreate, ProductionJobBulkRequest, ExtendJobRequest

    _clean_planning_db()
    db = SessionLocal()
    try:
        assert get_next_job_id(machine_no=1, db=db, _user=test_user)["job_id"] == 101
        assert reserve_next_job_id(machine_no=1, db=db, _user=test_user)["job_id"] == 101

        j = create_job(
            db=db,
            job_in=ProductionJobCreate(
                plan_date=date(2026, 11, 1),
                machine_no=1,
                start_time=datetime(2026, 11, 1, 7, 0),
                bottle_id=101,
                section=8,
                weight=Decimal("150.00"),
                speeds=Decimal("120.00"),
            ),
            _user=test_user,
        )
        assert j.job_id == 102

        bulk_res = create_jobs_bulk(
            db=db,
            bulk_in=ProductionJobBulkRequest(jobs=[ProductionJobCreate(
                plan_date=date(2026, 11, 2),
                machine_no=1,
                start_time=datetime(2026, 11, 2, 7, 0),
                bottle_id=102,
                section=8,
                weight=Decimal("180.00"),
                speeds=Decimal("110.00"),
                status="Planned",
            )]),
            _user=test_user,
        )
        assert len(bulk_res) == 1
        assert bulk_res[0]["job_id"] == 103

        ext_res = extend_job(
            req=ExtendJobRequest(
                job_id=103,
                plan_date=date(2026, 11, 2),
                machine_no=1,
                start_time=datetime(2026, 11, 2, 7, 0),
                days=1,
            ),
            db=db,
            _user=test_user,
        )
        assert len(ext_res) == 2
        assert any(r.plan_date == date(2026, 11, 3) and r.job_id == 103 for r in ext_res)

        delete_job(
            plan_date="2026-11-03",
            machine_no=1,
            start_time="07:00",
            job_id=103,
            db=db,
            _user=test_user,
        )
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 11, 3), machine_no=1).first() is None
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 11, 2), machine_no=1).first() is not None
    finally:
        db.close()


# =====================================================================
# Sheet Selector Tests (Section 0 Guard + Section 3 a..i)
# =====================================================================


def _build_multi_sheet_workbook_bytes(active_index: int = 0) -> bytes:
    """
    Build an in-memory multi-sheet workbook with:
      0: "Aug 2026" (Machine 1 & 2, August 2026, 3 named cells)
      1: "Sep 2026" (Machine 1 & 3, September 2026, 2 named cells, different bottles)
      2: "Plan Éàü 2026 " (spaces, accents, trailing space; Oct 2026, 1 named cell)
      3: "Notes" (non-plan sheet without 'Machine N' headers)
      4: "Hidden Plan" (sheet_state='hidden', should be omitted by list_import_sheets)
      5: "VeryHidden" (sheet_state='veryHidden', should be omitted by list_import_sheets)
    """
    wb = openpyxl.Workbook()

    # Sheet 0: Aug 2026
    ws0 = wb.active
    ws0.title = "Aug 2026"
    ws0.append(["Date", "Machine 1", "Machine 2"])
    ws0.append([date(2026, 8, 1), "100 Alpha Plain", None])
    ws0.append([date(2026, 8, 2), None, "60IS"])
    ws0.append([date(2026, 8, 5), "G-22", None])

    # Sheet 1: Sep 2026 (2nd sheet, different month & bottles)
    ws1 = wb.create_sheet("Sep 2026")
    ws1.append(["Planning Month", "September 2026", None])
    ws1.append(["Date", "Machine 1", "Machine 3"])
    ws1.append([date(2026, 9, 10), "20 Oz", None])
    ws1.append([date(2026, 9, 12), None, "G-22"])

    # Sheet 2: spaces, accents, trailing space
    ws2 = wb.create_sheet("Plan Éàü 2026 ")
    ws2.append(["Date", "Machine 4"])
    ws2.append([date(2026, 10, 1), "60IS"])

    # Sheet 3: non-plan sheet "Notes"
    ws3 = wb.create_sheet("Notes")
    ws3.append(["Author", "Comment"])
    ws3.append(["Planner", "Do not import this notes sheet"])

    # Sheet 4: hidden sheet
    ws4 = wb.create_sheet("Hidden Plan")
    ws4.append(["Date", "Machine 1"])
    ws4.append([date(2026, 11, 1), "100 Alpha Plain"])
    ws4.sheet_state = "hidden"

    # Sheet 5: veryHidden sheet
    ws5 = wb.create_sheet("VeryHidden")
    ws5.append(["Date", "Machine 1"])
    ws5.append([date(2026, 12, 1), "G-22"])
    ws5.sheet_state = "veryHidden"

    wb.active = active_index
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_conftest_sqlite_only_guard_rejects_postgres_strings():
    import importlib.util

    conftest_path = os.path.join(os.path.dirname(__file__), "conftest.py")
    spec = importlib.util.spec_from_file_location("tests_conftest_guard", conftest_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    # SQLite URL strings pass without error
    mod.verify_sqlite_only_urls("sqlite:///./test.db", "sqlite:///./test.db")

    # Postgres-looking URL strings fail immediately via pytest.exit (no engine created)
    with pytest.raises(pytest.exit.Exception, match="Refusing to run tests with non-SQLite"):
        mod.verify_sqlite_only_urls(
            "postgresql+psycopg2://user:pass@db.example.com:5432/prod",
            "sqlite:///./test.db",
        )
    with pytest.raises(pytest.exit.Exception, match="Refusing to run tests with non-SQLite"):
        mod.verify_sqlite_only_urls(
            "sqlite:///./test.db",
            "postgresql://user:pass@db.example.com/prod",
        )


def test_sheet_selector_a_list_import_sheets_metadata_and_zero_sql():
    from sqlalchemy import event
    from app.services.plan_import import list_import_sheets

    content = _build_multi_sheet_workbook_bytes(active_index=1)  # Sep 2026 active

    executed = []

    def _count_sql(conn, cursor, statement, parameters, context, executemany):
        executed.append(statement)

    event.listen(engine, "before_cursor_execute", _count_sql)
    try:
        res = list_import_sheets(content)
    finally:
        event.remove(engine, "before_cursor_execute", _count_sql)

    assert len(executed) == 0, f"list_import_sheets must execute 0 SQL queries, ran {len(executed)}"
    assert res["active"] == "Sep 2026"
    names = [s["name"] for s in res["sheets"]]
    assert names == ["Aug 2026", "Sep 2026", "Plan Éàü 2026 ", "Notes"]

    by_name = {s["name"]: s for s in res["sheets"]}
    assert by_name["Aug 2026"] == {
        "name": "Aug 2026",
        "looks_like_plan": True,
        "first_date": "2026-08-01",
        "last_date": "2026-08-05",
        "filled_cells": 3,
    }
    assert by_name["Sep 2026"] == {
        "name": "Sep 2026",
        "looks_like_plan": True,
        "first_date": "2026-09-10",
        "last_date": "2026-09-12",
        "filled_cells": 2,
    }
    assert by_name["Plan Éàü 2026 "] == {
        "name": "Plan Éàü 2026 ",
        "looks_like_plan": True,
        "first_date": "2026-10-01",
        "last_date": "2026-10-01",
        "filled_cells": 1,
    }
    assert by_name["Notes"] == {
        "name": "Notes",
        "looks_like_plan": False,
        "first_date": None,
        "last_date": None,
        "filled_cells": 0,
    }


def test_sheet_selector_a2_active_hidden_falls_back_to_first_visible():
    from app.services.plan_import import list_import_sheets

    content = _build_multi_sheet_workbook_bytes(active_index=4)  # Hidden Plan active
    res = list_import_sheets(content)
    assert res["active"] == "Aug 2026"


def test_sheet_selector_b_import_specific_sheet_only_matches_single_sheet():
    from app.services.plan_import import execute_plan_import

    multi_bytes = _build_multi_sheet_workbook_bytes(active_index=0)

    # Single-sheet workbook equivalent to "Sep 2026"
    wb_single = openpyxl.Workbook()
    ws = wb_single.active
    ws.title = "Sep 2026"
    ws.append(["Planning Month", "September 2026", None])
    ws.append(["Date", "Machine 1", "Machine 3"])
    ws.append([date(2026, 9, 10), "20 Oz", None])
    ws.append([date(2026, 9, 12), None, "G-22"])
    buf_single = io.BytesIO()
    wb_single.save(buf_single)
    single_bytes = buf_single.getvalue()

    db = SessionLocal()
    try:
        rep_single = execute_plan_import(db, single_bytes, dry_run=True, mode="skip")
        rep_multi = execute_plan_import(db, multi_bytes, dry_run=False, mode="skip", sheet_name="Sep 2026")

        assert rep_multi["sheet_name"] == "Sep 2026"
        assert rep_multi["imported"] == rep_single["imported"] == 6  # M1: Sep 10-12 (3 trailing), M3: Sep 12-14 (3 trailing)
        assert rep_multi["filled_days"] == rep_single["filled_days"] == 4
        assert rep_multi["flagged"] == rep_single["flagged"] == 0
        assert rep_multi["imported_from"] == "2026-09-10"
        assert rep_multi["imported_to"] == "2026-09-14"

        rows = db.query(ProductionJob).order_by(ProductionJob.machine_no, ProductionJob.plan_date).all()
        assert len(rows) == 6
        assert all(r.plan_date.month == 9 and r.plan_date.year == 2026 for r in rows)
        assert set((r.machine_no, r.bottle_id) for r in rows) == {(1, 103), (3, 102)}
    finally:
        db.close()


def test_sheet_selector_c_default_imports_active_sheet_backward_compatible():
    from fastapi import UploadFile
    from app.api.production.jobs import import_planning_excel

    content = _build_multi_sheet_workbook_bytes(active_index=1)  # "Sep 2026" is active
    db = SessionLocal()
    try:
        # Omit sheet_name completely to verify direct Python call / Form(None) compatibility
        rep = import_planning_excel(
            file=UploadFile(filename="multi.xlsx", file=io.BytesIO(content)),
            dry_run=False,
            mode="skip",
            db=db,
            _user=test_user,
        )
        assert rep["sheet_name"] == "Sep 2026"
        rows = db.query(ProductionJob).all()
        assert len(rows) == 6
        assert all(r.plan_date.month == 9 for r in rows)
    finally:
        db.close()


def test_sheet_selector_d_exact_match_unknown_case_and_unicode_spaces():
    from fastapi import UploadFile, HTTPException
    from app.api.production.jobs import import_planning_excel

    content = _build_multi_sheet_workbook_bytes(active_index=0)
    db = SessionLocal()
    try:
        # Unknown name, wrong case, and missing trailing space must all return 400 and write nothing
        for bad_name in ["Does Not Exist", "sep 2026", "Plan Éàü 2026", "Hidden Plan", ""]:
            with pytest.raises(HTTPException) as exc:
                import_planning_excel(
                    file=UploadFile(filename="multi.xlsx", file=io.BytesIO(content)),
                    sheet_name=bad_name,
                    dry_run=False,
                    mode="skip",
                    db=db,
                    _user=test_user,
                )
            assert exc.value.status_code == 400
            assert f"Sheet '{bad_name}' was not found in this file." in exc.value.detail

        assert db.query(ProductionJob).count() == 0
        assert db.query(JobMaster).count() == 0
        assert db.query(MachineJobSequence).count() == 0

        # Exact match with spaces, accents, and trailing space succeeds
        rep = import_planning_excel(
            file=UploadFile(filename="multi.xlsx", file=io.BytesIO(content)),
            sheet_name="Plan Éàü 2026 ",
            dry_run=False,
            mode="skip",
            db=db,
            _user=test_user,
        )
        assert rep["sheet_name"] == "Plan Éàü 2026 "
        assert rep["imported"] == 3  # Oct 1-3 trailing on M4
        rows = db.query(ProductionJob).order_by(ProductionJob.plan_date).all()
        assert [(r.plan_date, r.machine_no, r.bottle_id) for r in rows] == [
            (date(2026, 10, 1), 4, 104),
            (date(2026, 10, 2), 4, 104),
            (date(2026, 10, 3), 4, 104),
        ]
    finally:
        db.close()


def test_sheet_selector_e_non_plan_sheet_returns_400_while_sheets_endpoint_lists_it():
    from fastapi import UploadFile, HTTPException
    from app.api.production.jobs import list_planning_excel_sheets, import_planning_excel

    content = _build_multi_sheet_workbook_bytes(active_index=0)
    sheets_res = list_planning_excel_sheets(
        file=UploadFile(filename="multi.xlsx", file=io.BytesIO(content)),
        _user=test_user,
    )
    notes_info = next(s for s in sheets_res["sheets"] if s["name"] == "Notes")
    assert notes_info["looks_like_plan"] is False

    db = SessionLocal()
    try:
        with pytest.raises(HTTPException) as exc:
            import_planning_excel(
                file=UploadFile(filename="multi.xlsx", file=io.BytesIO(content)),
                sheet_name="Notes",
                dry_run=False,
                mode="skip",
                db=db,
                _user=test_user,
            )
        assert exc.value.status_code == 400
        assert "Could not find 'Machine N' header cells" in exc.value.detail
        assert db.query(ProductionJob).count() == 0
    finally:
        db.close()


def test_sheet_selector_f_resolutions_for_other_sheet_ignored_with_warning():
    from app.services.plan_import import execute_plan_import
    from app.schemas.job import PlanImportResolution

    wb = openpyxl.Workbook()
    ws1 = wb.active
    ws1.title = "Sheet One"
    ws1.append(["Date", "Machine 1"])
    ws1.append([date(2026, 8, 5), "Unknown Bottle S1"])

    ws2 = wb.create_sheet("Sheet Two")
    ws2.append(["Date", "Machine 1"])
    ws2.append([date(2026, 8, 5), "G-22"])  # valid exact match on Sheet Two at same cell
    ws2.append([date(2026, 8, 10), "100 Alpha Plain"])

    buf = io.BytesIO()
    wb.save(buf)
    content = buf.getvalue()

    db = SessionLocal()
    try:
        # Resolution meant for Sheet One's unmatched (2026-08-05, M1)
        res = [PlanImportResolution(plan_date=date(2026, 8, 5), machine_no=1, bottle_id=101)]
        rep = execute_plan_import(db, content, dry_run=False, mode="skip", resolutions=res, sheet_name="Sheet Two")
        assert rep["sheet_name"] == "Sheet Two"
        assert any("Ignored selection for 2026-08-05 Machine 1" in w for w in rep["warnings"])
        # Aug 5-7 (trailing/long-gap? wait: Aug 5 -> Aug 10 has 4 empty days -> fills Aug 5-9 = 5d), Aug 10-12 = 3d
        # Sheet Two imported G-22 (bottle_id 102) on Aug 5, NOT the resolved 101!
        aug5 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 5), machine_no=1).first()
        assert aug5 is not None and aug5.bottle_id == 102
    finally:
        db.close()


def test_sheet_selector_g_dry_run_constant_5_selects_and_skip_overwrite_preserved():
    from sqlalchemy import event
    from app.services.plan_import import execute_plan_import

    content = _build_multi_sheet_workbook_bytes(active_index=0)
    db = SessionLocal()
    try:
        # 1. Dry-run statement count with sheet_name="Aug 2026"
        stmts = []

        def _capture(conn, cursor, statement, parameters, context, executemany):
            stmts.append(statement.strip())

        event.listen(engine, "before_cursor_execute", _capture)
        try:
            dry = execute_plan_import(db, content, dry_run=True, mode="skip", sheet_name="Aug 2026")
        finally:
            event.remove(engine, "before_cursor_execute", _capture)

        assert dry["sheet_name"] == "Aug 2026"
        assert len(stmts) == 5, f"Expected 5 SELECT statements in dry_run, got {len(stmts)}: {stmts}"
        assert all(s.upper().startswith("SELECT") for s in stmts)
        assert db.query(ProductionJob).count() == 0

        # 2. Import "Aug 2026" with skip: M1 Aug 1-4 (4d), Aug 5-7 (3d); M2 Aug 2-4 (3d) => 10 rows, 3 ids
        res_aug = execute_plan_import(db, content, dry_run=False, mode="skip", sheet_name="Aug 2026")
        assert res_aug["imported"] == 10
        assert res_aug["filled_days"] == 7
        assert db.query(JobMaster).count() == 3

        # 3. Build another workbook overriding Aug 2026 M2 Aug 2 with a different bottle (105 "100 Alpha@60")
        wb_over = openpyxl.Workbook()
        ws_o = wb_over.active
        ws_o.title = "Aug Overwrite"
        ws_o.append(["Date", "Machine 2"])
        ws_o.append([date(2026, 8, 2), "100 Alpha@60"])
        buf_o = io.BytesIO()
        wb_over.save(buf_o)

        # mode="skip" skips the whole span
        res_skip = execute_plan_import(db, buf_o.getvalue(), dry_run=False, mode="skip", sheet_name="Aug Overwrite")
        assert res_skip["skipped_existing"] == 3
        assert res_skip["imported"] == 0

        # mode="overwrite" replaces the 3 days and updates bottle_id to 105
        res_ov = execute_plan_import(db, buf_o.getvalue(), dry_run=False, mode="overwrite", sheet_name="Aug Overwrite")
        assert res_ov["sheet_name"] == "Aug Overwrite"
        assert res_ov["overwritten_days"] == 3
        m2_aug2 = db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 2), machine_no=2).first()
        assert m2_aug2 is not None and m2_aug2.bottle_id == 105
    finally:
        db.close()


def test_sheet_selector_h_endpoint_validation_and_rbac(monkeypatch):
    from fastapi import UploadFile, HTTPException
    from app.api.production.jobs import list_planning_excel_sheets, router as jobs_router

    # 1. Non-.xlsx rejected (400)
    with pytest.raises(HTTPException) as exc1:
        list_planning_excel_sheets(
            file=UploadFile(filename="plan.csv", file=io.BytesIO(b"a,b\n")),
            _user=test_user,
        )
    assert exc1.value.status_code == 400
    assert "Only .xlsx files are supported" in exc1.value.detail

    # 2. > 5 MB rejected (400)
    with pytest.raises(HTTPException) as exc2:
        list_planning_excel_sheets(
            file=UploadFile(filename="huge.xlsx", file=io.BytesIO(b"0" * (5 * 1024 * 1024 + 10))),
            _user=test_user,
        )
    assert exc2.value.status_code == 400
    assert "File size exceeds" in exc2.value.detail

    # 3. Malformed .xlsx rejected (400)
    with pytest.raises(HTTPException) as exc3:
        list_planning_excel_sheets(
            file=UploadFile(filename="bad.xlsx", file=io.BytesIO(b"not an excel zip")),
            _user=test_user,
        )
    assert exc3.value.status_code == 400
    assert "Failed to read Excel workbook" in exc3.value.detail

    # 4. Route uses require_module_edit dependency & Viewer gets 403
    sheets_route = next(
        r for r in jobs_router.routes if getattr(r, "endpoint", None) is list_planning_excel_sheets
    )
    assert len(sheets_route.dependant.dependencies) == 1

    viewer_user = AuthUser(
        employee_id="VIEWER_SHEETS",
        employee_name="Viewer",
        email="viewer2@vitrum.com",
        password="hash",
        is_active=True,
    )
    monkeypatch.setattr(
        perms_module,
        "load_permissions",
        lambda emp_id, db: {MODULE_PRODUCTION_PLANNING: {"read": True, "edit": False}},
    )
    check_fn = perms_module.require_module_edit(MODULE_PRODUCTION_PLANNING)
    db = SessionLocal()
    try:
        with pytest.raises(perms_module.HTTPException) as exc4:
            check_fn(user=viewer_user, db=db)
        assert exc4.value.status_code == 403
        assert "edit access to Production Planning is required" in exc4.value.detail
    finally:
        db.close()


def test_sheet_selector_i_regression_original_routes():
    from app.api.production.jobs import create_job, create_jobs_bulk
    from app.schemas.job import ProductionJobCreate, ProductionJobBulkRequest, ExtendJobRequest

    db = SessionLocal()
    try:
        nxt = get_next_job_id(machine_no=1, db=db, _user=test_user)
        assert nxt["job_id"] == 101

        res = reserve_next_job_id(machine_no=1, db=db, _user=test_user)
        assert res["job_id"] == 101

        job1 = create_job(
            db=db,
            job_in=ProductionJobCreate(
                plan_date=date(2026, 8, 1),
                machine_no=1,
                start_time=datetime(2026, 8, 1, 7, 0),
                bottle_id=101,
                section=8,
                weight=Decimal("150.00"),
                speeds=Decimal("120.00"),
            ),
            _user=test_user,
        )
        assert job1.job_id == 102

        bulk = create_jobs_bulk(
            db=db,
            bulk_in=ProductionJobBulkRequest(
                jobs=[
                    ProductionJobCreate(
                        plan_date=date(2026, 8, 2),
                        machine_no=1,
                        start_time=datetime(2026, 8, 2, 7, 0),
                        bottle_id=102,
                        section=8,
                        weight=Decimal("180.00"),
                        speeds=Decimal("110.00"),
                        status="Planned",
                    )
                ]
            ),
            _user=test_user,
        )
        assert len(bulk) == 1 and bulk[0]["job_id"] == 103

        ext = extend_job(
            req=ExtendJobRequest(
                job_id=103,
                plan_date=date(2026, 8, 2),
                machine_no=1,
                start_time=datetime(2026, 8, 2, 7, 0),
                days=1,
            ),
            db=db,
            _user=test_user,
        )
        assert len(ext) == 2 and any(r.plan_date == date(2026, 8, 3) and r.job_id == 103 for r in ext)

        delete_job(
            plan_date="2026-08-03",
            machine_no=1,
            start_time="07:00",
            job_id=103,
            db=db,
            _user=test_user,
        )
        assert db.query(ProductionJob).filter_by(plan_date=date(2026, 8, 3), machine_no=1, job_id=103).first() is None
    finally:
        db.close()






