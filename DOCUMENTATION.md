# Vitrum Glass Production Planning ERP — Technical Documentation

## Table of Contents
- [1. Overview](#1-overview)
- [2. Architecture & Deployment](#2-architecture--deployment)
- [3. Setup & Run](#3-setup--run)
- [4. Configuration](#4-configuration)
- [5. Database Schema](#5-database-schema)
- [6. API Reference & Conventions](#6-api-reference--conventions)
- [7. Authentication, Roles & Security](#7-authentication-roles--security)
- [8. Frontend Structure](#8-frontend-structure)
- [9. Testing & CI](#9-testing--ci)
- [10. Troubleshooting](#10-troubleshooting)
- [11. Known Issues](#11-known-issues)
- [Changelog](#changelog)

---

## 1. Overview
The Vitrum Glass application is an enterprise production-planning ERP specialized for glass container manufacturing plants. The platform coordinates manufacturing runs across multi-section production lines, manages bottle and machine technical specifications, tracks hourly quality and defect inspections, and provides dynamic role-based access control (RBAC).

### Core Capabilities
- **Executive Performance Dashboard**: Real-time KPI summaries (actual vs planned production, gross tonnage draw, weight efficiency % WT EFF, pieces efficiency %, variance), interactive multi-machine bar charts, machine draw breakdown, hourly timelines, and print-isolated reporting views.
- **Production Schedule Planning**: Multi-machine calendar scheduling, forward-cascading schedule adjustments, automatic changeover calculation, cumulative good bottle projections, batch persistence with optimistic concurrency, and an **Excel Production Plan Import** workflow (`ImportPlanModal.tsx`, `POST /api/production/jobs/import/`) with dry-run validation, fuzzy bottle matching, interactive cell resolution, automatic gap-filling with trailing/long-gap capping (`TRAILING_SPAN_DAYS = 3`, `LONG_GAP_EMPTY_ROWS = 10`), fast set-based overwrite mode, and inline red grid highlighting for unresolved cells (`plan_import_flags`).
- **Master Data Management**: Machine master configurations (Machines 1–4, Double/Triple Gob, maximum sections), bottle master specifications (catalog names, shared bottle weights, parent–child mappings via `ParentChildBottlePanel`), machine-specific section speed calibrations, packaging master specifications (`packaging_master` codes and descriptions), and factory holiday management.
- **Quality Control (HPR) & Hot/Cold End Inspection**: Hourly inspection registers, dynamic open-category defect logging via `defectCategories.ts` (Critical, Major, Minor, Other, and future master categories), weight distribution tracking (Front, Middle, Rear, Average), Weight Efficiency (% WT EFF), triple packaging configuration (TYPE 1, TYPE 2, and independent echo/persist TYPE 3: Pack Type, Pack Size, Cartons), and shift assignment logging. Supports per-shift Lehr Out Time tracking (0–119 minutes) with shift-lock protection, cross-shift/cross-midnight timeline carry-in, pre-9 AM carry-in split row insertion, continuous dual timelines (Production Timeline vs Packing Timeline) with header visibility toggle (`showProductionTimeline`), zero-schema timestamp duration encoding, uncapped actual efficiency reporting, day totals (SQC/QC Hold/NUM), multi-page landscape PDF and 4-sheet Excel exports, Monthly Draw month selector & export, plus the **Hot & Cold Inspection** screen (`ColdandHotEndInspectionReport`, `MachineView`) for cavity/GOB defect visualization.
- **Resorting & Re-Packing ERP Module (`ResortingModule` & `numbering-SQC-QC-Hold`)**: Dedicated re-sorting, inspection, and stock reconciliation registers backed by schema `sqc`: **Numbering**, **SQC / QC HOLD**, **Resorting Logs** (multi-day carry-forward logs for `sqc`, `qc`, `numbering`), **Repacking Entries** (`repacking_entries`), **PDI** (`pdi`), **Packing Conversions** (header + ordered waterfall conversion legs), and **Returned Stock / RFC** (`returned_stock_headers`, `returned_stock_defects`), alongside integrated QA-F-10, Numbering, and Disposal of Non-Conformity report exports and print layouts. Replaces the earlier standalone `ProductionReportModule` shell and is governed by `Quality Control` permissions via `SCREEN_MODULE_ALIASES`.
- **Reporting & Exporting**: Branded executive export generation for daily schedules, bottle catalogs, and inspection records to Excel and PDF formats. Includes Machine Wise Production and Efficiency reports (`QualityReport`), Multi-Machine Performance Reports (`AllMachineReport`), and Daily Speed & Weight / Monthly Draw reports (`DailyMcSpeedWeightReport`) with timeline-accurate runtime and efficiency calculations, job-scoped remark isolation, minute-granular period start tracking, and interactive total row visibility toggling.
- **Dynamic Access Control**: Database-backed permissions governing read and edit capabilities per employee across functional modules.

### Tech Stack
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS, Recharts, Lucide icons, ExcelJS, jsPDF.
- **Backend**: FastAPI, SQLAlchemy 2.0, Pydantic v2, Uvicorn.
- **Database**: PostgreSQL (production on AWS RDS / Render) with multi-schema partitioning (`production`, `auth`, `hpr`, `sqc`); SQLite fallback for local development and CI unit tests.

### Project History
For the complete dated log of all historical changes, architectural decisions, and bug fixes, refer to [CHANGELOG.md](file:///d:/V10/production-planningV05/CHANGELOG.md).

---

## 2. Architecture & Deployment

The application runs as a decoupled single-page application (SPA) communicating over HTTPS with a RESTful backend API.

```
+------------------------------------+           +------------------------------------+
|          Frontend Client           |           |          Backend Service           |
|  GitHub Pages (Static SPA)         |  HTTPS    |  Render Web Service (Linux Docker) |
|  React 19 + TypeScript + Vite      | --------> |  FastAPI + Uvicorn                 |
|  Environment: VITE_API_URL         |  Bearer   |  Port: 8000                        |
+------------------------------------+           +------------------------------------+
                                                                    |
                                                                    | psycopg3 (SSL)
                                                                    v
                                                 +------------------------------------+
                                                 |         PostgreSQL Database        |
                                                 |  AWS RDS / Managed Postgres        |
                                                 |  Schemas: production, auth, hpr    |
                                                 +------------------------------------+
```

### Hosting Environments
1. **Frontend Hosting (GitHub Pages)**
   - Deployed continuously via GitHub Actions (`.github/workflows/deploy.yml`) on pushes to `main`.
   - Static assets are compiled with `bun run build` and published to the `gh-pages` branch.
   - The backend API target is injected at build time via the repository variable `VITE_API_URL`.
2. **Backend Hosting (Render)**
   - Deployed as a Docker container using `Backend/Dockerfile`.
   - Runs `uvicorn app.main:app --host 0.0.0.0 --port 8000`.
   - Connects to managed PostgreSQL using the `DATABASE_URL` environment variable.
3. **Database Architecture**
   - Live PostgreSQL instances utilize four distinct schemas:
     - `production`: Manufacturing schedule jobs, machines, bottles, configurations, holidays, Excel import flags (`plan_import_flags`), and audit logs.
     - `auth`: User authentication records, module catalog, and employee permissions.
     - `hpr`: Hourly production reports, shift assignments, packaging master, employee master, defect master, and quality inspection metrics.
     - `sqc`: Statistical Quality Control, repacking registers (`repacking_numbering`, `repacking_sqc_qc_hold`, `repacking_entries`), PDI (`pdi`), packing conversions (`packing_conversion_headers`, `packing_conversion_legs`), returned stock (`returned_stock_headers`, `returned_stock_defects`), and multi-day resorting logs (`sqc_resorting_logs`, `qc_hold_resorting_logs`, `numbering_resorting_logs`).

---

## 3. Setup & Run

### Prerequisites
- Node.js (v20+) or Bun (v1.1+)
- Python 3.11 or 3.12
- Git

### Option A: Local Development (Separate Services)

#### 1. Backend Service
```bash
cd Backend
python -m venv venv
# On Windows:
.\venv\Scripts\activate
# On Linux/macOS:
source venv/bin/activate

pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```
*By default, the backend connects to a local SQLite database at `Backend/vitrumglass.db`.*

#### 2. Frontend Client
```bash
# From repository root:
bun install
# Or: npm install

# Start local Vite development server:
bun run dev
# Or: npm run dev
```
*The development server opens on `http://localhost:5173`. Set `VITE_API_URL=http://localhost:8000` in a `.env.local` file if connecting to an alternate backend.*

### Option B: Docker Compose
Run the entire stack locally in containers:
```bash
docker compose up --build
```
- Frontend: Accessible on `http://localhost:3000`
- Backend API: Accessible on `http://localhost:8000`
- Persistent SQLite data is mapped into the `backend-data` volume at `/app/data/vitrumglass.db`.

---

## 4. Configuration

### Environment Variables

| Variable | Scope | Purpose | Required in Prod | Example / Default |
| :--- | :--- | :--- | :---: | :--- |
| `DATABASE_URL` | Backend | PostgreSQL connection string | Yes | `postgresql://user:password@db-host:5432/dbname` (Defaults to `sqlite:///./vitrumglass.db`) |
| `SESSION_IDLE_TIMEOUT_DAYS` | Backend | Inactivity window before an idle session token is invalidated | No | `30` (Default: `30`) |
| `VITE_API_URL` | Frontend | Target backend API base URL | Yes | `https://api.example.com` (Default: `http://127.0.0.1:8000`) |

*Env File Resolution*: `Settings` in [`Backend/app/core/config.py`](file:///d:/V10/production-planningV05/Backend/app/core/config.py) specifies `env_file=(".env", "Backend/.env")`, so running Uvicorn from either the repository root (`--app-dir Backend`) or `Backend/` resolves `Backend/.env` consistently.

### Database Connection Pooling (PostgreSQL Engine)
For non-SQLite PostgreSQL connections, SQLAlchemy engine pooling in [`Backend/app/db/session.py`](file:///d:/V10/production-planningV05/Backend/app/db/session.py) is hardened against stale connections and connection drops:
- `pool_pre_ping=True`: Probes connections prior to checkout from the pool to automatically detect and discard closed or broken connections.
- `pool_size=10`: Maintains 10 persistent connections in the steady-state pool.
- `max_overflow=20`: Allows up to 20 additional burst connections during high concurrent plant activity.
- `pool_recycle=1800`: Recycles idle connections after 30 minutes to prevent backend disconnects caused by cloud firewall / PostgreSQL idle timeouts.
- `pool_timeout=30`: Blocks for up to 30 seconds waiting for an available pool slot before raising a timeout exception.

> **Security Note:** Never commit `.env` files containing live credentials. Store production connection strings securely in Render Environment Variables or GitHub Actions Secrets.

*Note on repository artifacts:* The root `.env.example` mentions `GEMINI_API_KEY` and `APP_URL`. These are Google AI Studio template artifacts and are not consumed by the core planning or quality modules.

---

## 5. Database Schema

Tables are mapped across three PostgreSQL schemas using SQLAlchemy models. When running against SQLite, schema namespaces are flattened automatically via `production_table_args()`, `auth_table_args()`, and `hpr_table_args()`.

### Schema: `production`

#### `production.users`
*Legacy user profile table used for employee department and display role.*
- `employee_id` (`String`, **PK**, index, non-null)
- `employee_name` (`String`, non-null)
- `department` (`String`, non-null)
- `email` (`String`, unique, index, non-null)
- `phone_number` (`String`, index, non-null)
- `password` (`String`, non-null) — *Note: Stored in plain text.*
- `role` (`String`, non-null) — *Display role: `"Editor"` or `"Viewer"`.*
- `is_active` (`Boolean`, default `True`, non-null)
- `created_at` (`DateTime(timezone=True)`, server default `now()`, non-null)

#### `production.machine_master`
*Physical glass forming machines.*
- `machine_no` (`Integer`, **PK**, index, non-null) — *Factory machines: 1, 2, 3, 4.*
- `gob_type` (`Integer`, non-null) — *`2` (Double Gob) or `3` (Triple Gob).*
- `max_section` (`Integer`, non-null) — *Total operational sections (e.g. 6, 8, 10).*

#### `production.bottle_master`
*Catalog of manufactured glass bottles.*
- `bottle_id` (`Integer`, **PK**, index, non-null)
- `bottle_name` (`String(150)`, non-null)
- `weight` (`Numeric(10,2)`, nullable) — *Shared bottle weight in grams.*

#### `production.bottle_configuration`
*Machine and section speed calibration per bottle.*
- `machine_no` (`Integer`, **PK**, **FK** → `machine_master.machine_no`)
- `bottle_id` (`Integer`, **PK**, **FK** → `bottle_master.bottle_id`)
- `section` (`Integer`, **PK**)
- `weight` (`Numeric(10,2)`, non-null) — *Operational weight.*
- `speeds` (`Numeric(10,2)`, non-null) — *Cuts per minute.*

#### `production.job_master`
*Surrogate registry for manufacturing job sequence identifiers.*
- `job_id` (`BigInteger`, **PK**, index, non-null)
- `created_at` (`DateTime`, server default `now()`)

#### `production.machine_job_sequence`
*Monotonically increasing sequence counters per machine.*
- `machine_no` (`Integer`, **PK**, non-null)
- `next_sequence` (`Integer`, default `1`, non-null)
*Job IDs are computed as `machine_no * 100 + sequence` and reserved concurrency-safely via `SELECT ... FOR UPDATE`.*

#### `production.production_job`
*Scheduled production segments on the calendar grid.*
- **Model Mapper PK**: Composite (`plan_date`, `machine_no`, `start_time`, `section`)
- `job_id` (`BigInteger`, **FK** → `job_master.job_id`, index, non-null)
- `plan_date` (`Date`, non-null)
- `machine_no` (`Integer`, non-null)
- `start_time` (`DateTime`, non-null)
- `bottle_id` (`Integer`, non-null)
- `section` (`Integer`, non-null)
- `weight` (`Numeric(10,2)`, non-null)
- `speeds` (`Numeric(10,2)`, non-null)
- `draw` (`Numeric(10,2)`, non-null) — *Furnace tonnage draw.*
- `quantity` (`Numeric(12,2)`, non-null) — *Gross projected bottle output.*
- `required_bottles` (`Numeric(14,2)`, nullable) — *Customer order requirement.*
- `estimated_completion` (`DateTime`, nullable)
- `completion_time` (`DateTime`, nullable)
- `changeover_minutes` (`Integer`, default `0`)
- `status` (`String(20)`, default `"Planned"`)
- **Constraints & Indexes**:
  - `uix_production_job`: Unique on (`plan_date`, `machine_no`, `start_time`, `section`)
  - `ix_production_job_machine_plan`: Index on (`machine_no`, `plan_date`)
- `TODO(verify)`: Check whether live PostgreSQL production schema uses `job_id` as the physical table primary key with a unique constraint on schedule coordinates, or whether the composite key is enforced at the DDL level.

#### `production.job_packaging`
*Packaging allocations tied to production jobs.*
- **Composite PK**: (`job_id`, `packaging_type`)
- `job_id` (`BigInteger`, **PK**, **FK** → `job_master.job_id`)
- `packaging_type` (`String(2)`, **PK**) — *e.g., `"C1"`, `"C2"`, `"P"`.*
- `plan_date` (`Date`, nullable)
- `machine_no` (`Integer`, nullable)
- `bottle_id` (`Integer`, nullable)
- `section` (`Integer`, nullable)
- `start_time` (`DateTime`, nullable)
- `quantity` (`Numeric(12,2)`, non-null)
- `pallet_packing` (`Boolean`, default `False`)
- `pallet_quantity` (`Numeric(12,2)`, nullable)
- **Indexes**: `ix_job_packaging_lookup` on (`job_id`, `plan_date`, `machine_no`, `start_time`).

#### `production.audit_logs`
*System event and modification trail.*
- `id` (`Integer`, **PK**, index, non-null)
- `user_id` (`String`, **FK** → `users.employee_id`, nullable)
- `action` (`String`, non-null)
- `details` (`String`, nullable)
- `timestamp` (`DateTime(timezone=True)`, server default `now()`)

#### `production.holiday_master`
*Factory calendar non-working days.*
- `holiday_date` (`Date`, **PK**, non-null)
- `holiday_name` (`String(150)`, non-null)

#### `production.plan_import_flags`
*Unmatched or unconfigured Excel import cells highlighted in red on the planning grid.*
- `id` (`BigInteger` / SQLite `Integer`, **PK**, auto-increment, index)
- `plan_date` (`Date`, non-null)
- `machine_no` (`Integer`, non-null)
- `original_text` (`String(100)`, non-null) — *Raw bottle text from Excel.*
- `created_at` (`DateTime`, server default `now()`)
- **Constraints**: `uix_plan_import_flags_date_machine` unique on (`plan_date`, `machine_no`).

---

### Schema: `auth`
*Auth schema models inherit from `AuthBase` (DeclarativeBase) to prevent `Base.metadata.create_all()` from altering server-provisioned security tables.*

#### `auth.users`
*Authoritative credentials and authentication source.*
- `employee_id` (`String`, **PK**, non-null)
- `employee_name` (`String`, non-null)
- `email` (`String`, nullable)
- `phone_number` (`String`, nullable)
- `password` (`String`, non-null) — *Note: Plain text.*
- `is_active` (`Boolean`, default `True`, non-null)
- `created_at` (`DateTime(timezone=True)`, server default `now()`, non-null)

#### `auth.module_master`
*Catalog of application functional modules.*
- `module_id` (`Integer`, **PK**, non-null)
- `module_name` (`String`, non-null) — *e.g. `"Production Planning"`, `"Quality Control"`, `"Bottle Master"`, `"Holiday Master"`.*
- `parent_module_id` (`Integer`, nullable)
- `is_active` (`Boolean`, default `True`, non-null)

#### `auth.user_module_permissions`
*Per-employee granular permissions.*
- `permission_id` (`Integer`, **PK**, non-null)
- `employee_id` (`String`, index, non-null)
- `module_id` (`Integer`, index, non-null)
- `can_read` (`Boolean`, default `False`, non-null)
- `can_edit` (`Boolean`, default `False`, non-null)

---

### Schema: `hpr` (Hourly Production Report & Quality)

#### `hpr.defect_master`
*Defect catalog classified by severity.*
- `defect_id` (`BigInteger`, **PK**, index, non-null)
- `defect_type` (`String(20)`, non-null) — *`"Critical"`, `"Major"`, `"Minor"`.*
- `defect_sr` (`Integer`, non-null) — *Display order sequence.*
- `defect_name` (`String(255)`, unique, non-null)
- `is_active` (`Boolean`, default `True`, non-null)
- **Constraints**: `uq_defect_type_sr` on (`defect_sr`, `defect_type`).

#### `hpr.hourly_production_report`
*Daily quality report container.*
- `report_id` (`BigInteger`, **PK**, index, non-null)
- `production_date` (`Date`, unique, non-null) — *9:00 AM to 8:59 AM next day.*

#### `hpr.shift_master`
*Factory shift schedule definitions.*
- `shift_id` (`SmallInteger`, **PK**, index, non-null)
- `shift_name` (`String(20)`, unique, non-null) — *e.g. `"Shift A"`, `"Shift B"`, `"Shift C"`.*
- `start_time` (`Time`, non-null)
- `end_time` (`Time`, non-null)

#### `hpr.shift_assignment`
*Supervisory staff assignment per shift and daily report.*
- `assignment_id` (`BigInteger`, **PK**, index, non-null)
- `report_id` (`BigInteger`, **FK** → `hourly_production_report.report_id`, non-null)
- `shift_id` (`SmallInteger`, **FK** → `shift_master.shift_id`, non-null)
- `supervisor` (`String(255)`, nullable)
- `executive` (`String(255)`, nullable)
- **Constraints**: `uq_report_shift` on (`report_id`, `shift_id`).

#### `hpr.hourly_production`
*Hourly machine inspection entries.*
- `entry_id` (`BigInteger`, **PK**, index, non-null)
- `report_id` (`BigInteger`, **FK** → `hourly_production_report.report_id`, non-null)
- `machine_no` (`Integer`, **FK** → `machine_master.machine_no`, non-null)
- `shift_id` (`SmallInteger`, **FK** → `shift_master.shift_id`, non-null)
- `production_time` (`DateTime`, non-null)
- `bottle_id` (`Integer`, **FK** → `bottle_master.bottle_id`, nullable)
- `weight_front` (`Numeric(10,2)`, nullable)
- `weight_middle` (`Numeric(10,2)`, nullable)
- `weight_rear` (`Numeric(10,2)`, nullable)
- `weight_avg` (`Numeric(10,2)`, nullable)
- `speed_per_min` (`Numeric(10,2)`, nullable)
- `packing_category` (`String(100)`, nullable) — *TYPE 1 packaging category/type.*
- `packing_size` (`Integer`, nullable) — *TYPE 1 pieces per pack.*
- `cartons` (`Integer`, nullable) — *TYPE 1 carton count.*
- `packing_category_2` (`String(100)`, nullable) — *TYPE 2 packaging category/type.*
- `packing_size_2` (`Integer`, nullable) — *TYPE 2 pieces per pack.*
- `cartons_2` (`Integer`, nullable) — *TYPE 2 carton count.*
- `packing_category_3` (`String(100)`, nullable) — *TYPE 3 packaging category/type (independent echo/persist).*
- `packing_size_3` (`Integer`, nullable) — *TYPE 3 pieces per pack.*
- `cartons_3` (`Integer`, nullable) — *TYPE 3 carton count.*
- `bottles_in_nos` (`Integer`, nullable) — *Total calculated bottles (`(packing_size * cartons) + (packing_size_2 * cartons_2)`).*
- `efficiency_percent` (`Numeric(5,2)`, nullable)
- `weight_efficiency` (`Numeric(10,2)`, nullable)
- `sqc` (`Integer`, nullable)
- `qc_hold` (`Integer`, nullable)
- `num` (`Integer`, nullable)
- `remarks` (`Text`, nullable)
- `job_id` (`String(20)`, non-null) — *Model defines `nullable=False`, stored as `""` if unassigned.*
- `is_locked` (`Boolean`, default `False`) — *Row-level edit lock state persisted in database.*
- `split_group_id` (`String(10)`, nullable) — *Sequential split group identifier (e.g. `SG001`) assigned when an hour is divided.*
- **Constraints**: `uq_hpr_machine_hour` on (`production_time`, `machine_no`, `report_id`).
- **Zero-Schema Duration Encoding**: Non-standard segment durations (arising from Lehr Out Time adjustments, split slots, or 3rd-shift carry-ins) are persisted without schema modification by embedding the real duration in minutes directly into `production_time.microsecond` (`minutes * 1000` for durations <= 720 min, and `(minutes - 1320) * 1000 + 500` for overflow <= 1440 min). Standard 60-minute rows store `0` microseconds. Uniqueness constraints, row identity, lock matching, and queries continue using normalized minute values (`_norm_time`), keeping full compatibility with existing DB indexes.
- `TODO(verify)`: Check whether live PostgreSQL table constraint `hourly_production_job_id_not_null` enforces `NOT NULL` in all deployed databases or whether any legacy rows allow `NULL`.

#### `hpr.hourly_production_defect`
*Join table recording defects observed during hourly checks.*
- `entry_id` (`BigInteger`, **PK**, **FK** → `hourly_production.entry_id`)
- `defect_id` (`BigInteger`, **PK**, **FK** → `defect_master.defect_id`)

#### `hpr.hpr_job`
*Quality module job lookup record.*
- `job_id` (`String(20)`, **PK**, index, non-null)
- `machine_no` (`Integer`, non-null)
- `bottle_id` (`Integer`, non-null)
- `job_start_time` (`DateTime`, non-null)
- `job_end_time` (`DateTime`, nullable)
- `status` (`String(20)`, non-null)
- `remarks` (`Text`, nullable)
- `created_at` (`DateTime`, server default `now()`, non-null)
- `updated_at` (`DateTime`, server default `now()`, non-null)

#### `hpr.packaging_master`
*Catalog of reusable packaging types and descriptions.*
- `packaging_id` (`Integer`, **PK**, auto-increment) — *Internal primary key.*
- `packaging_code` (`String(20)`, unique, non-null) — *Packaging short code (e.g. `"BOX-12"`).*
- `packaging_description` (`String(150)`, non-null) — *Human-readable description.*

#### `hpr.employee_master`
*Master list of factory employees and personnel for quality sign-offs.*
- `employee_id` (`String`, **PK**, non-null) — *Alphanumeric employee identifier.*
- `employee_name` (`String`, non-null)
- `is_active` (`Boolean`, default `True`, non-null)

---

### Schema: `sqc` (Statistical Quality Control & Repacking)

#### `sqc.repacking_numbering`
*Re-packing and re-sorting inspection entries under the NUMBERING layout.*
- `entry_id` (`BigInteger`, **PK**, index, auto-increment)
- `production_date` (`Date`, index, non-null)
- `machine_no` (`SmallInteger`, index, non-null) — *Machine 1..4.*
- `job_id` (`String`, index, non-null)
- `bottle_id` (`Integer`, **FK** → `production.bottle_master.bottle_id`, nullable)
- `pack_type` (`String`, nullable) — *Selected packaging type matching job/machine hourly data.*
- `shift` (`SmallInteger`, non-null) — *Shift 1, 2, or 3.*
- `entry_time` (`Time`, non-null) — *Manual inspection timestamp.*
- `pcs_per_pack` (`Integer`, nullable) — *Pack size.*
- `cartons` (`Integer`, nullable) — *Inspected carton count.*
- `defect_id` (`BigInteger`, **FK** → `hpr.defect_master.defect_id`, nullable)
- `mould` (`String`, nullable) — *Mould cavity identifier.*
- `section_no` (`String`, nullable) — *Machine section number.*
- `checker_id` (`String`, **FK** → `hpr.employee_master.employee_id`, nullable) — *Checker employee ID.*
- `remarks` (`Text`, nullable) — *Free-text remarks or QA sign-off notes.*
- `created_at` (`DateTime(timezone=True)`, server default `now()`)
- `updated_at` (`DateTime(timezone=True)`, server default `now()`, on update `now()`)

#### `sqc.repacking_sqc_qc_hold`
*Re-packing inspection entries under the SQC/QC HOLD layout.*
- `entry_id` (`BigInteger`, **PK**, index, auto-increment)
- `production_date` (`Date`, index, non-null)
- `machine_no` (`SmallInteger`, index, non-null) — *Machine 1..4.*
- `job_id` (`String`, index, non-null)
- `bottle_id` (`Integer`, **FK** → `production.bottle_master.bottle_id`, nullable)
- `pack_type` (`String`, nullable)
- `lot_no` (`String`, nullable) — *Production batch/lot number.*
- `shift` (`SmallInteger`, non-null) — *Shift 1, 2, or 3.*
- `entry_time` (`Time`, non-null) — *Manual inspection timestamp.*
- `pcs_per_pack` (`Integer`, nullable) — *Pack size.*
- `cartons` (`Integer`, nullable)
- `defective_bottles` (`Integer`, nullable)
- `defect_id` (`BigInteger`, **FK** → `hpr.defect_master.defect_id`, nullable)
- `mould` (`String`, nullable)
- `section_no` (`String`, nullable)
- `checker_id` (`String`, **FK** → `hpr.employee_master.employee_id`, nullable)
- `remarks` (`Text`, nullable)
- `created_at` (`DateTime(timezone=True)`, server default `now()`)
- `updated_at` (`DateTime(timezone=True)`, server default `now()`, on update `now()`)

#### `sqc.repacking_entries`
*Batch-keyed repacking input entries (`RepackingEntry`).*
- `id` (`Text`, **PK**) — *UUID hex string generated by the API when omitted.*
- `entry_id` (`String`, index, non-null) — *Groups multi-day rows under one logical entry.*
- `entry_date` (`Date`, nullable)
- `batch_id` (`Text`, nullable)
- `bottle_id` (`Integer`, **FK** → `production.bottle_master.bottle_id`, nullable)
- `pack_size` (`Integer`, nullable)
- `pack_type` (`Text`, nullable)
- `cartons` (`Integer`, nullable)
- `bottles` (`Integer`, PostgreSQL `Computed("pack_size * cartons")`, nullable)
- `resorting_date` (`Date`, nullable)
- `ok_qty` (`Integer`, nullable)
- `rejected` (`Integer`, nullable)
- `balance` (`Integer`, PostgreSQL `Computed("cartons - ok_qty - rejected")`, nullable)
- `remarks` (`Text`, nullable)
- `status` (`Text`, nullable) — *`"pending"` or `"completed"`.*
- `created_at` / `updated_at` (`DateTime(timezone=True)`)

#### `sqc.pdi`
*Pre-Dispatch Inspection (PDI) register rows (`PdiEntry`).*
- `id` (`BigInteger` / SQLite `Integer`, `Identity(always=True)`, **PK**, index)
- `entry_id` (`String`, index, non-null)
- `pdi_date` (`Date`, non-null)
- `batch_id` (`String`, nullable)
- `bottle_id` (`Integer`, **FK** → `production.bottle_master.bottle_id`, nullable)
- `pack_size` (`String`, nullable)
- `pack_type` (`String`, nullable)
- `cartons` (`Integer`, nullable), `bottles` (`Integer`, nullable), `resorting_date` (`Date`, nullable)
- `ok_qty` (`Integer`, nullable), `rejected` (`Integer`, nullable), `balance` (`Integer`, nullable)
- `remarks` (`Text`, nullable)
- `status` (`String`, non-null, default `"Pending"`) — *CheckConstraint: `'Pending'` or `'Completed'`.*
- `created_at` / `updated_at` (`DateTime(timezone=False)`)

#### `sqc.packing_conversion_headers` & `sqc.packing_conversion_legs`
*Multi-leg repacking conversion batches with generated totals and waterfall balances.*
- **`packing_conversion_headers`**: `id` (`BigInteger`, **PK**), `entry_date`, `batch_id`, `bottle_id` (**FK** → `bottle_master`), `pack_size` (`> 0`), `pack_type`, `cartons` (`> 0`), `source_bottles` (`Computed("pack_size * cartons")`), `status` (`'pending'`|`'completed'`), `created_by`, `updated_by`, `created_at`, `updated_at`.
- **`packing_conversion_legs`**: `id` (`BigInteger`, **PK**), `header_id` (**FK** → `packing_conversion_headers.id`, `CASCADE`), `leg_order` (`>= 1`, unique per `header_id`), `repack_size` (`> 0`), `repack_type`, `repack_cartons` (`>= 0`), `repack_bottles` (`Computed("repack_size * repack_cartons")`), `ok_bottles` (`>= 0`), `rejected_bottles` (`>= 0`), `balance_bottles` (`Computed("((repack_size * repack_cartons) - ok_bottles) - rejected_bottles")`), `remark`.

#### `sqc.returned_stock_headers` & `sqc.returned_stock_defects`
*Returned Stock (RFC) inspection headers and defect tags.*
- **`returned_stock_headers`**: `id` (`BigInteger`, **PK**), `entry_id` (index, non-null), `entry_date`, `batch_id`, `bottle_id` (**FK** → `bottle_master`), `pack_size` (`> 0`), `pack_type`, `cartons` (`> 0`), `bottles` (`Computed("pack_size * cartons")`), `resorting_date`, `ok_cartons`, `rejected_cartons`, `balance_cartons` (`Computed("cartons - ok_cartons - rejected_cartons")`), `remarks`, `status` (`'pending'`|`'completed'`), `created_at`, `updated_at`.
- **`returned_stock_defects`**: Composite **PK** (`header_id` **FK** → `returned_stock_headers.id` `CASCADE`, `defect_id` **FK** → `hpr.defect_master.defect_id` `RESTRICT`).

#### `sqc.sqc_resorting_logs`, `sqc.qc_hold_resorting_logs`, `sqc.numbering_resorting_logs`
*Multi-day continuation logs per sheet kind (`sqc`, `qc`, `numbering`).*
- Columns: `id`, `source_key`, `depth` (`0` = parent, `>= 1` = continuation), `resorting_date`, `opening_packs`, `ok_qty`, `rejected`, `balance` (generated), `remarks`, `created_at`, `updated_at`. Unique on (`source_key`, `depth`).

---

## 6. API Reference & Conventions

### Conventions
1. **Authentication**: All endpoints under `/api/production/*` require an HTTP `Authorization: Bearer <token>` header. Missing or expired tokens return HTTP `401 Unauthorized`.
2. **Authorization**: Mutating operations (POST, PUT, DELETE) require edit permissions on the corresponding module (`require_module_edit`); view operations require read permissions (`require_module_read`). Insufficient permissions return HTTP `403 Forbidden`.
3. **Date Parameters**: Query parameters representing calendar dates (`from_date`, `to_date`, `date`) must be formatted strictly as ISO-8601 strings (`YYYY-MM-DD`). Inverted date ranges (`from_date > to_date`) or malformed strings return HTTP `422 Unprocessable Entity`.
4. **Error Responses**: All HTTP exceptions follow the standard FastAPI format:
   ```json
   {
     "detail": "Error description message"
   }
   ```

---

### Route Catalog

#### Health Probe
- `GET /health`
  - **Auth**: None (Public)
  - **Response**: `{ "status": "healthy", "service": "vitrumglass-api", "db_url": "<string>" }`
  - *Note: Exposes database credentials in live deployment; see Known Issues.*

#### Authentication Router (`/api/auth`)
- `POST /api/auth/login`
  - **Auth**: None
  - **Body**: `{ "user_id": "<employee_id|email|phone>", "password": "<plain_text>" }`
  - **Response**: `{ "token": "<token_32_bytes>", "user": { "employee_id", "employee_name", "department", "email", "phone_number", "role", "modules", "permissions" } }`
- `POST /api/auth/signup`
  - **Auth**: None
  - **Body**: `{ "employee_id", "employee_name", "department", "email", "phone_number", "password", "role": "Editor"|"Viewer" }`
  - **Response**: HTTP 201 `{ "message": "Account created successfully" }`
- `GET /api/auth/me`
  - **Auth**: Authenticated User
  - **Response**: Current user profile with permissions dictionary.
- `GET /api/auth/permissions`
  - **Auth**: Authenticated User
  - **Response**: Active module catalog and effective permissions. Polled by frontend to reflect dynamic privilege updates without logout.
- `POST /api/auth/change-password`
  - **Auth**: Authenticated User
  - **Body**: `{ "current_password", "new_password" }`
  - **Response**: `{ "message": "Password updated successfully" }`
- `POST /api/auth/logout`
  - **Auth**: Optional Bearer token
  - **Response**: HTTP 204 No Content
- `GET /api/auth/employees`
  - **Auth**: Authenticated User
  - **Response**: Array of active employee records `[ { "employee_id": "<id>", "employee_name": "<name>" }, ... ]`. Reused across the ERP for employee selectors and sign-offs.

#### Machines Router (`/api/production/machines`)
- `GET /api/production/machines/`
  - **Guard**: Read access to `Production Planning`, `Bottle Master`, or `Quality Control`
  - **Response**: `[ { "machine_no", "gob_type", "max_section" }, ... ]`
- `POST /api/production/machines/`
  - **Guard**: Edit access to `Production Planning`
  - **Body**: `{ "machine_no": 1..4, "gob_type": 2|3, "max_section": >=1 }`
- `PUT /api/production/machines/{machine_no}`
  - **Guard**: Edit access to `Production Planning`
  - **Body**: `{ "gob_type": 2|3, "max_section": >=1 }`

#### Products Router (`/api/production/products`)
- `GET /api/production/products/bottles/`
  - **Guard**: Read access to `Production Planning`, `Bottle Master`, or `Quality Control`
  - **Response**: `[ { "bottle_id", "bottle_name", "weight" }, ... ]`
- `POST /api/production/products/bottles/`
  - **Guard**: Edit access to `Bottle Master`
  - **Body**: `{ "bottle_name", "weight": optional }`
- `PUT /api/production/products/bottles/{bottle_id}`
  - **Guard**: Edit access to `Bottle Master`
  - **Body**: `{ "bottle_name", "weight": optional }`
- `GET /api/production/products/configurations/`
  - **Guard**: Read access to `Production Planning`, `Bottle Master`, or `Quality Control`
  - **Query**: `machine_no` (optional)
  - **Response**: `[ { "machine_no", "bottle_id", "section", "weight", "speeds" }, ... ]`
- `POST /api/production/products/configurations/`
  - **Guard**: Edit access to `Bottle Master`
  - **Body**: `{ "machine_no", "bottle_id", "section", "weight", "speeds" }`
- `PUT /api/production/products/configurations/{machine_no}/{bottle_id}/{section}`
  - **Guard**: Edit access to `Bottle Master`
  - **Body**: `{ "weight", "speeds" }`
- `DELETE /api/production/products/configurations/{machine_no}/{bottle_id}/{section}`
  - **Guard**: Edit access to `Bottle Master`
  - **Response**: `{ "ok": true }`
- `POST /api/production/products/configurations/bulk/`
  - **Guard**: Edit access to `Bottle Master`
  - **Body**: `{ "configurations": [ { "machine_no", "bottle_id", "section", "weight", "speeds" }, ... ] }`
  - **Response**: `{ "ok": true, "saved": <count> }`

#### Jobs Router (`/api/production/jobs`)
- `GET /api/production/jobs/`
  - **Guard**: Read access to `Production Planning` or `Quality Control`
  - **Query**: `from_date` (ISO date), `to_date` (ISO date), `machine_no`, `limit`, `order_by`
  - **Response**: Array of job objects with nested `packaging` collections.
- `POST /api/production/jobs/`
  - **Guard**: Edit access to `Production Planning`
  - **Body**: Single job object with `packaging` array. Upserts by schedule coordinate key and clears matching `plan_import_flags`.
- `POST /api/production/jobs/bulk/`
  - **Guard**: Edit access to `Production Planning`
  - **Body**: `{ "jobs": [ ... ] }` (Atomic bulk upsert of jobs and packaging rows; clears matching `plan_import_flags`).
- `GET /api/production/jobs/next-id/{machine_no}`
  - **Guard**: Read access to `Production Planning`
  - **Response**: `{ "machine_no", "next_job_id" }`
- `POST /api/production/jobs/reserve-id/{machine_no}`
  - **Guard**: Edit access to `Production Planning`
  - **Response**: `{ "machine_no", "job_id" }` (Advances counter in `machine_job_sequence` via `SELECT FOR UPDATE`).
- `POST /api/production/jobs/extend/`
  - **Guard**: Edit access to `Production Planning`
  - **Body**: `{ "plan_date", "machine_no", "start_time", "days" }`
  - **Response**: Array of affected jobs shifted forward on the same machine (clears matching `plan_import_flags`).
- `DELETE /api/production/jobs/{plan_date}/{machine_no}/{start_time}`
  - **Guard**: Edit access to `Production Planning`
  - **Query**: `job_id`, `section` (optional)
  - **Response**: HTTP 204 No Content (shifts subsequent jobs backward to close schedule gap; clears matching `plan_import_flags`).
- `POST /api/production/jobs/bulk-delete/`
  - **Guard**: Edit access to `Production Planning`
  - **Body**: `{ "items": [ { "plan_date", "machine_no", "start_time", "job_id", "section" }, ... ] }`
  - **Response**: `{ "ok": true, "deleted": <count> }`
- `POST /api/production/jobs/import/`
  - **Guard**: Edit access to `Production Planning`
  - **Query**: `dry_run` (bool, default `true`), `mode` (`"skip"` | `"overwrite"`, default `"skip"`)
  - **Body**: Multipart `.xlsx` `file` (`<= 5 MB`) and optional `resolutions` JSON string (`[{ "plan_date", "machine_no", "bottle_id" }]`).
  - **Response**: `PlanImportResponse` (`dry_run`, `imported`, `filled_days`, `overwritten_days`, `skipped_existing`, `flagged`, `resolved`, `flagged_cells`, `warnings`, `imported_from`, `imported_to`).
- `GET /api/production/jobs/flags/`
  - **Guard**: Read access to `Production Planning`
  - **Query**: `from_date`, `to_date`, `machine_no` (all optional)
  - **Response**: `{ "flags": { "YYYY-MM-DD": { "<machine_no>": { "original_text": "..." } } } }`
- `DELETE /api/production/jobs/flags/`
  - **Guard**: Edit access to `Production Planning`
  - **Query**: Mutually exclusive single-cell (`plan_date` + `machine_no`) or date-range (`from_date` + `to_date`)
  - **Response**: `{ "deleted": <count> }`

#### Audit Logs Router (`/api/production/audit-logs`)
- `GET /api/production/audit-logs/`
  - **Guard**: Read access to any active module
  - **Response**: Array of latest 50 audit entries.
  - *Note: Subject to 500 serialization error due to schema int vs model string user_id; see Known Issues.*

#### Holidays Router (`/api/production/holidays`)
- `GET /api/production/holidays/`
  - **Guard**: Read access to `Holiday Master`, `Production Planning`, or `Quality Control`
  - **Response**: `[ { "holiday_date", "holiday_name" }, ... ]`
- `POST /api/production/holidays/`
  - **Guard**: Edit access to `Holiday Master`
  - **Body**: `{ "holiday_date", "holiday_name" }`
- `PUT /api/production/holidays/{holiday_date}`
  - **Guard**: Edit access to `Holiday Master`
  - **Body**: `{ "holiday_name" }`
- `DELETE /api/production/holidays/{holiday_date}`
  - **Guard**: Edit access to `Holiday Master`
  - **Response**: `{ "ok": true }`

#### Packaging Master Router (`/api/production/packaging`)
- `GET /api/production/packaging/`
  - **Guard**: Read access to `Bottle Master`, `Holiday Master`, or `Quality Control`
  - **Response**: Array of packaging masters `[ { "packaging_id", "packaging_code", "packaging_description" }, ... ]`.
- `POST /api/production/packaging/`
  - **Guard**: Edit access to `Bottle Master` or `Holiday Master`
  - **Body**: `{ "packaging_code": "<max 20 chars>", "packaging_description": "<max 150 chars>" }`
  - **Response**: Created `PackagingResponse` with unique `packaging_id`. Emits `CREATED_PACKAGING` audit log.
- `PUT /api/production/packaging/{packaging_id}`
  - **Guard**: Edit access to `Bottle Master` or `Holiday Master`
  - **Body**: `{ "packaging_code", "packaging_description" }`
  - **Response**: Updated `PackagingResponse`. Emits `UPDATED_PACKAGING` audit log.
- `DELETE /api/production/packaging/{packaging_id}`
  - **Guard**: Edit access to `Bottle Master` or `Holiday Master`
  - **Response**: `{ "ok": true }`. Emits `DELETED_PACKAGING` audit log.

#### Quality Defects Router (`/api/production/quality/defects`)
- `GET /api/production/quality/defects/`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `active_only` (`true`|`false`, default `true`)
  - **Response**: `[ { "defect_id", "defect_type", "defect_sr", "defect_name", "is_active" }, ... ]`
  - All rows from the defect master for the selected active state, with no `defect_type` filter. Ordered by category priority (`Critical` → `Major` → `Minor` → `Other` → future categories), then ascending `defect_sr`.
- `POST /api/production/quality/defects/`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: `{ "defect_type": <category string, e.g. "Critical"|"Major"|"Minor"|"Other">, "defect_sr", "defect_name" }`
- `PUT /api/production/quality/defects/{defect_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Update fields.

#### Quality Daily Router (`/api/production/quality/daily`)
- `GET /api/production/quality/daily/`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `date=YYYY-MM-DD`
  - **Response**: Daily quality report with hourly entries across all 4 machines and 3 shifts. For rows with non-standard durations (Lehr Out adjustments, split segments, prior-day carry-in), returns reconstructed `period_start` and `period_end` labels. Includes dual packaging data (`packing_category`, `packing_size`, `cartons`, `packing_category_2`, `packing_size_2`, `cartons_2`).
- `GET /api/production/quality/daily/jobs/`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `date=YYYY-MM-DD`
  - **Response**: Job-wise summary of production and quality runs for the selected manufacturing day. `production_units` is each job's cumulative ACTUAL produced bottles (stored `bottles_in_nos`, TYPE 1 + TYPE 2 combined) from the job's run through the selected date — not the packed TYPE 1 carton quantity. Multi-day runs accumulate; Date/Time of Starting are display-only and never filter or prorate a shift's entries. On a mid-shift job change, the outgoing job's "Previous Job Details" units stay with that job and are excluded from the new job.
- `POST /api/production/quality/daily/`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Complete daily report payload with shift supervisor assignments and hourly machine records. Supports optional `period_start` and `period_end` strings per hourly row (including pre-9 AM carry-in split segments), which are persisted via microsecond timestamp encoding. Auto-computes authoritative prior-day carry-in for 9:00 AM entries, preserves Job ID continuity across midnight, and accepts both TYPE 1 and TYPE 2 packaging attributes. Supports optional `lock_times` mapping (`Dict[str, List[str]]`) to atomically lock specific machine hourly rows in the same transaction as the daily save.

#### Repacking Router (`/api/production/repacking`)
- `GET /api/production/repacking/employees`
  - **Guard**: Authenticated User
  - **Response**: Array of active employee records from `hpr.employee_master` for Checker and QA-Shift Executive dropdown selectors `[ { "employee_id", "employee_name", "roles" }, ... ]`.
- `GET /api/production/repacking/`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `date=YYYY-MM-DD`
  - **Response**: Combined repacking data for both views `{ "numbering": [ ... ], "sqc_qc_hold": [ ... ], "bottle_names": [ { "bottle_id", "bottle_name" }, ... ] }`. Includes `production.bottle_master` id-to-name lookup in the single round-trip so the frontend can resolve bottle names across saved rows, production runs, and dynamically added rows without extra requests.
  - **Integrity Guard**: All mutating repacking routes enforce `_reject_bottle_name_job_ids(db, ...)` before writing, rejecting requests with HTTP 400 if a bottle name is mistakenly submitted as `job_id`.
- `GET /api/production/repacking/numbering`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `date=YYYY-MM-DD`, `machine_no` (optional)
  - **Response**: List of `RepackingNumbering` records for the date.
- `POST /api/production/repacking/numbering`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Single numbering entry.
  - **Response**: HTTP 201 Created with saved record.
- `PUT /api/production/repacking/numbering/{entry_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Updated fields for numbering record.
- `DELETE /api/production/repacking/numbering/{entry_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Response**: `{ "ok": true, "deleted": entry_id }`
- `POST /api/production/repacking/numbering/save`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Array of numbering entries `[ { ... }, ... ]`. Atomically saves and updates the full day's numbering entries.
  - **Response**: Array of committed `NumberingEntryResponse` objects.
- `GET /api/production/repacking/sqc-qc-hold`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `date=YYYY-MM-DD`, `machine_no` (optional)
  - **Response**: List of `RepackingSqcQcHold` records for the date.
- `POST /api/production/repacking/sqc-qc-hold`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Single SQC/QC Hold entry.
  - **Response**: HTTP 201 Created with saved record.
- `PUT /api/production/repacking/sqc-qc-hold/{entry_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Updated fields for SQC/QC Hold record.
- `DELETE /api/production/repacking/sqc-qc-hold/{entry_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Response**: `{ "ok": true, "deleted": entry_id }`
- `POST /api/production/repacking/sqc-qc-hold/save`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: Array of SQC/QC Hold entries `[ { ... }, ... ]`. Atomically saves and updates the full day's SQC/QC Hold entries.
  - **Response**: Array of committed `SqcQcHoldEntryResponse` objects.
- `GET /api/production/repacking/entries`, `GET /entries/{entry_id}`, `POST /entries`, `POST /entries/save`, `PUT /PATCH /entries/{entry_id}`, `DELETE /entries/{entry_id}`, `DELETE /entries/by-entry/{batch_entry_id}`
  - **Guard**: Read/Edit access to `Quality Control`
  - **Purpose**: CRUD and batch-save endpoints for `sqc.repacking_entries` grouped by `entry_id`.

#### Resorting Logs Router (`/api/production/repacking/resorting-logs`)
- `GET /api/production/repacking/resorting-logs`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `kind` (`"sqc"` | `"qc"` | `"numbering"`, optional)
  - **Response**: `{ "sqc": [...], "qc": [...], "numbering": [...] }`
- `POST /api/production/repacking/resorting-logs/save`
  - **Guard**: Edit access to `Quality Control`
  - **Body**: `{ "kind", "items": [ { "source_key", "depth", "resorting_date", "opening_packs", "ok_qty", "rejected", "remarks" } ] }` — Validates contiguous depths and opening/balance continuity, atomically upserting rows and pruning trailing orphans.

#### Packing Conversions Router (`/api/production/repacking/packing-conversions`)
- `GET /api/production/repacking/packing-conversions` & `GET /{conversion_id}`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `entry_date`, `from_date`, `to_date`, `batch_id`, `bottle_id`, `pack_type`, `search`, `status`, `page`, `page_size`
- `POST /`, `PUT /{conversion_id}`, `POST /{conversion_id}/legs`, `DELETE /{conversion_id}/legs/{leg_id}`, `PATCH /{conversion_id}/status`, `DELETE /{conversion_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Purpose**: Full CRUD for multi-leg packing conversions with server-computed waterfall balances and `'pending'`/`'completed'` transition validation.

#### Returned Stock Router (`/api/production/repacking/returned-stock`)
- `GET /api/production/repacking/returned-stock` & `GET /{header_id}`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `from_date`, `to_date`, `bottle_id`, `batch_id`, `defect_ids`, `search`, `status`, `page`, `page_size`
- `POST /`, `POST /save`, `PUT /{header_id}`, `DELETE /{header_id}`, `DELETE /by-entry/{entry_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Purpose**: CRUD and multi-day batch sync for `sqc.returned_stock_headers` and `sqc.returned_stock_defects`.

#### PDI Router (`/api/production/repacking/pdi`)
- `GET /api/production/repacking/pdi` & `GET /{pdi_id}`
  - **Guard**: Read access to `Quality Control`
  - **Query**: `from_date`, `to_date`, `bottle_id`, `batch_id`, `search`, `status`, `page`, `page_size`
- `POST /`, `POST /save`, `PUT/PATCH /{pdi_id}`, `DELETE /{pdi_id}`, `DELETE /by-entry/{entry_id}`
  - **Guard**: Edit access to `Quality Control`
  - **Purpose**: CRUD and multi-day batch sync for `sqc.pdi`.

---

## 7. Authentication, Roles & Security

### User Identification & Verification
Sign-in resolution is handled by [`find_user_by_identifier`](file:///d:/V10/production-planningV05/Backend/app/api/auth.py):
1. **Employee ID**: Exact match against `auth.users.employee_id`.
2. **Email Address**: Case-insensitive match (`func.lower(AuthUser.email) == email.lower()`) if an `@` symbol is detected.
3. **Mobile Phone Number**: Stripped digit match against `auth.users.phone_number`.

### Dynamic Database-Driven RBAC
Access control does not use static code roles. Instead, permissions are loaded from the database at request time:
- `auth.module_master`: Contains the catalog of modules.
- `auth.user_module_permissions`: Contains per-employee rows specifying `can_read` and `can_edit`.

Enforcement is applied via FastAPI dependencies in [`app/api/permissions.py`](file:///d:/V10/production-planningV05/Backend/app/api/permissions.py):
- `require_module_read(module_name)`: Enforces `can_read == True`.
- `require_module_edit(module_name)`: Enforces `can_read == True` and `can_edit == True`.
- `require_any_module_read([modules])`: Allows read access if user has read permission on any listed module.

### Public Signup Isolation
Anyone can invoke `POST /api/auth/signup` to register an account. However:
- Signup inserts rows into `auth.users` and `production.users`.
- **Zero permissions** are created in `auth.user_module_permissions`.
- When a newly registered user logs in, their effective permissions dictionary is empty (`{}`).
- Consequently, all functional business endpoints (`/api/production/*`) return **HTTP 403 Forbidden** until a database developer or system administrator inserts permission records into `auth.user_module_permissions`.
- The user can only access `/api/auth/me`, `/api/auth/permissions`, and change their password.

### Sessions & Lifespan
- Authenticated requests generate an opaque 32-byte URL-safe string stored in the server's in-memory dictionary `SESSIONS`.
- Implements a **sliding idle window**: Every authenticated request pushes the expiration timestamp forward by `SESSION_IDLE_TIMEOUT_DAYS` (default 30 days). Active plant operators are never logged out mid-shift.
- *Limitation*: Because `SESSIONS` is held in process memory, all sessions are invalidated whenever the backend container restarts or redeploys on Render.

---

## 8. Frontend Structure

Source code is located under `src/`.

### Directory Architecture
- `src/components/`
  - `dashboard/`: `DashboardModule` (Executive analytics dashboard: real-time KPI cards for Actual/Planned production, Variance, Weight Efficiency % WT EFF, Pieces EFF%, and Total Draw; Recharts comparative bar charts; machine draw distribution; timeline visualizer; and print-isolated view).
  - `planning/`: Calendar grid register (`ProductionPlanningPage` with Excel Import button, flagged cell count + `Jump to next`, inline flag edit/dismiss, and range clear highlights), `ImportPlanModal` (dry-run preview, resolution chips/dropdown, conflict policy toggle, gap-fill & long-gap notices), `PlanningDrawer`, `EditMachineModal`, `EndJobModal`.
  - `master-management/`: `MachinesModule`, `BottleMasterPanel`, `BottleExportPanel`, `ParentChildBottlePanel`, `PackagingMasterPanel` (CRUD interface for `hpr.packaging_master` codes and descriptions), `HolidayMasterPanel`.
  - `Cold_HotEndInsepection/`: `ColdandHotEndInspectionReport` (Hot End Inspection, Cold End Inspection, and visual Machine View tabs), `MachineView` (interactive cavity/GOB grid displaying live defect metadata, counts, and category-styled highlights).
  - `resorting/`: `ResortingModule` (Unified Resorting & Re-Packing workspace supporting Numbering, SQC/QC Hold, Resorting Logs, Repacking Entries, PDI, Packing Conversions, Returned Stock / RFC, sticky toolbars/filters, and integrated QA-F-10 / Numbering / Disposal of Non-Conformity / Monthly Draw exports). Also includes `src/preview-machine.tsx` & `preview-machine.html` for standalone MachineView previewing.
  - `quality/`:
    - `ProductionQualityMonitor`: Hourly quality checks, open-category defect logging, weight distribution, uncapped one-decimal efficiency display, SQC/QC Hold/NUM day totals, triple packaging configuration (TYPE 1, TYPE 2, and TYPE 3) with automatic carton aggregation, dual timeline splitting (Packing Timeline vs Production Timeline), pre-9 AM carry-in split row support, Lehr Out minute inputs and shift locks, and multi-page PDF / 4-sheet Excel export generation.
    - `numbering-SQC-QC-Hold`: Two-layout Numbering and SQC/QC Hold register with database persistence in schema `sqc`.
    - `QualityReport`: Machine Wise Production and Efficiency analysis.
    - `AllMachineReport`: Multi-machine cross-shift daily summary & Monthly Draw reporting.
    - `DailyMcSpeedWeightReport`: Daily machine speed and weight summary & Monthly Draw month-selector export.
  - `profile/`: User profile display, password change modal.
  - `layout/`: Top navigation bar, sidebar (`Sidebar.tsx` exposes `Resorting` and `Hot & Cold Inspection` mapped to `Quality Control`), and module tab switcher.
- `src/context/`
  - `AuthContext.tsx`: Token management, profile storage in `localStorage`, login/logout flows, and `SCREEN_MODULE_ALIASES` mapping `Resorting` and `Hot & Cold Inspection` screens to `Quality Control` permissions.
  - `ERPContext.tsx`: Module switching, active cache management, `flags` and `reloadFlags` for Excel import cell highlights, planning batch operations, and throttled cache polling (2000ms interval).
- `src/services/`
  - `planningRepository.ts`: Central data repository caching machines, bottles, configs, jobs, holidays, import flags (`getFlags`, `fetchFlags`, `deletePlanImportFlag`, `deletePlanImportFlagsRange`, `importPlanExcel`), and packaging masters; coordinates batch saving and deletes.
  - `qualityRepository.ts`: Quality defect (dynamic category sorting) and daily inspection report fetching and saving, supporting TYPE 1, TYPE 2, and TYPE 3 packaging attributes.
  - `repackingRepository.ts`: Re-packing persistence layer for Numbering, SQC/QC HOLD, Resorting Logs, Repacking Entries, PDI, Packing Conversions, and Returned Stock endpoints.
- `src/utils/`
  - `api.ts`: Centralized `fetch` wrapper injecting bearer tokens, configurable `timeoutMs` (default 30s, 120s for Excel import), `FormData` Content-Type handling, `AbortSignal` forwarding, and error formatting.
  - `defectCategories.ts`: Shared dynamic defect category priority sorting (`Critical` → `Major` → `Minor` → `Other` → future categories) and badge color styling (`styleForDefectCategory`).
  - `layerOutTimeline.ts`: Shared Lehr Out timeline utilities: `buildLayerOutTimeline` (packing slots), `layerOutInputsFromSavedPeriods` (saved period decoder), and `buildProductionTimeline` (continuous production time slots accounting for per-shift Lehr Out offsets and midnight crossings).
  - `planningCalculations.ts` & `calculations.ts`: Furnace draw, output tonnage, speed, and time estimations.
  - `reportHeader.ts`: Centralized enterprise branding utility providing corporate headers across PDF/Excel exports.
  - `exportData.ts`: Formatted dataset exports for Excel and PDF.

### Navigation & Routing
The frontend operates without a router library, using bidirectional URL hash synchronization:
- Supported hashes: `#production`, `#quality-control` (legacy `#quality`), `#hot-cold-inspection`, `#resorting`, `#master-management` (legacy `#machines`), `#settings`, `#profile`, `#dashboard`.
- Handled by `getModuleFromHash` and `setHashForModule` in `ERPContext.tsx`. Logout clears the URL hash.

### Production Hours Client-Side Field
The field `production_hours` appears in `src/data/planningSchema.ts` and `ProductionJobRow` interfaces:
- It is a **client-side computation and display helper** representing operational segment duration.
- It is never serialized or transmitted to the backend in `planningRepository._buildJobBody`.
- It does not exist as a column in the backend database.

---

## 9. Testing & CI

### Continuous Integration Pipeline
Automated through GitHub Actions (`.github/workflows/ci.yml`) on pushes to `main`:
1. **Frontend Job (`frontend-tests`)**:
   - Environment: Ubuntu latest, Bun runtime.
   - Executes: `bun install`, `bun run lint`, `bun run build`.
2. **Backend Job (`backend-tests`)**:
   - Environment: Ubuntu latest, Python 3.11.
   - Executes:
     ```bash
     pip install -r Backend/requirements.txt
     pip install pytest
     pytest Backend/tests/
     ```
3. **Container Build Job (`build-and-push`)**:
   - Triggers on successful test completion.
   - Builds frontend and backend Docker containers and pushes tagged images to GitHub Container Registry (GHCR).

### Testing Constraints & SQLite Divergence
- **CI Test Database**: The CI workflow does not spin up a PostgreSQL service container. Tests execute against isolated local SQLite files (covering `test_plan_import.py`, `test_numbering_no_defective_bottles.py`, `test_quality_row_lock.py`, `test_delete_job.py`, `test_extend_job.py`, `test_jobs_bulk_delete.py`, `test_jobs_date_filter.py`, `test_zz_bulk_job_config_validation.py`, `test_employee_master_metadata.py`, and `test_main.py`).
- **Risk**: Postgres-specific dialect behaviors (such as strict `psycopg3` type casting, `Computed(...)` generated columns, or custom schema namespaces) are not exercised in CI and can only be caught in staging/production environments.

---

## 10. Troubleshooting

### 1. HTTP 500 Internal Server Error on API Calls
- **Diagnosis**: Check Render application logs under the **Logs** tab to view the Python exception traceback.
- **Common Cause**: Mismatched data types between SQL queries and database column types (e.g. comparing `DATE` columns with string parameters or casting strings to integers in schema serializers).

### 2. Schedule Grid Auto-Save Rejection (HTTP 422)
- **Diagnosis**: Validate that `plan_date` is properly formatted (`YYYY-MM-DD`) and that `estimated_completion` has valid minute values (`00` to `59`).
- **Fix**: Verify that timestamps do not contain rounded values like `"21:60"`.

### 3. User Receives HTTP 403 Forbidden on All Modules After Signup
- **Diagnosis**: Expected behavior. Newly signed-up users are created without module permission rows in `auth.user_module_permissions`.
- **Resolution**: An administrator must insert rows into `auth.user_module_permissions` granting `can_read` and `can_edit` for the required modules.

### 4. Sessions Disconnecting Unexpectedly
- **Diagnosis**: Render free-tier or standard container restarts discard the backend process memory.
- **Resolution**: In-memory `SESSIONS` dictionary is cleared on server reboot. Re-login is required until session storage is backed by a database or Redis cache.

---

## 11. Known Issues

| Issue | Severity | Impact | Status |
| :--- | :---: | :--- | :---: |
| **`GET /health` Credential Leak** | **Critical** | Public endpoint returns `settings.DATABASE_URL` containing database host, username, and password. | **Open** *(Separate fix task in progress)* |
| **Plain-Text Password Storage** | **High** | Passwords in `auth.users` and `production.users` are stored without hashing and compared directly. | **Open** |
| **In-Memory Session Map (`SESSIONS`)** | **High** | Sessions stored in a local process dictionary; restarting container or scaling across instances logs all users out. | **Open** |
| **`AuditLogResponse.user_id` Type Mismatch** | **Medium** | Schema defines `user_id: int`, while model stores alphanumeric employee ID string (`users.employee_id`). Calling `GET /api/production/audit-logs/` triggers a 500 serialization error. | **Open** |
| **Unpinned & Duplicated Dependencies** | **Medium** | `Backend/requirements.txt` has unpinned ranges (`>=`), duplicates `pydantic-settings` 3 times, and installs both `psycopg2-binary` and `psycopg[binary]`. | **Open** |
| **CI Tests Restricted to SQLite** | **Medium** | GitHub Actions pipeline runs tests against SQLite only. PostgreSQL-specific SQL syntax and driver quirks bypass CI checks. | **Open** |
| **Public Signup Lacks Self-Service Onboarding** | **Low** | Anyone can sign up, but new accounts have no default module permissions and encounter 403 on all functional screens. | **Open** *(By Design)* |
| **`production_hours` Exists Only in Frontend** | **Low** | Present in TypeScript interfaces for grid math but absent from database tables and backend schemas. | **Documented** |

---

## Changelog
For the complete historical changelog from inception to the present, see [CHANGELOG.md](file:///d:/V10/production-planningV05/CHANGELOG.md).