//! SQLite schema (docs/CONTRACT.md §3) and connection helpers.

use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;
use std::time::{Duration, Instant};

pub const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS roots (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
  added_at INTEGER NOT NULL, last_scan_at INTEGER,
  file_count INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE, root_id INTEGER, dir TEXT NOT NULL, name TEXT NOT NULL,
  ext TEXT NOT NULL, kind TEXT NOT NULL, format TEXT NOT NULL,
  is_raw INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL,
  scan_gen INTEGER NOT NULL,
  partial_hash TEXT, full_hash TEXT,
  analyzed INTEGER NOT NULL DEFAULT 0,
  width INTEGER, height INTEGER,
  duration REAL, fps REAL, bitrate INTEGER,
  vcodec TEXT, acodec TEXT, pix_fmt TEXT, bit_depth INTEGER, hdr INTEGER,
  taken_at INTEGER, camera TEXT, has_gps INTEGER, has_exif INTEGER, orientation INTEGER,
  jpeg_quality INTEGER, sharpness REAL,
  phash TEXT, dhash TEXT, vhash TEXT,
  quality REAL, thumb TEXT, error TEXT, decision TEXT,
  ofs_optimized INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_files_size ON files(size);
CREATE INDEX IF NOT EXISTS idx_files_full ON files(full_hash);
CREATE INDEX IF NOT EXISTS idx_files_dir ON files(dir);
CREATE INDEX IF NOT EXISTS idx_files_kind ON files(kind);
CREATE INDEX IF NOT EXISTS idx_files_root ON files(root_id);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL, media TEXT NOT NULL,
  member_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL,
  reclaim_bytes INTEGER NOT NULL, keeper_id INTEGER NOT NULL,
  confidence REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL, file_id INTEGER NOT NULL,
  rank INTEGER NOT NULL, score REAL NOT NULL,
  distance INTEGER NOT NULL DEFAULT 0,
  exact_of_keeper INTEGER NOT NULL DEFAULT 0,
  auto_action TEXT NOT NULL, reasons TEXT NOT NULL,
  PRIMARY KEY (group_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_gm_file ON group_members(file_id);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY, batch TEXT NOT NULL, op TEXT NOT NULL,
  src_path TEXT NOT NULL, dst_path TEXT, size INTEGER NOT NULL,
  group_id INTEGER, at INTEGER NOT NULL, state TEXT NOT NULL, error TEXT
);
CREATE INDEX IF NOT EXISTS idx_actions_batch ON actions(batch);

CREATE TABLE IF NOT EXISTS compress_results (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, out_path TEXT,
  kind TEXT NOT NULL, status TEXT NOT NULL, reason TEXT,
  src_size INTEGER NOT NULL, src_mtime INTEGER NOT NULL,
  new_size INTEGER, new_mtime INTEGER,
  metric TEXT, score REAL, setting TEXT, elapsed_ms INTEGER,
  run_id TEXT, at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,
  args TEXT NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  last_event TEXT, summary TEXT, error TEXT
);
"#;

pub fn open(path: &Path) -> Result<Connection> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        }
    }
    let conn = Connection::open(path).with_context(|| format!("open database {}", path.display()))?;
    conn.busy_timeout(Duration::from_secs(30))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;
         PRAGMA cache_size=-262144; PRAGMA mmap_size=1073741824;",
    )?;
    migrate(&conn)?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    let v: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key='schema_version'", [], |r| r.get(0))
        .optional()?;
    if v.is_none() {
        set_meta(conn, "schema_version", &SCHEMA_VERSION.to_string())?;
    }
    Ok(())
}

pub fn get_meta(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT value FROM meta WHERE key=?1", [key], |r| r.get(0)).optional()?)
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// Batches writes into transactions, committing every `max_rows` rows or `max_wait`.
pub struct Batcher<'c> {
    conn: &'c Connection,
    rows: usize,
    max_rows: usize,
    started: Instant,
    open: bool,
}

impl<'c> Batcher<'c> {
    pub fn new(conn: &'c Connection) -> Self {
        Batcher { conn, rows: 0, max_rows: 4000, started: Instant::now(), open: false }
    }

    pub fn conn(&mut self) -> Result<&'c Connection> {
        if !self.open {
            self.conn.execute_batch("BEGIN")?;
            self.open = true;
            self.started = Instant::now();
        }
        Ok(self.conn)
    }

    pub fn row_done(&mut self) -> Result<()> {
        self.rows += 1;
        if self.rows >= self.max_rows || self.started.elapsed() > Duration::from_millis(750) {
            self.commit()?;
        }
        Ok(())
    }

    pub fn commit(&mut self) -> Result<()> {
        if self.open {
            self.conn.execute_batch("COMMIT")?;
            self.open = false;
        }
        self.rows = 0;
        Ok(())
    }
}

impl Drop for Batcher<'_> {
    fn drop(&mut self) {
        if self.open {
            let _ = self.conn.execute_batch("COMMIT");
        }
    }
}
