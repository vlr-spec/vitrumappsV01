-- ============================================================================
-- REVIEW ONLY — DO NOT RUN AUTOMATICALLY
-- Prepared for the user and database developer to review and execute manually
-- ONLY AFTER taking a verified backup of the TEST database.
--
-- These 6 tables in schema `hpr` were previously created by application DDL /
-- migrations for the paused push-notification feature and the temporary flat
-- hourly hot-end table (`hpr.hourly_hot_end_inspections`).
-- Observed row counts in TEST DB at time of inspection:
--   hpr.defect_alert_deliveries     : 10 rows
--   hpr.defect_alert_notified       : 5 rows
--   hpr.defect_alerts               : 10 rows
--   hpr.push_subscriptions         : 2 rows
--   hpr.alert_recipients            : 0 rows
--   hpr.hourly_hot_end_inspections  : 151 rows
--
-- Note: `hotend.*` tables (`shift_reports`, `hourly_reports`, `hourly_cavities`,
-- `hourly_defects`, `job_changeovers`, `machine_cavity_config`) and master tables
-- are database-developer managed and MUST NOT be dropped.
-- ============================================================================

DROP TABLE IF EXISTS hpr.defect_alert_deliveries;
DROP TABLE IF EXISTS hpr.defect_alert_notified;
DROP TABLE IF EXISTS hpr.defect_alerts;
DROP TABLE IF EXISTS hpr.alert_recipients;
DROP TABLE IF EXISTS hpr.push_subscriptions;
DROP TABLE IF EXISTS hpr.hourly_hot_end_inspections;
