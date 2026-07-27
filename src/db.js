import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DB_PATH, DOCS_DIR, DATA_DIR } from './config.js';

/**
 * Schema is applied with `CREATE TABLE IF NOT EXISTS` and a `user_version`
 * counter, so opening an older database upgrades it in place. Bump SCHEMA_VERSION
 * and add a step to `MIGRATIONS` when the shape changes.
 */
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  project_number       TEXT    NOT NULL UNIQUE,
  project_name         TEXT    NOT NULL,
  project_manager      TEXT    NOT NULL DEFAULT '',
  estimated_value      REAL,
  estimated_order_date TEXT,
  status               TEXT    NOT NULL DEFAULT 'Lead',
  created_at           TEXT    NOT NULL,
  updated_at           TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
CREATE INDEX IF NOT EXISTS idx_projects_order_date ON projects(estimated_order_date);

-- One row per project per role (specifier / main_contractor / tiling_contractor).
CREATE TABLE IF NOT EXISTS contacts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role         TEXT    NOT NULL,
  company      TEXT    NOT NULL DEFAULT '',
  contact_name TEXT    NOT NULL DEFAULT '',
  email        TEXT    NOT NULL DEFAULT '',
  phone        TEXT    NOT NULL DEFAULT '',
  updated_at   TEXT    NOT NULL,
  UNIQUE(project_id, role)
);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  author     TEXT    NOT NULL DEFAULT '',
  body       TEXT    NOT NULL,
  created_at TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comments_project ON comments(project_id, created_at DESC);

-- stored_name is the generated filename on disk; filename is what the user saw.
CREATE TABLE IF NOT EXISTS documents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  filename    TEXT    NOT NULL,
  stored_name TEXT    NOT NULL,
  mime        TEXT    NOT NULL DEFAULT 'application/octet-stream',
  size        INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id, created_at DESC);

-- A recurring (or one-off) scheduled touchpoint aimed at one role on one project.
CREATE TABLE IF NOT EXISTS reminders (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role          TEXT    NOT NULL,
  title         TEXT    NOT NULL,
  frequency     TEXT    NOT NULL DEFAULT 'monthly',
  interval_days INTEGER,
  anchor_day    INTEGER,
  subject       TEXT    NOT NULL,
  body          TEXT    NOT NULL,
  next_due      TEXT    NOT NULL,
  last_run      TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(active, next_due);
CREATE INDEX IF NOT EXISTS idx_reminders_project ON reminders(project_id);

-- Drafted emails waiting to be reviewed and sent. The unique index is what stops
-- the scheduler drafting the same reminder twice for the same due date.
CREATE TABLE IF NOT EXISTS email_drafts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  reminder_id INTEGER REFERENCES reminders(id) ON DELETE SET NULL,
  role        TEXT    NOT NULL DEFAULT '',
  to_name     TEXT    NOT NULL DEFAULT '',
  to_email    TEXT    NOT NULL DEFAULT '',
  subject     TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'draft',
  due_date    TEXT,
  created_at  TEXT    NOT NULL,
  sent_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_drafts_status ON email_drafts(status, due_date);
CREATE INDEX IF NOT EXISTS idx_drafts_project ON email_drafts(project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_drafts_unique_run
  ON email_drafts(reminder_id, due_date) WHERE reminder_id IS NOT NULL;
`;

/** Applied in order for databases created before the current SCHEMA_VERSION. */
const MIGRATIONS = [
  // v1 is the baseline created by SCHEMA above.
];

let db = null;

export function getDb() {
  if (!db) db = openDb();
  return db;
}

export function openDb(dbPath = DB_PATH, { dirs = true } = {}) {
  if (dirs) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(DOCS_DIR, { recursive: true });
  } else if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const conn = new DatabaseSync(dbPath);
  // WAL keeps reads working while a write is in flight; foreign keys make the
  // ON DELETE CASCADE clauses above actually fire.
  conn.exec('PRAGMA journal_mode = WAL');
  conn.exec('PRAGMA foreign_keys = ON');
  conn.exec('PRAGMA busy_timeout = 5000');
  conn.exec(SCHEMA);

  const current = conn.prepare('PRAGMA user_version').get().user_version ?? 0;
  if (current < SCHEMA_VERSION) {
    for (let v = current; v < SCHEMA_VERSION; v++) {
      const step = MIGRATIONS[v];
      if (typeof step === 'function') step(conn);
    }
    conn.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  return conn;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/** Runs `fn` inside a transaction, rolling back if it throws. */
export function transaction(conn, fn) {
  conn.exec('BEGIN');
  try {
    const result = fn();
    conn.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // A rollback failure would mask the real error; the original throw matters more.
    }
    throw err;
  }
}
