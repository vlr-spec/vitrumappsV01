# pyrefly: ignore [missing-import]
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    DATABASE_URL: str = "sqlite:///./vitrumglass.db"

    # Idle window before an untouched session is discarded. The application
    # deliberately does NOT log a user out while they are working: a session is
    # renewed on every authenticated request (see app/api/auth.py), so an
    # operator stays signed in for as long as they keep using the app and is
    # only signed out manually. This long default exists purely so abandoned
    # browser tabs do not accumulate valid tokens forever.
    SESSION_IDLE_TIMEOUT_DAYS: int = 30

    # Web Push (VAPID) settings for Hot & Cold defect alerts
    VAPID_PUBLIC_KEY: str = ""
    VAPID_PRIVATE_KEY: str = ""
    VAPID_SUBJECT: str = "mailto:alerts@vitrumglass.local"

    # Temporary fixed alert group (comma-separated employee IDs or emails).
    # Leave blank to fall back to active rows in hpr.alert_recipients.
    DEFECT_ALERT_GROUP: str = ""

    # Comma-separated CORS origins (or "*" for open dev access).
    # Example: CORS_ORIGINS=http://localhost:3001,http://localhost:3000
    CORS_ORIGINS: str = "*"

    # TEMP-TEST: Set ENABLE_NOTIFICATION_TEST=true only while verifying push delivery on mobile.
    ENABLE_NOTIFICATION_TEST: bool = False

    # Master switch for Web Push / defect & job-change notification dispatch.
    # OFF by default while notifications and app-created notification tables are paused.
    ENABLE_PUSH_NOTIFICATIONS: bool = False

    # Hotend shift_reports staff policy (hotend.shift_reports has 4 NOT NULL staff FKs).
    # When REQUIRE_ALL_STAFF is False, missing staff roles may use UNASSIGNED_EMPLOYEE_ID
    # only if that employee_id already exists in hpr.employee_master.
    REQUIRE_ALL_STAFF: bool = False
    UNASSIGNED_EMPLOYEE_ID: str = ""

    model_config = SettingsConfigDict(env_file=(".env", "Backend/.env"), extra="ignore")

    @property
    def cors_origins_list(self) -> list[str]:
        raw = (self.CORS_ORIGINS or "").strip()
        if not raw or raw == "*":
            return ["*"]
        origins = [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]
        return origins or ["*"]

    @property
    def normalized_database_url(self) -> str:
        if self.DATABASE_URL.startswith("postgres://"):
            return self.DATABASE_URL.replace("postgres://", "postgresql://", 1)
        return self.DATABASE_URL

    @property
    def is_sqlite(self) -> bool:
        return self.normalized_database_url.startswith("sqlite")

    @property
    def production_schema(self) -> str | None:
        return None if self.is_sqlite else "production"

    @property
    def hpr_schema(self) -> str | None:
        return None if self.is_sqlite else "hpr"

    @property
    def auth_schema(self) -> str | None:
        return None if self.is_sqlite else "auth"

    @property
    def sqc_schema(self) -> str | None:
        return None if self.is_sqlite else "sqc"

    @property
    def hotend_schema(self) -> str | None:
        return None if self.is_sqlite else "hotend"


settings = Settings()
