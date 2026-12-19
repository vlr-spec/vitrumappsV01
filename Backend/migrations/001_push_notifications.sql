-- Idempotent PostgreSQL migration for Web Push notifications & Hot/Cold defect alerts.
-- Safe to run repeatedly on PostgreSQL / AWS RDS; SQLite local/test DBs create these
-- automatically via Base.metadata.create_all(bind=engine).

CREATE SCHEMA IF NOT EXISTS hpr;

CREATE TABLE IF NOT EXISTS hpr.push_subscriptions (
    id SERIAL PRIMARY KEY,
    user_id VARCHAR(100) NOT NULL,
    endpoint VARCHAR(1000) NOT NULL UNIQUE,
    p256dh VARCHAR(500) NOT NULL,
    auth VARCHAR(255) NOT NULL,
    user_agent VARCHAR(500) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS ix_hpr_push_subscriptions_user_id
    ON hpr.push_subscriptions (user_id);

CREATE TABLE IF NOT EXISTS hpr.defect_alerts (
    id SERIAL PRIMARY KEY,
    machine_no INTEGER NOT NULL,
    section_no INTEGER NOT NULL,
    cavity VARCHAR(20) NOT NULL,
    defect_type VARCHAR(500) NOT NULL,
    mould VARCHAR(100) NULL,
    remark TEXT NULL,
    note TEXT NULL,
    defects_json TEXT NULL,
    inspection_date DATE NOT NULL,
    shift VARCHAR(30) NOT NULL,
    hour_slot VARCHAR(20) NOT NULL,
    sent_by VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_hpr_defect_alerts_machine_date
    ON hpr.defect_alerts (machine_no, inspection_date);

CREATE INDEX IF NOT EXISTS ix_hpr_defect_alerts_sent_by
    ON hpr.defect_alerts (sent_by);

CREATE TABLE IF NOT EXISTS hpr.defect_alert_deliveries (
    id SERIAL PRIMARY KEY,
    alert_id INTEGER NOT NULL REFERENCES hpr.defect_alerts(id) ON DELETE CASCADE,
    user_id VARCHAR(100) NOT NULL,
    status VARCHAR(50) NOT NULL,
    error TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_hpr_defect_alert_deliveries_alert_id
    ON hpr.defect_alert_deliveries (alert_id);

CREATE INDEX IF NOT EXISTS ix_hpr_defect_alert_deliveries_user_id
    ON hpr.defect_alert_deliveries (user_id);
