//! Parallel directory walker. Uses `std::fs::read_dir` because on Windows the
//! directory entry already carries size and mtime (no extra syscall per file).

use crate::events::{self, Progress};
use crate::media::{self, MediaType};
use crate::util;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub struct WalkOptions {
    pub sniff: bool,
    pub follow_links: bool,
    pub excludes: GlobSet,
}

impl WalkOptions {
    pub fn new(sniff: bool, excludes: &[String]) -> anyhow::Result<Self> {
        let mut b = GlobSetBuilder::new();
        for e in excludes {
            let pat = if e.contains('*') || e.contains('?') { e.clone() } else { format!("**/{e}/**") };
            b.add(GlobBuilder::new(&pat).case_insensitive(true).literal_separator(false).build()?);
        }
        Ok(WalkOptions { sniff, follow_links: false, excludes: b.build()? })
    }
}

#[derive(Debug, Clone)]
pub struct Found {
    pub path: PathBuf,
    pub size: u64,
    pub mtime: i64,
    pub ext: String,
    pub mt: MediaType,
    pub root_idx: usize,
}

const SKIP_DIRS: &[&str] = &[
    ".ofs-quarantine",
    "$recycle.bin",
    "system volume information",
    "$windows.~bt",
    "$windows.~ws",
    "windowsapps",
    ".git",
    "node_modules",
];

pub fn is_skipped_dir(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    SKIP_DIRS.contains(&l.as_str()) || l.starts_with(".trash-")
}

pub fn is_temp_name(name: &str) -> bool {
    name.contains(".ofs-tmp")
}

pub struct WalkStats {
    pub dirs: AtomicU64,
    pub errors: AtomicU64,
}

/// Walks every root in parallel on the current rayon pool, calling `sink` for each media file.
pub fn walk(roots: &[PathBuf], opts: &WalkOptions, progress: &Progress, sink: &(dyn Fn(Found) + Sync)) -> WalkStats {
    let stats = WalkStats { dirs: AtomicU64::new(0), errors: AtomicU64::new(0) };
    rayon::scope(|s| {
        for (idx, root) in roots.iter().enumerate() {
            let stats = &stats;
            match std::fs::metadata(root) {
                Ok(m) if m.is_file() => {
                    if let Some(f) = file_entry(root, &m, idx, opts) {
                        progress.tick(1, f.size, None);
                        sink(f);
                    }
                }
                Ok(_) => s.spawn(move |s| visit(s, root.clone(), idx, opts, progress, sink, stats)),
                Err(e) => {
                    events::warn(format!("cannot open {}: {e}", root.display()));
                    stats.errors.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    });
    stats
}

fn visit<'s>(
    s: &rayon::Scope<'s>,
    dir: PathBuf,
    root_idx: usize,
    opts: &'s WalkOptions,
    progress: &'s Progress,
    sink: &'s (dyn Fn(Found) + Sync),
    stats: &'s WalkStats,
) {
    stats.dirs.fetch_add(1, Ordering::Relaxed);
    let rd = match std::fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(e) => {
            stats.errors.fetch_add(1, Ordering::Relaxed);
            if stats.errors.load(Ordering::Relaxed) <= 50 {
                events::warn(format!("cannot read {}: {e}", dir.display()));
            }
            return;
        }
    };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let path = entry.path();
        if ft.is_dir() || (ft.is_symlink() && opts.follow_links && path.is_dir()) {
            if ft.is_symlink() && !opts.follow_links {
                continue;
            }
            let name = entry.file_name();
            if is_skipped_dir(&name.to_string_lossy()) || opts.excludes.is_match(&path) {
                continue;
            }
            s.spawn(move |s| visit(s, path, root_idx, opts, progress, sink, stats));
        } else if ft.is_file() {
            let Ok(meta) = entry.metadata() else { continue };
            if let Some(f) = file_entry(&path, &meta, root_idx, opts) {
                progress.tick(1, f.size, None);
                sink(f);
            }
        }
    }
}

fn file_entry(path: &Path, meta: &std::fs::Metadata, root_idx: usize, opts: &WalkOptions) -> Option<Found> {
    let name = path.file_name()?.to_string_lossy();
    if is_temp_name(&name) {
        return None;
    }
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let mt = match media::from_ext(&ext) {
        Some(mt) => mt,
        None if opts.sniff && meta.len() >= 64 => sniff_file(path)?,
        None => return None,
    };
    if !opts.excludes.is_empty() && opts.excludes.is_match(path) {
        return None;
    }
    let mtime = meta.modified().map(util::system_time_ms).unwrap_or(0);
    Some(Found { path: path.to_path_buf(), size: meta.len(), mtime, ext, mt, root_idx })
}

fn sniff_file(path: &Path) -> Option<MediaType> {
    let mut head = [0u8; 512];
    let mut f = std::fs::File::open(path).ok()?;
    let n = f.read(&mut head).ok()?;
    media::sniff(&head[..n]).map(|(mt, _)| mt)
}
