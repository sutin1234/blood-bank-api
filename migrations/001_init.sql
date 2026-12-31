-- 001_init.sql — core Blood Bank tables (SQLite)
-- Runtime source of truth: src/repositories/migrations.blood (version 1)

CREATE TABLE donors (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    blood_type TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT ''
);

CREATE TABLE donations (
    id INTEGER PRIMARY KEY,
    donor_id INTEGER NOT NULL REFERENCES donors(id),
    units INTEGER NOT NULL CHECK (units > 0),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE blood_requests (
    id INTEGER PRIMARY KEY,
    patient_name TEXT NOT NULL,
    blood_type TEXT NOT NULL,
    units INTEGER NOT NULL CHECK (units > 0),
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
