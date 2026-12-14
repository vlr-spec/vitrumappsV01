"""Pytest session guard enforcing isolated SQLite-only database execution."""

import os
import sys
import tempfile

import pytest

_BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

# Guarantee DATABASE_URL points to a temporary SQLite file BEFORE any app module is imported.
_GUARD_DB_PATH = os.path.join(tempfile.gettempdir(), "vitrum_pytest_guard.db")
os.environ["DATABASE_URL"] = f"sqlite:///{_GUARD_DB_PATH}"


def verify_sqlite_only_urls(settings_url: str, engine_url: str) -> None:
    """Abort the pytest session if either URL is not SQLite."""
    s_norm = str(settings_url or "").strip().lower()
    e_norm = str(engine_url or "").strip().lower()
    if not s_norm.startswith("sqlite"):
        pytest.exit(
            f"ABORT: Refusing to run tests with non-SQLite settings.DATABASE_URL ({settings_url!r})",
            returncode=1,
        )
    if not e_norm.startswith("sqlite"):
        pytest.exit(
            f"ABORT: Refusing to run tests with non-SQLite app engine URL ({engine_url!r})",
            returncode=1,
        )


@pytest.fixture(scope="session", autouse=True)
def enforce_sqlite_only_session():
    """Session-scoped autouse guard ensuring settings and engine both use SQLite."""
    from app.core.config import settings
    from app.db.session import engine

    verify_sqlite_only_urls(settings.DATABASE_URL, str(engine.url))
    yield
