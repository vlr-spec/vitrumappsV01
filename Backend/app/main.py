# pyrefly: ignore [missing-import]
import logging
from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from sqlalchemy import inspect, text
from app.core.config import settings

# Import the router we just built!
from app.api.production import machines
from app.api.production import products
from app.api.production import jobs
from app.api.production import audit_logs
from app.api.production import holidays
from app.api.production import packaging
from app.api.production import quality_defects
from app.api.production import quality_daily
from app.api.production import quality_hourly_hotend
from app.api.production import repacking
from app.api.production import resorting
from app.api.production import packing_conversions
from app.api.production import returned_stock
from app.api.production import pdi
from app.api.production import inspection_alerts
from app.api import auth
from app.api import notifications
from app.api.auth import get_current_user

# Import Database tools
from app.db.session import engine
from app.db.base import Base

# We must import all models here so SQLAlchemy knows about them before creating tables
from app.models.user import User
from app.models.machine import MachineMaster
from app.models.product import BottleMaster, BottleConfiguration
from app.models.job import JobMaster, ProductionJob, JobPackaging, MachineJobSequence, PlanImportFlag
from app.models.audit_log import AuditLog
from app.models.holiday import HolidayMaster
from app.models.packaging import PackagingMaster
from app.models.quality import DefectMaster, HourlyProductionReport, ShiftMaster, ShiftAssignment, HourlyProduction, HourlyProductionDefect
from app.models.repacking import RepackingNumbering, RepackingSqcQcHold, RepackingEntry
from app.models.packing_conversion import PackingConversionHeader, PackingConversionLeg
from app.models.returned_stock import ReturnedStockHeader, ReturnedStockDefect
from app.models.pdi import PdiEntry
# Remove app-created notification/hourly models from Base.metadata.create_all
from app.models.auth import AuthBase

def _ensure_hourly_production_weight_efficiency_column() -> None:
    """Adds hourly_production.weight_efficiency to databases that predate the column."""
    schema = settings.hpr_schema
    table_name = "hourly_production"
    try:
        columns = {c["name"] for c in inspect(engine).get_columns(table_name, schema=schema or None)}
        if "weight_efficiency" in columns:
            return
    except Exception as exc:
        print(f"Warning: could not inspect {table_name} columns: {exc}")
        return

    target = f'"{schema}"."{table_name}"' if schema else table_name
    try:
        with engine.begin() as connection:
            connection.execute(text(f"ALTER TABLE {target} ADD COLUMN weight_efficiency NUMERIC(10, 2)"))
    except Exception as exc:
        print(f"Warning: could not add {table_name}.weight_efficiency column: {exc}")


def _ensure_hourly_production_split_group_column() -> None:
    """Adds hourly_production.split_group_id to databases that predate the column.

    Logical grouping identifier for manual-split time segments (see
    HourlyProduction.split_group_id). Nullable, never read by any calculation,
    so backfilling is unnecessary — pre-split rows simply stay NULL.
    """
    schema = settings.hpr_schema
    table_name = "hourly_production"
    try:
        columns = {c["name"] for c in inspect(engine).get_columns(table_name, schema=schema or None)}
        if "split_group_id" in columns:
            return
    except Exception as exc:
        print(f"Warning: could not inspect {table_name} columns: {exc}")
        return

    target = f'"{schema}"."{table_name}"' if schema else table_name
    try:
        with engine.begin() as connection:
            connection.execute(text(f"ALTER TABLE {target} ADD COLUMN split_group_id VARCHAR(40)"))
    except Exception as exc:
        print(f"Warning: could not add {table_name}.split_group_id column: {exc}")


def _ensure_hourly_production_is_locked_column() -> None:
    """Adds hourly_production.is_locked to databases that predate the column.

    Row lock (see HourlyProduction.is_locked): BOOLEAN NOT NULL DEFAULT FALSE,
    so every pre-existing row is born unlocked and the write APIs can read the
    flag without a NULL check. ALTER is a no-op when the column is already
    there, and any failure is reported and swallowed so a database user
    without ALTER rights can still boot the API exactly as before.
    """
    schema = settings.hpr_schema
    table_name = "hourly_production"
    try:
        columns = {c["name"] for c in inspect(engine).get_columns(table_name, schema=schema or None)}
        if "is_locked" in columns:
            return
    except Exception as exc:
        print(f"Warning: could not inspect {table_name} columns: {exc}")
        return

    target = f'"{schema}"."{table_name}"' if schema else table_name
    try:
        with engine.begin() as connection:
            connection.execute(text(f"ALTER TABLE {target} ADD COLUMN is_locked BOOLEAN NOT NULL DEFAULT FALSE"))
    except Exception as exc:
        print(f"Warning: could not add {table_name}.is_locked column: {exc}")


def _ensure_hourly_production_type2_packing_columns() -> None:
    """Adds the independent TYPE 2/3 packing columns when the database predates them.

    TYPE 1 keeps using packing_category / packing_size / cartons unchanged. The
    TYPE 2 and TYPE 3 columns are nullable and are only read/written by the
    Hourly Production Report, so pre-existing rows simply have no entry.
    """
    schema = settings.hpr_schema
    table_name = "hourly_production"
    additions = {
        "packing_category_2": "VARCHAR(100)",
        "packing_size_2": "INTEGER",
        "cartons_2": "INTEGER",
        "packing_category_3": "VARCHAR(100)",
        "packing_size_3": "INTEGER",
        "cartons_3": "INTEGER",
    }
    try:
        columns = {c["name"] for c in inspect(engine).get_columns(table_name, schema=schema or None)}
    except Exception as exc:
        print(f"Warning: could not inspect {table_name} columns: {exc}")
        return

    missing = {name: ddl for name, ddl in additions.items() if name not in columns}
    if not missing:
        return

    target = f'"{schema}"."{table_name}"' if schema else table_name
    try:
        with engine.begin() as connection:
            for name, ddl in missing.items():
                connection.execute(text(f"ALTER TABLE {target} ADD COLUMN {name} {ddl}"))
    except Exception as exc:
        print(f"Warning: could not add TYPE 2 packing columns to {table_name}: {exc}")


def initialize_database() -> None:
    if settings.production_schema:
        with engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA IF NOT EXISTS "{settings.production_schema}"'))
    if settings.hpr_schema:
        with engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA IF NOT EXISTS "{settings.hpr_schema}"'))
    if settings.sqc_schema:
        with engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA IF NOT EXISTS "{settings.sqc_schema}"'))
    Base.metadata.create_all(bind=engine)
    _ensure_hourly_production_weight_efficiency_column()
    _ensure_hourly_production_split_group_column()
    _ensure_hourly_production_is_locked_column()
    _ensure_hourly_production_type2_packing_columns()
    # Safe no-op against the production Postgres (auth tables already exist);
    # creates a local sqlite fallback so local development still works.
    AuthBase.metadata.create_all(bind=engine)

app = FastAPI(
    title="VitrumGlass Manufacturing API",
    description="Backend for production tracking, yield calculations, and RBAC.",
    version="1.0.0"
)


class _StreamSafeGZipMiddleware:
    """Compress JSON/API payloads while leaving SSE ``/stream`` responses unbuffered."""

    def __init__(self, app_asgi, minimum_size: int = 512):
        self.app_asgi = app_asgi
        self.gzip_app = GZipMiddleware(app_asgi, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            path = scope.get("path", "")
            headers = dict(scope.get("headers") or [])
            accept = headers.get(b"accept", b"").decode("latin1").lower()
            if path.endswith("/stream") or "text/event-stream" in accept:
                await self.app_asgi(scope, receive, send)
                return
        await self.gzip_app(scope, receive, send)


# 2. Add CORS Middleware to whitelist the Frontend!
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,  # Configurable via CORS_ORIGINS env var
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(_StreamSafeGZipMiddleware, minimum_size=512)

# This plugs the modules into the main application with the correct /api/production prefix
app.include_router(machines.router, prefix="/api/production", dependencies=[Depends(get_current_user)])
app.include_router(products.router, prefix="/api/production", dependencies=[Depends(get_current_user)])
app.include_router(jobs.router, prefix="/api/production", dependencies=[Depends(get_current_user)])
app.include_router(audit_logs.router, prefix="/api/production", dependencies=[Depends(get_current_user)])
app.include_router(holidays.router, prefix="/api/production", dependencies=[Depends(get_current_user)])
app.include_router(packaging.router, prefix="/api/production", dependencies=[Depends(get_current_user)])
app.include_router(quality_defects.router, prefix="/api/production/quality/defects", dependencies=[Depends(get_current_user)])
app.include_router(quality_daily.router, prefix="/api/production/quality/daily", dependencies=[Depends(get_current_user)])
app.include_router(quality_hourly_hotend.router, prefix="/api/quality/hourly-hotend", dependencies=[Depends(get_current_user)])
app.include_router(repacking.router, prefix="/api/production/repacking", dependencies=[Depends(get_current_user)])
app.include_router(resorting.router, prefix="/api/production/repacking", dependencies=[Depends(get_current_user)])
app.include_router(packing_conversions.router, prefix="/api/production/repacking", dependencies=[Depends(get_current_user)])
app.include_router(returned_stock.router, prefix="/api/production/repacking", dependencies=[Depends(get_current_user)])
app.include_router(pdi.router, prefix="/api/production/repacking", dependencies=[Depends(get_current_user)])
app.include_router(inspection_alerts.router, prefix="/api/inspection", dependencies=[Depends(get_current_user)])
app.include_router(notifications.router)
app.include_router(auth.router)


def _configure_app_logging() -> logging.Logger:
    app_logger = logging.getLogger("app")
    if not app_logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(levelname)s:%(name)s: %(message)s"))
        app_logger.addHandler(handler)
    app_logger.setLevel(logging.INFO)
    app_logger.propagate = False
    return app_logger


@app.on_event("startup")
def on_startup() -> None:
    app_logger = _configure_app_logging()
    u = engine.url
    app_logger.info(
        "[DB] driver=%s host=%s port=%s database=%s",
        u.drivername,
        u.host or "-",
        u.port or "-",
        u.database or "-",
    )
    initialize_database()

@app.get("/health")
def health_check():
    return {"status": "healthy", "service": "vitrumglass-api"}
