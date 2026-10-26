//! JSON-lines event stream on stdout (see docs/CONTRACT.md §2).

use serde_json::{Value, json};
use std::io::Write;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static OUT: Mutex<()> = Mutex::new(());

pub fn emit(v: Value) {
    let line = v.to_string();
    let _g = OUT.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

pub fn stage(stage: &str, label: &str) {
    emit(json!({"type":"stage","stage":stage,"label":label}));
}

pub fn info(msg: impl AsRef<str>) {
    emit(json!({"type":"log","level":"info","msg":msg.as_ref()}));
}

pub fn warn(msg: impl AsRef<str>) {
    emit(json!({"type":"log","level":"warn","msg":msg.as_ref()}));
}

pub fn error_log(msg: impl AsRef<str>) {
    emit(json!({"type":"log","level":"error","msg":msg.as_ref()}));
}

pub fn result(command: &str, mut summary: Value) {
    if let Some(o) = summary.as_object_mut() {
        o.insert("type".into(), json!("result"));
        o.insert("command".into(), json!(command));
    }
    emit(summary);
}

/// Throttled progress reporter shared by worker threads.
pub struct Progress {
    stage: String,
    total: AtomicU64,
    has_total: bool,
    bytes_total: Option<u64>,
    done: AtomicU64,
    bytes: AtomicU64,
    started: Instant,
    last: Mutex<Instant>,
    current: Mutex<String>,
}

const EVERY: Duration = Duration::from_millis(200);

impl Progress {
    pub fn new(stage: &str, total: Option<u64>, bytes_total: Option<u64>) -> Self {
        let now = Instant::now();
        Progress {
            stage: stage.to_string(),
            total: AtomicU64::new(total.unwrap_or(0)),
            has_total: total.is_some(),
            bytes_total,
            done: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            started: now,
            last: Mutex::new(now - EVERY),
            current: Mutex::new(String::new()),
        }
    }

    pub fn tick(&self, n: u64, bytes: u64, current: Option<&str>) {
        self.done.fetch_add(n, Ordering::Relaxed);
        self.bytes.fetch_add(bytes, Ordering::Relaxed);
        if let Some(c) = current {
            if let Ok(mut cur) = self.current.try_lock() {
                cur.clear();
                cur.push_str(c);
            }
        }
        let due = match self.last.try_lock() {
            Ok(mut last) if last.elapsed() >= EVERY => {
                *last = Instant::now();
                true
            }
            _ => false,
        };
        if due {
            self.emit_now();
        }
    }

    pub fn add_total(&self, n: u64) {
        self.total.fetch_add(n, Ordering::Relaxed);
    }

    pub fn done(&self) -> u64 {
        self.done.load(Ordering::Relaxed)
    }

    pub fn emit_now(&self) {
        let done = self.done.load(Ordering::Relaxed);
        let secs = self.started.elapsed().as_secs_f64().max(0.001);
        let current = self.current.lock().map(|c| c.clone()).unwrap_or_default();
        emit(json!({
            "type": "progress",
            "stage": self.stage,
            "done": done,
            "total": if self.has_total { Some(self.total.load(Ordering::Relaxed)) } else { None },
            "bytes": self.bytes.load(Ordering::Relaxed),
            "bytes_total": self.bytes_total,
            "current": if current.is_empty() { Value::Null } else { Value::String(current) },
            "rate": (done as f64 / secs * 10.0).round() / 10.0,
        }));
    }

    /// Final event for the stage so the UI always ends at 100 %.
    pub fn finish(&self) {
        self.emit_now();
    }
}
