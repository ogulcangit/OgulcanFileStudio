//! `ofs scan`: walk → index → partial hash → full hash → analyze → group → thumbs.

use crate::analyze;
use crate::db::{self, Batcher};
use crate::events::{self, Progress};
use crate::ffmpeg::Tools;
use crate::groups::{self, GroupOpts};
use crate::hash;
use crate::media;
use crate::thumbs;
use crate::util::{self, clean_abs, is_under, now_ms, path_str};
use crate::walk::{self, Found, WalkOptions};
use anyhow::{Result, bail};
use rayon::prelude::*;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

pub struct ScanOpts {
    pub roots: Vec<String>,
    pub only: Vec<String>,
    pub sniff: bool,
    pub excludes: Vec<String>,
    pub group: GroupOpts,
    pub io_threads: usize,
}

/// Runs `work` on `pool` in parallel while the calling thread writes results to SQLite.
pub fn par_with_writer<T, R>(
    pool: &rayon::ThreadPool,
    items: &[T],
    work: impl Fn(&T) -> R + Sync,
    mut write: impl FnMut(R) -> Result<()>,
) -> Result<()>
where
    T: Sync,
    R: Send,
{
    let (tx, rx) = crossbeam_channel::bounded::<R>(2048);
    std::thread::scope(|s| {
        let work = &work;
        s.spawn(move || {
            pool.install(|| {
                items.par_iter().for_each_with(tx, |tx, it| {
                    let _ = tx.send(work(it));
                })
            })
        });
        let mut err = None;
        for r in rx.iter() {
            if err.is_none() {
                if let Err(e) = write(r) {
                    err = Some(e);
                }
            }
        }
        match err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    })
}

pub fn add_roots(conn: &Connection, roots: &[String]) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for r in roots {
        let p = clean_abs(Path::new(r));
        if !p.exists() {
            events::warn(format!("folder not found: {}", p.display()));
            continue;
        }
        let s = path_str(&p);
        conn.execute("INSERT OR IGNORE INTO roots(path, added_at) VALUES(?1, ?2)", params![s, now_ms()])?;
        out.push(s);
    }
    Ok(out)
}

pub fn run(conn: &Connection, tools: &Tools, opts: &ScanOpts, thumbs_dir: &Path) -> Result<Value> {
    let started = Instant::now();
    add_roots(conn, &opts.roots)?;
    let only_abs: Vec<String> = if opts.only.is_empty() { Vec::new() } else { add_roots(conn, &opts.only)? };
    let mut roots: Vec<(i64, String)> = {
        let mut st = conn.prepare("SELECT id, path FROM roots ORDER BY length(path)")?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?
    };
    if !only_abs.is_empty() {
        roots.retain(|(_, p)| only_abs.iter().any(|o| o.eq_ignore_ascii_case(p)));
    }
    if roots.is_empty() {
        bail!("no folders to scan — add one with --root <folder>");
    }
    // nested roots are covered by their parent walk
    let walk_roots: Vec<(i64, String)> = roots
        .iter()
        .filter(|(_, p)| !roots.iter().any(|(_, q)| q != p && is_under(p, q)))
        .cloned()
        .collect();

    // ---------- walk ----------
    events::stage("walk", "Walking folders");
    let wopts = WalkOptions::new(opts.sniff, &opts.excludes)?;
    let paths: Vec<PathBuf> = walk_roots.iter().map(|(_, p)| PathBuf::from(p)).collect();
    let found: Mutex<Vec<Found>> = Mutex::new(Vec::with_capacity(1 << 16));
    let wp = Progress::new("walk", None, None);
    let stats = walk::walk(&paths, &wopts, &wp, &|f| found.lock().unwrap().push(f));
    wp.finish();
    let found = found.into_inner().unwrap();
    events::info(format!(
        "found {} media files in {} folders ({})",
        found.len(),
        stats.dirs.load(std::sync::atomic::Ordering::Relaxed),
        util::fmt_bytes(found.iter().map(|f| f.size).sum())
    ));

    // ---------- index ----------
    events::stage("index", "Updating the index");
    let ip = Progress::new("index", Some(found.len() as u64), None);
    let existing: HashMap<String, (i64, i64, i64)> = {
        let mut st = conn.prepare("SELECT id, path, size, mtime FROM files")?;
        st.query_map([], |r| Ok((r.get::<_, String>(1)?, (r.get(0)?, r.get(2)?, r.get(3)?))))?
            .collect::<rusqlite::Result<_>>()?
    };
    let scan_gen: i64 = db::get_meta(conn, "scan_gen")?.and_then(|v| v.parse().ok()).unwrap_or(0) + 1;
    db::set_meta(conn, "scan_gen", &scan_gen.to_string())?;
    let (mut new, mut changed) = (0u64, 0u64);
    let mut seen: HashSet<i64> = HashSet::with_capacity(found.len());
    let mut seen_paths: HashSet<&Path> = HashSet::with_capacity(found.len());
    {
        let mut b = Batcher::new(conn);
        for f in &found {
            if !seen_paths.insert(f.path.as_path()) {
                continue;
            }
            let ps = path_str(&f.path);
            let root_id = walk_roots[f.root_idx].0;
            match existing.get(&ps) {
                Some(&(id, size, mtime)) if size == f.size as i64 && mtime == f.mtime => {
                    seen.insert(id);
                }
                Some(&(id, _, _)) => {
                    seen.insert(id);
                    b.conn()?
                        .prepare_cached(
                            "UPDATE files SET size=?2, mtime=?3, root_id=?4, kind=?5, format=?6, is_raw=?7, scan_gen=?8,
                             partial_hash=NULL, full_hash=NULL, analyzed=0, width=NULL, height=NULL, duration=NULL,
                             fps=NULL, bitrate=NULL, vcodec=NULL, acodec=NULL, pix_fmt=NULL, bit_depth=NULL, hdr=NULL,
                             taken_at=NULL, camera=NULL, has_gps=NULL, has_exif=NULL, orientation=NULL,
                             jpeg_quality=NULL, sharpness=NULL, phash=NULL, dhash=NULL, vhash=NULL, quality=NULL,
                             thumb=NULL, error=NULL, decision=NULL, ofs_optimized=0 WHERE id=?1",
                        )?
                        .execute(params![
                            id,
                            f.size as i64,
                            f.mtime,
                            root_id,
                            f.mt.kind.as_str(),
                            f.mt.format,
                            f.mt.is_raw,
                            scan_gen
                        ])?;
                    b.row_done()?;
                    changed += 1;
                }
                None => {
                    let dir = f.path.parent().map(path_str).unwrap_or_default();
                    let name = f.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    b.conn()?
                        .prepare_cached(
                            "INSERT INTO files(path, root_id, dir, name, ext, kind, format, is_raw, size, mtime, scan_gen)
                             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                        )?
                        .execute(params![
                            ps,
                            root_id,
                            dir,
                            name,
                            f.ext,
                            f.mt.kind.as_str(),
                            f.mt.format,
                            f.mt.is_raw,
                            f.size as i64,
                            f.mtime,
                            scan_gen
                        ])?;
                    b.row_done()?;
                    new += 1;
                }
            }
            ip.tick(1, 0, None);
        }
        // rows under the scanned roots that were not found any more
        let mut removed = 0u64;
        for (path, &(id, _, _)) in &existing {
            if !seen.contains(&id) && roots.iter().any(|(_, r)| is_under(path, r)) {
                let c = b.conn()?;
                c.prepare_cached("DELETE FROM files WHERE id=?1")?.execute([id])?;
                c.prepare_cached("DELETE FROM group_members WHERE file_id=?1")?.execute([id])?;
                b.row_done()?;
                removed += 1;
            }
        }
        b.commit()?;
        db::set_meta(conn, "last_removed", &removed.to_string())?;
    }
    ip.finish();
    let removed: u64 = db::get_meta(conn, "last_removed")?.and_then(|v| v.parse().ok()).unwrap_or(0);

    let io_pool = rayon::ThreadPoolBuilder::new().num_threads(opts.io_threads.max(1)).build()?;

    // ---------- partial hash ----------
    events::stage("partial-hash", "Fingerprinting same-size files");
    let todo: Vec<(i64, String, i64)> = {
        let mut st = conn.prepare(
            "SELECT id, path, size FROM files WHERE partial_hash IS NULL AND size > 0
               AND size IN (SELECT size FROM files WHERE size > 0 GROUP BY size HAVING COUNT(*) > 1)
             ORDER BY path",
        )?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?
    };
    let pp = Progress::new("partial-hash", Some(todo.len() as u64), None);
    {
        let mut b = Batcher::new(conn);
        par_with_writer(
            &io_pool,
            &todo,
            |(id, path, size)| {
                let r = hash::partial_hash(Path::new(path), *size as u64);
                pp.tick(1, (*size as u64).min(hash::SAMPLE * 2), None);
                (*id, r)
            },
            |(id, r)| {
                match r {
                    Ok(p) => {
                        b.conn()?
                            .prepare_cached("UPDATE files SET partial_hash=?2, full_hash=COALESCE(?3, full_hash) WHERE id=?1")?
                            .execute(params![id, p.partial, p.full])?;
                    }
                    Err(e) => {
                        b.conn()?.prepare_cached("UPDATE files SET error=?2 WHERE id=?1")?.execute(params![id, format!("read failed: {e}")])?;
                    }
                }
                b.row_done()
            },
        )?;
        b.commit()?;
    }
    pp.finish();

    // ---------- full hash ----------
    events::stage("full-hash", "Confirming exact duplicates");
    let todo: Vec<(i64, String, i64)> = {
        let mut st = conn.prepare(
            "SELECT id, path, size FROM files WHERE full_hash IS NULL AND partial_hash IS NOT NULL
               AND (size, partial_hash) IN (SELECT size, partial_hash FROM files WHERE partial_hash IS NOT NULL
                                            GROUP BY size, partial_hash HAVING COUNT(*) > 1)
             ORDER BY path",
        )?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?
    };
    let total_bytes: u64 = todo.iter().map(|t| t.2 as u64).sum();
    let fp = Progress::new("full-hash", Some(todo.len() as u64), Some(total_bytes));
    {
        let mut b = Batcher::new(conn);
        par_with_writer(
            &io_pool,
            &todo,
            |(id, path, _)| {
                let r = hash::full_hash(Path::new(path), &|n| fp.tick(0, n, None));
                fp.tick(1, 0, Some(path));
                (*id, r)
            },
            |(id, r)| {
                if let Ok(h) = r {
                    b.conn()?.prepare_cached("UPDATE files SET full_hash=?2 WHERE id=?1")?.execute(params![id, h])?;
                    b.row_done()?;
                }
                Ok(())
            },
        )?;
        b.commit()?;
    }
    fp.finish();

    // ---------- analyze ----------
    let mut errors = 0u64;
    if opts.group.similar {
        errors = analyze_pending(conn, tools)?;
    }

    // ---------- group ----------
    let gsum = groups::rebuild(conn, &opts.group)?;

    // ---------- thumbs ----------
    thumbs::run(conn, tools, thumbs_dir, None, false)?;

    // ---------- summary ----------
    let now = now_ms();
    conn.execute(
        "UPDATE roots SET last_scan_at=?1,
           file_count=(SELECT COUNT(*) FROM files WHERE root_id=roots.id),
           total_bytes=(SELECT COALESCE(SUM(size),0) FROM files WHERE root_id=roots.id)",
        [now],
    )?;
    db::set_meta(conn, "last_scan_at", &now.to_string())?;
    let (files, images, videos, bytes): (i64, i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(kind='image'),0), COALESCE(SUM(kind='video'),0), COALESCE(SUM(size),0) FROM files",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let errs: i64 = conn.query_row("SELECT COUNT(*) FROM files WHERE error IS NOT NULL", [], |r| r.get(0))?;
    let _ = errors;
    let mut out = json!({
        "files": files, "new": new, "changed": changed, "removed": removed,
        "images": images, "videos": videos, "bytes": bytes, "errors": errs,
        "elapsed_ms": started.elapsed().as_millis() as u64,
    });
    if let (Some(o), Some(g)) = (out.as_object_mut(), gsum.as_object()) {
        for (k, v) in g {
            o.insert(k.clone(), v.clone());
        }
    }
    Ok(out)
}

/// Analyzes every file not yet at the current analysis version (one per exact-duplicate set).
pub fn analyze_pending(conn: &Connection, tools: &Tools) -> Result<u64> {
    events::stage("analyze", "Analyzing photos and videos");
    let rows: Vec<(i64, String, String, String, i64, Option<String>)> = {
        let mut st = conn.prepare(
            "SELECT id, path, ext, format, size, full_hash FROM files WHERE analyzed < ?1 AND size > 0 ORDER BY path",
        )?;
        st.query_map([analyze::VERSION], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    let done_hashes: HashSet<String> = {
        let mut st = conn.prepare("SELECT DISTINCT full_hash FROM files WHERE analyzed = ?1 AND full_hash IS NOT NULL")?;
        st.query_map([analyze::VERSION], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
    };
    let mut picked: HashSet<&str> = HashSet::new();
    let todo: Vec<&(i64, String, String, String, i64, Option<String>)> = rows
        .iter()
        .filter(|r| match r.5.as_deref() {
            Some(h) => !done_hashes.contains(h) && picked.insert(h),
            None => true,
        })
        .collect();
    let bytes: u64 = todo.iter().map(|r| r.4 as u64).sum();
    let ap = Progress::new("analyze", Some(todo.len() as u64), Some(bytes));
    let mut errors = 0u64;
    let pool = rayon::ThreadPoolBuilder::new().num_threads(rayon::current_num_threads()).build()?;
    {
        let mut b = Batcher::new(conn);
        par_with_writer(
            &pool,
            &todo,
            |r| {
                let (id, path, ext, format, size, _) = r;
                let mt = media::from_ext(ext).or_else(|| media::from_ext(format));
                let a = match mt {
                    Some(mt) => analyze::analyze(Path::new(path), &mt, *size, tools, true),
                    None => analyze::Analysis { error: Some("unknown media type".into()), ..Default::default() },
                };
                ap.tick(1, *size as u64, Some(path));
                (*id, a)
            },
            |(id, a)| {
                if a.error.is_some() {
                    errors += 1;
                }
                analyze::write(b.conn()?, id, &a)?;
                b.row_done()
            },
        )?;
        b.commit()?;
    }
    ap.finish();
    let copied = analyze::copy_to_exact_siblings(conn)?;
    if copied > 0 {
        events::info(format!("reused analysis for {copied} exact copies"));
    }
    Ok(errors)
}
