# Excel Production Plan Import Feature — Complete Technical Changelog

> **Temporary Documentation File**
> This document catalogs every new file added and every modification made across existing backend and frontend files for the **Excel Production Plan Import** feature (including dry-run preview, resolution workflow, gap filling, long-gap capping, flagged cells, set-based overwrite optimization, and configuration/API helpers), with exact line numbers, code blocks, and detailed explanations.

---

## Table of Contents

1. [Overview & Architecture](#1-overview--architecture)
2. [New Files Added (3 Files)](#2-new-files-added-3-files)
   - [2.1 `Backend/app/services/plan_import.py`](#21-backendappservicesplan_importpy-788-lines)
   - [2.2 `src/components/planning/ImportPlanModal.tsx`](#22-srccomponentsplanningimportplanmodaltx-810-lines)
   - [2.3 `Backend/tests/test_plan_import.py`](#23-backendteststest_plan_importpy-3692-lines)
3. [Modified Backend Files (6 Files)](#3-modified-backend-files-6-files)
   - [3.1 `Backend/app/models/job.py`](#31-backendappmodelsjobpy)
   - [3.2 `Backend/app/schemas/job.py`](#32-backendappschemasjobpy)
   - [3.3 `Backend/app/api/production/jobs.py`](#33-backendappapiproductionjobsby)
   - [3.4 `Backend/app/main.py`](#34-backendappmainpy)
   - [3.5 `Backend/app/core/config.py`](#35-backendappcoreconfigpy)
   - [3.6 `Backend/requirements.txt`](#36-backendrequirementstxt)
4. [Modified Frontend Files (5 Files)](#4-modified-frontend-files-5-files)
   - [4.1 `src/utils/api.ts`](#41-srcutilsapits)
   - [4.2 `src/services/planningRepository.ts`](#42-srcservicesplanningrepositoryts)
   - [4.3 `src/context/ERPContext.tsx`](#43-srccontexterpcontexttsx)
   - [4.4 `src/index.css`](#44-srcindexcss)
   - [4.5 `src/components/planning/ProductionPlanningPage.tsx`](#45-srccomponentsplanningproductionplanningpagetsx)
5. [Unchanged Original Code Guarantees](#5-unchanged-original-code-guarantees)

---

## 1. Overview & Architecture

The Excel Import feature enables authorized planners (`MODULE_PRODUCTION_PLANNING` edit permission) to upload `.xlsx` production planning schedules directly into the Production Planning grid:

1. **Dry-Run Preview (`dry_run=true`)**: Executes 5 set-based upfront `SELECT` queries, parses machine columns dynamically (`Machine 1`..`Machine 4`), fuzzy-matches bottle names, checks configurations, computes spans (gap filling + trailing cap + long-gap cap), and returns a detailed preview report without writing to the database.
2. **Interactive Resolution (`ImportPlanModal.tsx`)**: Unmatched bottles are listed with up to 3 fuzzy suggestions and a searchable machine-filtered bottle dropdown. Choosing a bottle triggers a debounced re-analysis (`dry_run=true` with `resolutions` payload).
3. **Unresolved Flag Persistence (`plan_import_flags`)**: Any cell left unresolved is stored in `plan_import_flags` and highlighted in faint red on the planning grid (`Jump to next` toolbar badge + inline edit/dismiss buttons + `Clear highlights` range action). Creating, extending, bulk-creating, or deleting a job automatically clears matching flags.
4. **Original Job Creation Parity**:
   - Job IDs are allocated strictly via `generate_next_job_id(db, machine_no)` + `db.add(JobMaster(job_id=...)); db.flush()` — one ID per named cell (continuation/gap-filled days share the same `job_id`).
   - Metrics match manual `create_job`: `quantity = speed * gob * 1440`, `draw = (quantity * weight) / 1_000_000`, `required_bottles = quantity`, and `estimated_completion` matches frontend `buildRow` / `_buildCompletionTime`.
5. **Fast Set-Based Overwrite (`mode="overwrite"`)**: Batches `JobPackaging` & `ProductionJob` deletes via `tuple_(...).in_(chunk)`, bulk in-place updates via `db.bulk_update_mappings`, batch inserts via `db.add_all`, and set-based orphan `JobMaster`/`JobPackaging` cleanup — scaling SQL statement count with runs, not days (~65 statements vs ~465 for a 111-day overwrite).

---

## 2. New Files Added (3 Files)

### 2.1 `Backend/app/services/plan_import.py` (788 lines)

Core backend service handling Excel parsing, matching, span computation, validation, and transactional persistence.

| Lines | Symbol / Section | Detailed Description |
| :--- | :--- | :--- |
| **1–26** | Imports | Imports `calendar`, `difflib`, `io`, `math`, `re`, `openpyxl`, `HTTPException`, SQLAlchemy `tuple_`, `IntegrityError`, models (`HolidayMaster`, `JobMaster`, `JobPackaging`, `PlanImportFlag`, `ProductionJob`, `generate_next_job_id`, `MachineMaster`, `BottleConfiguration`, `BottleMaster`), and `PlanImportResolution`. |
| **28–31** | Constants | Defines `TRAILING_SPAN_DAYS = 3` (max days for trailing/capped spans) and `LONG_GAP_EMPTY_ROWS = 10` (threshold of empty calendar days before long-gap capping activates). |
| **34–46** | `to_date(v)` | Parses Excel cell dates (`datetime`, `date`, or string formats `%d-%b-%y`, `%d-%b-%Y`, `%d/%m/%Y`, `%d-%m-%Y`, `%Y-%m-%d`). |
| **49–97** | `compute_estimated_completion(...)` | Replicates frontend `buildRow` + `_buildCompletionTime` logic to compute `estimated_completion` (`07:00` full-day -> same day `07:00:00`, partial/shifted rollover if `c_time < s_time`). |
| **100–102** | `normalize(s)` | Strips all characters except lowercase alphanumerics and `@` (`re.sub(r"[^a-z0-9@]", "", ...)`). |
| **105–129** | `close_matches(text, bottle_lookup, n=3)` | Uses `difflib.get_close_matches` (cutoff `0.4`) against raw bottle names first, falling back to normalized names, returning up to 3 `{bottle_id, name}` dicts. |
| **132–220** | `parse_plan_sheet(ws, bottle_lookup, holidays)` | Scans rows 1–15 to locate the header row containing `Machine <n>` columns and `Date` column (no hardcoded letters). Iterates rows: skips blank cells, deduplicates `(plan_date, machine_no)` with warning, matches `bottle_lookup.get(normalize(text))`, appends unmatched cells to `flags` with suggestions, and emits Sunday/Holiday warnings. Returns `(jobs, flags, warnings, seen_date_machine)`. |
| **223–232** | `build_bottle_lookup` / `build_holiday_lookup` | Standalone helper builders for `BottleMaster` and `HolidayMaster`. |
| **235–269** | `execute_plan_import` (Upfront Set Queries) | Executes 4 upfront `SELECT` queries (`BottleMaster`, `HolidayMaster`, `BottleConfiguration` sorted descending by `section` per `(machine_no, bottle_id)`, and `MachineMaster`) so zero queries run in parsing/matching loops. |
| **271–291** | Resolution Validation | Normalizes incoming `resolutions` and validates every `bottle_id` exists in `bottle_by_id` (raises HTTP `422` if missing). |
| **293–326** | Workbook Parsing & Resolution Merge | Loads workbook via `openpyxl.load_workbook(..., data_only=True)`, calls `parse_plan_sheet`, merges resolved cells into `raw_jobs`, warns on unused resolutions, and sorts `raw_jobs` by `(machine_no, plan_date)`. |
| **328–346** | Configuration Filtering | Checks `configs_by_mb[(machine_no, bottle_id)]`. Picks the highest configured `section` (`available_cfgs[0]`). Unconfigured items are downgraded to `flags` with `reason: "not_configured"` and emit a warning. |
| **348–389** | Span Building & Long-Gap Cap | Collects all non-empty cell dates per machine (`non_empty_dates_by_machine`). If `next_date` exists: computes `uncapped_end = min(next_date - 1 day, month_end)` and `empty_rows = (uncapped_end - p_date).days`. If `empty_rows >= LONG_GAP_EMPTY_ROWS (10)`, caps `span_end` to `min(p_date + 2 days, month_end)` and emits warning `"Machine {m_no}: '{original_text}' on {p_date} fills only {len(span_days)} days (next name is on {next_date})"`. If no `next_date` exists, caps to `TRAILING_SPAN_DAYS (3)` bounded by `month_end`. |
| **391–410** | Existing Jobs Query (Query #5) | Queries all existing `ProductionJob` rows covering `(min_span_date..max_span_date, machines_in_sheet)` in ONE `SELECT` query, grouped into `existing_rows_by_day[(plan_date, machine_no)]`. |
| **412–522** | Per-Machine Loop & `mode == "skip"` | Calculates `gob`, `speed`, `weight`, `calculated_qty`, `calculated_draw`, `hourly_qty`. In `skip` mode: if the named cell already has a job, skips the whole span (`skipped_existing += len(span_days)`); stops gap-filling if a gap day is occupied and emits warning `"fill stopped at {gap_d} Machine {m_no}: a job already exists"`. When `not dry_run`, allocates one `job_id` per span via `generate_next_job_id` + `JobMaster` + `flush` (raising 409 on collision) and batch-inserts the span via `db.add_all(jobs_to_add); db.flush()`. |
| **523–653** | `mode == "overwrite"` Collector Loop | Reuses `r0.job_id` on the named date **only** when `len(named_existing) == 1`, `r0.status != "Completed"`, `r0.bottle_id == b_id`, and `r0.section == cfg.section`. Skips any `"Completed"` day with warning `"completed job not overwritten on {d_day} Machine {m_no}"`. Allocates a new `job_id` once per run when needed. Collects: (b) same-section in-place updates into `overwrite_update_mappings` (plus `JobPackaging` delete keys if `bottle_id` changed, and `lost_row_job_ids` if `job_id` changed); (c) different-section/multi-row replacements into `overwrite_packaging_keys_to_delete`, `overwrite_job_keys_to_delete` (calling `db.expunge(r)`), `lost_row_job_ids`, and `overwrite_jobs_to_insert`; (d) empty days into `overwrite_jobs_to_insert`. |
| **654–757** | Batched Persistence & Rollback | Inside `try ... except IntegrityError (409) ... except Exception (rollback)`: (1) deletes `JobPackaging` then `ProductionJob` via 4-col `tuple_(...).in_(chunk)` (500/chunk) + single `db.flush()`; (2) `db.bulk_update_mappings(ProductionJob, chunk)` + `flush`; (3) `db.add_all(overwrite_jobs_to_insert)` + `flush`; (4) set-based orphan cleanup (one `SELECT DISTINCT job_id` over `lost_row_job_ids`, then bulk `DELETE` on `JobPackaging` & `JobMaster` for unreferenced IDs); (5) exact `(plan_date, machine_no)` flag deletion via `tuple_(...).in_(chunk)` for `all_cleared_cells | flag_cells` + batch insert of unresolved `flags`; (6) `db.commit()`. In `dry_run`, calls `db.rollback()`. |
| **758–788** | Summary Report Construction | Returns `dry_run`, `imported`, `filled_days`, `overwritten_days`, `skipped_existing`, `flagged`, `resolved`, `flagged_cells`, `warnings`, `imported_from`, and `imported_to`. |

---

### 2.2 `src/components/planning/ImportPlanModal.tsx` (810 lines)

Interactive React modal for previewing Excel schedules, resolving unmatched bottles, switching conflict policy, and confirming import.

| Lines | Symbol / Block | Detailed Description |
| :--- | :--- | :--- |
| **1–49** | Imports, Props & `normalizeSuggestion` | Defines `ImportPlanModalProps`, `NormalizedSuggestion`, and `normalizeSuggestion()` (handles legacy string suggestions and `{ bottle_id, name }` objects). |
| **51–110** | State & Bottle Lookups | Manages `mode` (`'skip' \| 'overwrite'`), `isAnalyzing`, `isRechecking`, `isSubmitting`, `report`, `error`, `resolutions` (`"YYYY-MM-DD\|machine_no" -> bottle_id`), `allFlaggedCells`, and searchable dropdown state (`openDropdownKey`, `dropdownSearch`). Uses `reqSeqRef` and `previewAbortControllerRef` to cancel stale dry-run requests. |
| **112–239** | `executeDryRun` & Lifecycle Effects | Triggers initial `dry_run=true` on file open (`120s` timeout via `planningRepository.importPlanExcel`), preserves initial `allFlaggedCells`, handles Esc key close/dropdown dismiss, and debounces (`300ms`) re-validation when `resolutions` or `mode` changes. |
| **240–316** | Resolution & Submit Handlers | `handleToggleSuggestion`, `handleSelectBottle`, `handleClearResolution`, `handleClose` (aborts in-flight preview), and `handleConfirm` (calls `dry_run=false`; on network/timeout error refreshes grid/flags and warns user to check grid before retrying). |
| **319–489** | Modal Header, Date Range, Stat Cards & Conflict Policy | Shows file name/size, `imported_from`–`imported_to` range, 3 summary cards (`Jobs to Import` incl. gap-filled & replaced counts, `Existing Jobs`, `Need Bottle`), and `Skip` vs `Overwrite` radio toggle. |
| **491–750** | Flagged Cells Resolution Table | Renders scrollable table of `allFlaggedCells` with date, machine, Excel text (shows `→ Selected Bottle` badge when resolved), `"not_configured"` badge or clickable fuzzy suggestion pills, searchable `"Other bottle…"` dropdown filtered by machine, and `"Clear"` action. |
| **752–810** | Planning Notices & Footer | Renders `Planning Notices (N)` warning list (Sundays, holidays, stopped fills, long-gap caps, unconfigured warnings) and `Cancel` / `Confirm Import` footer buttons. |

---

### 2.3 `Backend/tests/test_plan_import.py` (3,692 lines)

Comprehensive isolated SQLite test suite (`test_plan_import.db` via `os.environ["DATABASE_URL"]` before app import; zero real DB or `TestClient(app)` usage).

| Lines | Section | Scope Covered (80+ test cases in this file) |
| :--- | :--- | :--- |
| **1–149** | Test Harness Setup | Forces SQLite temp DB (`test_plan_import.db`), overrides `get_current_user` & `load_permissions`, seeds 4 machines, 7 bottles, 15 bottle configurations, and 1 holiday, with `clean_jobs_and_flags` autouse cleanup. |
| **150–180** | Section 1: Parsing Helpers | Unit tests for `to_date`, `normalize`, `close_matches`, `build_bottle_lookup`, `build_holiday_lookup`. |
| **181–293** | Section 2: `parse_plan_sheet` | Dynamic header detection, missing header errors, blank/non-date row skipping, duplicate cell warnings, fuzzy suggestions, Sunday & holiday warnings. |
| **294–499** | Section 3: Endpoint & Service | File validation (`.xlsx` only, `<= 5MB`), RBAC `403` for Viewer, `dry_run` isolation, `skip` vs `overwrite` behavior, orphan cleanup, `flag` CRUD, formula verification (`calculate_qty` / `draw`). |
| **500–690** | Section 4: Resolutions | Resolution merging, `resolutions` JSON parsing validation (`422`), invalid `bottle_id` rejection, unused resolution warnings, not-configured bottle downgrade. |
| **691–812** | Item 1: Flag Deletion | Single-cell vs date-range `DELETE /flags/` validation (`422`), RBAC enforcement, clearing flags on manual job create/extend/bulk-create/delete. |
| **813–1021** | Item 2: Section & Completion | Highest configured section selection, `required_bottles` & `estimated_completion` parity with frontend `buildRow` / `_buildCompletionTime` (including rollover cases). |
| **1022–1704** | Item 3 & Step 4: Serial Job IDs | `machine_no * 100 + seq` ordering matching manual creation, continuation day ID sharing, zero ID allocation on `dry_run`/skipped/empty/flagged cells, `next_sequence > 99` support without cap, `409` rollback on collision, regression of original endpoints. |
| **1705–2382** | Section 3 (a–m): Gap Filling | August 2026 pattern, Aug 4 Machine 3 start, February 2027/2028 leap year handling, skip occupied gap warning, re-import idempotency, overwrite same/different section, flag clearing on filled days. |
| **2383–3110** | Section 4 (a–l): Three Fixes & Exact Flags | Trailing span cap (`3` days bounded by month end), chunked feeding in `skip` and `overwrite` modes (`test_section4_d_chunked_feeding_overwrite`), `Completed` row skip, `JobPackaging` deletion, constant `5 SELECT` dry-run query count, and exact `tuple_` flag clearing (`test_section4_l`). |
| **3111–3692** | Section 5 (a–h): Long-Gap Cap & Set-Based Overwrite | `9` vs `10` vs `11` empty-row cap threshold, November 2026 pattern (`63` rows, `45` filled, `18` IDs), August 2026 (`119` rows, `32` IDs) unchanged, long-gap warning text vs no warning for normal trailing, unresolved flag boundary, set-based overwrite equal statement count (`30d` vs `12d` same run count) & `111-day / 18-run` bounded statement count (`< 80`), constant `5 SELECT` dry-run, and original endpoint regression. |

---

## 3. Modified Backend Files (6 Files)

### 3.1 `Backend/app/models/job.py`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Line 1** (was 1–3) | `- # pyrefly: ignore [missing-import]`<br>`- from sqlalchemy import ..., text, and_`<br>`+ from sqlalchemy import Column, BigInteger, Integer, String, Numeric, Date, DateTime, Boolean, ForeignKey, UniqueConstraint, Index, func` | Removed unused `text`, `and_` imports and stale `# pyrefly` comments. All original models (`JobMaster`, `MachineJobSequence`, `generate_next_job_id`, `ProductionJob`, `JobPackaging`) and column nullability remain completely untouched. |
| **Lines 114–129** | Added `class PlanImportFlag(Base)` | New SQLAlchemy model mapping `plan_import_flags` (`id` using `BigInteger().with_variant(Integer, "sqlite")`, `plan_date`, `machine_no`, `original_text`, `created_at`) with `UniqueConstraint("plan_date", "machine_no", name="uix_plan_import_flags_date_machine")` and `production_table_args()`. |

---

### 3.2 `Backend/app/schemas/job.py`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Lines 62–63** | `- draw: Decimal`<br>`- quantity: Decimal`<br>`+ draw: Optional[Decimal] = None`<br>`+ quantity: Optional[Decimal] = None` | Allows `ProductionJobResponse` serialization cleanly even if optional/null values are encountered during reads, while `ProductionJobCreate` (input validation) was kept untouched. |
| **Line 72** | `-         from_attributes = True` (no newline)<br>`+         from_attributes = True` | Trailing newline added before appending new schemas. |
| **Lines 75–110** | Added:<br>- `BottleSuggestion`<br>- `PlanImportFlagCell`<br>- `PlanImportResolution`<br>- `PlanImportResponse`<br>- `PlanImportFlagsResponse` | Pydantic response/request models for Excel import dry-run/commit reports (`imported`, `filled_days`, `overwritten_days`, `skipped_existing`, `flagged`, `resolved`, `flagged_cells`, `warnings`, `imported_from`, `imported_to`), suggestion items, cell resolutions, and the `/flags/` map structure. |

---

### 3.3 `Backend/app/api/production/jobs.py`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Line 1–4** | Added `import json` and FastAPI `UploadFile, File, Form, Query` imports. | Supports multipart Excel `.xlsx` upload, optional `resolutions` form field, and query parameters (`dry_run`, `mode`). |
| **Lines 13–38** | Added `PlanImportFlag`, `PlanImportResponse`, `PlanImportResolution`, `PlanImportFlagsResponse`, and `execute_plan_import` imports. | Connects the router to the import service, flag model, and schemas. |
| **Lines 216–223** (`create_job`) | `db.query(PlanImportFlag).filter(and_(PlanImportFlag.plan_date == job_in.plan_date, PlanImportFlag.machine_no == job_in.machine_no)).delete()` | Clears any unmatched-bottle red highlight flag for `(plan_date, machine_no)` when a user manually creates a job in that cell. |
| **Lines 414–420** (`create_jobs_bulk`) | Loops `cleared_keys = {(j.plan_date, j.machine_no) for j in jobs_in}` and deletes matching `PlanImportFlag` rows. | Clears import flags across all cells created via bulk save. |
| **Lines 605–609** (`extend_job`) | Deletes `PlanImportFlag` for `(new_plan, req.machine_no)`. | Clears any import flag on destination days when an existing job is extended (`+` button). |
| **Lines 821–825** (`_delete_job_slot`) | Deletes `PlanImportFlag` for `(parsed_date, machine_no)`. | Clears any import flag on the slot when deleting a job slot. |
| **Lines 888–959** (`POST /import/`) | Added `import_planning_excel(...)` endpoint | Protected by `require_module_edit(MODULE_PRODUCTION_PLANNING)`. Enforces `.xlsx` extension (`400`) and `<= 5 MB` file size (`400`). Parses optional `resolutions` JSON string into `List[PlanImportResolution]` (`422` on malformed input). Delegates to `execute_plan_import(db, content, dry_run=dry_run, mode=mode, resolutions=parsed_resolutions)`. |
| **Lines 962–992** (`GET /flags/`) | Added `get_plan_import_flags(...)` endpoint | Protected by `require_module_read`. Optional filters: `from_date`, `to_date`, `machine_no`. Returns `{ "flags": { "YYYY-MM-DD": { "<machine_no>": { "original_text": "..." } } } }`. |
| **Lines 995–1059** (`DELETE /flags/`) | Added `delete_plan_import_flags(...)` endpoint | Protected by `require_module_edit`. Supports mutually exclusive modes: single-cell (`plan_date` + `machine_no`) or date-range (`from_date` + `to_date`), returning HTTP `422` for missing/conflicting/inverted parameters and `{ "deleted": count }`. |

---

### 3.4 `Backend/app/main.py`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Line 28** | `- from app.models.job import JobMaster, ProductionJob, JobPackaging, MachineJobSequence`<br>`+ from app.models.job import JobMaster, ProductionJob, JobPackaging, MachineJobSequence, PlanImportFlag` | Registers `PlanImportFlag` on `Base.metadata` so `Base.metadata.create_all(bind=engine)` inside `initialize_database()` creates `plan_import_flags` cleanly with zero custom startup DDL. |

---

### 3.5 `Backend/app/core/config.py`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Line 16** | `- model_config = SettingsConfigDict(env_file=".env", extra="ignore")`<br>`+ model_config = SettingsConfigDict(env_file=(".env", "Backend/.env"), extra="ignore")` | Ensures Pydantic loads `Backend/.env` even when Uvicorn is launched from the repository root (`--app-dir Backend`) rather than inside `Backend/`, preventing accidental fallback to empty `vitrumglass.db` SQLite during login. |

---

### 3.6 `Backend/requirements.txt`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Lines 13–15** | Added `openpyxl>=3.1.0` and `python-multipart>=0.0.9`. | Required by `plan_import.py` to parse `.xlsx` workbooks (`openpyxl`) and FastAPI to accept multipart `UploadFile` + `Form(...)` fields (`python-multipart`). |

---

## 4. Modified Frontend Files (5 Files)

### 4.1 `src/utils/api.ts`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Line 6** | `+ export type ApiFetchOptions = RequestInit & { timeoutMs?: number };` | Extends `RequestInit` with an optional per-request `timeoutMs` override. |
| **Line 12** | `- export const apiFetch = async (endpoint: string, options: RequestInit = {}) => {`<br>`+ export const apiFetch = async (endpoint: string, options: ApiFetchOptions = {}) => {` | Accepts `ApiFetchOptions`. |
| **Line 16** | `+ const { timeoutMs, ...fetchOptions } = options;` | Strips custom `timeoutMs` so it is not forwarded to `window.fetch(...)`. |
| **Line 19** | `- "Content-Type": "application/json",`<br>`+ ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),` | Omits `Content-Type: application/json` when uploading `FormData` (e.g. Excel `.xlsx` files) so the browser sets `multipart/form-data; boundary=...` automatically. |
| **Line 25** | `- ... REQUEST_TIMEOUT_MS);`<br>`+ ... timeoutMs ?? REQUEST_TIMEOUT_MS);` | Allows callers like `importPlanExcel` to specify a longer timeout (`120000ms`) instead of failing at the default `30000ms`. |
| **Line 33** | `- response = await fetch(url, { ...options, headers, signal: controller.signal });`<br>`+ response = await fetch(url, { ...fetchOptions, headers, signal: controller.signal });` | Passes `fetchOptions` cleanly to `fetch`. |

---

### 4.2 `src/services/planningRepository.ts`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Lines 26–60** | Added TypeScript interfaces `BottleSuggestion`, `PlanImportFlagCell`, `PlanImportResolutionPayload`, `PlanImportReport`, and `PlanningFlagsMap`. | Strong typing for Excel import preview/commit payloads and date/machine flag maps. |
| **Line 66** | `+ let _flags: PlanningFlagsMap = {};` | In-memory cache of active import flags matching the repository cache pattern. |
| **Lines 313–345, 381–384** (`initialize` / reload window) | Added `apiFetch(flagsUrl)` to parallel `Promise.allSettled` fetch and populated `_flags` from `flagsRes`. | Fetches flagged cells alongside jobs in parallel whenever master data or date windows load. |
| **Lines 460–526** | Added repository methods:<br>- `getFlags()`<br>- `fetchFlags(fromDate?, toDate?)`<br>- `deletePlanImportFlag(planDate, machineNo)`<br>- `deletePlanImportFlagsRange(fromDate, toDate)`<br>- `importPlanExcel(file, dryRun, mode, resolutions, signal, timeoutMs = 120000)` | Exposes cached flags, window-scoped flag fetching, single/range flag dismissal (`DELETE /api/production/jobs/flags/`), and multipart Excel upload (`POST /api/production/jobs/import/`). |

---

### 4.3 `src/context/ERPContext.tsx`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Line 21** | Imported `PlanningFlagsMap` from `planningRepository`. | Exposes flag map typing in context interface. |
| **Lines 70–71, 956–957** | Added `flags: PlanningFlagsMap` and `reloadFlags: (from?: string, to?: string) => Promise<void>` to `ERPContextType` and provider value. | Makes import flags and reload trigger reactive across planning UI components. |
| **Line 590** | `- return jobs.reduce((sum, job) => sum + job.drawTonsPerDay, 0);`<br>`+ return jobs.reduce((sum, job) => sum + (Number(job.drawTonsPerDay) || 0), 0);` | Guards total draw metric aggregation against undefined/non-numeric values. |
| **Lines 593–602** | Implemented memoized `flags` synced on `plannerVersion` and `reloadFlags` callback. | Calls `planningRepository.fetchFlags(from, to)` and bumps `plannerVersion` to re-render grid cells. |

---

### 4.4 `src/index.css`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Lines 36–41** | Added `.cell-import-flag` utility class (`rgba(239, 68, 68, 0.12)` background and `1.5px` red inset box-shadow). | Visual red highlight indicator for grid cells whose Excel bottle names remain unmatched. |

---

### 4.5 `src/components/planning/ProductionPlanningPage.tsx`

| Location | Code Change | Detailed Explanation |
| :--- | :--- | :--- |
| **Lines 10, 25–26, 64–65** | Imported `AlertCircle`, `Upload`, `X` icons, `ImportPlanModal`, and `PlanImportReport`. | UI icons and import modal integration. |
| **Lines 368–377** | Destructured `flags, reloadFlags` from `useERP()`; added `isImportModalOpen`, `selectedImportFile`, `fileInputRef`, `currentFlagJumpIdx` states. | Tracks open modal, selected `.xlsx` file, hidden file input ref, and cyclic flag jump cursor. |
| **Lines 451–459** | Added `useEffect` calling `reloadFlags(from, to)` on date range changes. | Keeps visible flags synchronized when switching months or applying custom date filters. |
| **Lines 1267–1271** | Added `reloadFlags(curFrom, curTo)` after saving changes. | Ensures grid flags update immediately when jobs are manually edited/saved. |
| **Lines 2384–2385, 2544–2578** | Updated `formatLakh` (`number \| null \| undefined`) and `calculateTotalDrawForRow` (`Number(...) \|\| 0`, `isNaN` check). | Null-safety guards for daily totals and formatting. |
| **Lines 2609–2740** | Added flag/import helpers:<br>- `flaggedCells` (`useMemo`)<br>- `handleJumpToNextFlag`<br>- `handleFileSelect`<br>- `handleImportSuccess`<br>- `visibleFlagsCount`<br>- `handleDismissFlag`<br>- `handleClearFlagsInRange` | Computes visible unmapped cells; scrolls smoothly with temporary ring highlight on jump; guards file pick if unsaved edits exist; on import success displays toast summary, auto-switches month if imported/flagged dates fall outside the current window, or reloads jobs & flags in-place; supports single-cell and bulk range flag dismissal. |
| **Lines 2876–2978** | Toolbar UI additions:<br>- Flagged count pill + `Jump to next` button (lines 2911–2925)<br>- Hidden `<input accept=".xlsx" />` + `Import Excel` button for editors (lines 2944–2960)<br>- `Clear highlights (N)` button when `visibleFlagsCount > 0` (lines 2962–2971)<br>- Updated `Refresh` button to also call `reloadFlags` (lines 2975–2978). | Gives planners one-click access to Excel upload, flag navigation, and highlight clearing without cluttering Viewer mode. |
| **Lines 3302–3316, 3391–3416** | Grid cell (`<td>`) flag rendering:<br>- Added `id="cell-${rowIdx}-${mIdx}"`, `cell-import-flag` class, `#EF4444` left border, and tooltip (`title`).<br>- When cell has no job and `needsBottle` is true, displays italic red `flagText`, pencil quick-edit button (`openEdit`), and `×` dismiss button (`handleDismissFlag`).<br>*(Also corrected indentation at lines 2544 and 3327–3332.)* | Highlights unmatched Excel entries directly in their target date/machine cell so planners can resolve or dismiss them inline. |
| **Lines 3687–3691** | Calls `reloadFlags(curFrom, curTo)` inside delete job confirmation callback. | Keeps flags in sync after job deletion. |
| **Lines 3874–3888** | Renders `<ImportPlanModal ... />` when `isImportModalOpen && selectedImportFile` is set. | Mounts the preview/resolution modal with current window dates and `handleImportSuccess` callback. |

---

## 5. Unchanged Original Code Guarantees

- **Original Job ID Allocation**: `generate_next_job_id(db, machine_no)` in `Backend/app/models/job.py` and `JobMaster` sequence counters were not altered; the import calls the exact same allocator (1 ID per named cell).
- **Original Job Routes**: `create_job`, `create_jobs_bulk`, `reserve_next_job_id`, `get_next_job_id`, `extend_job`, `_delete_job_slot`, and `delete_jobs_bulk` keep their exact original behavior (only adding non-invasive cleanup of `PlanImportFlag` rows for affected `(plan_date, machine_no)` slots).
- **Schema Integrity**: Zero schema alterations or migrations on existing tables; `ProductionJob.draw` and `ProductionJob.quantity` remain `nullable=False`.
