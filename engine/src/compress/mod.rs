//! `ofs compress`: shrink photos and videos while a measured quality floor holds.

mod estimate;
mod image;
mod metric;
mod output;
mod video;

use crate::db::Batcher;
use crate::events::{self, Progress};
use crate::ffmpeg::{Caps, Tools};
use crate::media::{self, Kind};
use crate::util::{batch_id, clean_abs, is_under, now_ms, path_str};
use crate::walk::{self, WalkOptions};
use anyhow::{Result, bail};
use clap::Args;
use output::{Payload, Target};
use rayon::prelude::*;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

#[derive(Args, Clone, Debug)]
pub struct CompressArgs {
    /// Folders or files to compress (walked recursively). Default: every file in the DB.
    #[arg(long)]
    pub path: Vec<String>,
    /// Use every file in the database (default when no --path is given)
    #[arg(long)]
    pub from_db: bool,
    /// lossless | near (~2%) | safe (~5%) | max (<=10%)
    #[arg(long, default_value = "safe")]
    pub preset: String,
    #[arg(long)]
    pub no_images: bool,
    #[arg(long)]
    pub no_videos: bool,
    /// hevc | av1
    #[arg(long, default_value = "hevc")]
    pub video_codec: String,
    /// auto | nvenc | qsv | amf | cpu
    #[arg(long, default_value = "auto")]
    pub hw: String,
    /// replace | mirror
    #[arg(long, default_value = "replace")]
    pub mode: String,
    /// Output folder for --mode mirror
    #[arg(long)]
    pub out: Option<String>,
    /// quarantine | none — where originals go in replace mode
    #[arg(long, default_value = "quarantine")]
    pub backup: String,
    /// Minimum saving in percent; smaller wins are discarded
    #[arg(long, default_value_t = 10.0)]
    pub min_saving: f64,
    #[arg(long, default_value_t = 2)]
    pub video_jobs: usize,
    #[arg(long)]
    pub limit: Option<usize>,
    /// Re-process files that were already optimized or skipped
    #[arg(long)]
    pub force: bool,
    /// Estimate only; nothing is written
    #[arg(long)]
    pub dry_run: bool,
}

#[derive(Clone, Debug)]
pub struct Preset {
    pub name: &'static str,
    pub lossless_only: bool,
    /// SSIMULACRA2 gate for photos
    pub ssim2: f64,
    /// VMAF gate for videos
    pub vmaf: f64,
    pub jpeg_q: f32,
    pub nvenc_cq: u32,
    pub x265_crf: u32,
    pub svt_crf: u32,
}

pub fn preset(name: &str) -> Result<Preset> {
    Ok(match name {
        "lossless" => Preset { name: "lossless", lossless_only: true, ssim2: 100.0, vmaf: 100.0, jpeg_q: 100.0, nvenc_cq: 0, x265_crf: 0, svt_crf: 0 },
        "near" => Preset { name: "near", lossless_only: false, ssim2: 90.0, vmaf: 97.0, jpeg_q: 92.0, nvenc_cq: 21, x265_crf: 20, svt_crf: 26 },
        "safe" => Preset { name: "safe", lossless_only: false, ssim2: 85.0, vmaf: 95.0, jpeg_q: 88.0, nvenc_cq: 25, x265_crf: 22, svt_crf: 30 },
        "max" => Preset { name: "max", lossless_only: false, ssim2: 78.0, vmaf: 92.0, jpeg_q: 82.0, nvenc_cq: 28, x265_crf: 25, svt_crf: 35 },
        _ => bail!("unknown preset {name} (lossless|near|safe|max)"),
    })
}

pub enum Outcome<T> {
    Done(T),
    Skip(String),
}

#[derive(Clone, Debug)]
pub struct Item {
    pub path: PathBuf,
    pub root: PathBuf,
    pub kind: Kind,
    pub ext: String,
    pub format: String,
    pub size: u64,
    pub mtime: i64,
    // from the DB when known (estimates)
    pub jpeg_quality: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub fps: Option<f64>,
    pub bitrate: Option<i64>,
    pub vcodec: Option<String>,
}

struct Res {
    path: String,
    kind: Kind,
    status: &'static str,
    reason: Option<String>,
    src_size: u64,
    src_mtime: i64,
    new_size: Option<u64>,
    new_mtime: Option<i64>,
    out_path: Option<String>,
    backup: Option<String>,
    metric: Option<&'static str>,
    score: Option<f64>,
    setting: Option<String>,
    elapsed_ms: u64,
    new_ext: Option<String>,
}

impl Res {
    fn new(it: &Item, t: Instant) -> Res {
        Res {
            path: path_str(&it.path),
            kind: it.kind,
            status: "skipped",
            reason: None,
            src_size: it.size,
            src_mtime: it.mtime,
            new_size: None,
            new_mtime: None,
            out_path: None,
            backup: None,
            metric: None,
            score: None,
            setting: None,
            elapsed_ms: t.elapsed().as_millis() as u64,
            new_ext: None,
        }
    }
}

fn collect(conn: &Connection, a: &CompressArgs) -> Result<Vec<Item>> {
    let mut items = Vec::new();
    let mut known: HashMap<String, (Option<i64>, Option<i64>, Option<i64>, Option<f64>, Option<i64>, Option<String>, bool)> = HashMap::new();
    {
        let mut st = conn.prepare("SELECT path, jpeg_quality, width, height, fps, bitrate, vcodec, ofs_optimized FROM files")?;
        for r in st.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get::<_, i64>(7)? != 0)))
        })? {
            let (p, v) = r?;
            known.insert(p, v);
        }
    }
    let fill = |mut it: Item| -> Option<Item> {
        if let Some(k) = known.get(&path_str(&it.path)) {
            if k.6 && !a.force {
                return None;
            }
            it.jpeg_quality = k.0;
            it.width = k.1;
            it.height = k.2;
            it.fps = k.3;
            it.bitrate = k.4;
            it.vcodec = k.5.clone();
        }
        Some(it)
    };
    if a.path.is_empty() || a.from_db {
        let roots: Vec<String> = {
            let mut st = conn.prepare("SELECT path FROM roots")?;
            st.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
        };
        let mut st = conn.prepare("SELECT path, kind, ext, format, size, mtime FROM files WHERE size > 0 AND error IS NULL")?;
        for r in st.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?))
        })? {
            let (p, kind, ext, format, size, mtime) = r?;
            let root = roots.iter().filter(|r| is_under(&p, r)).max_by_key(|r| r.len()).cloned().unwrap_or_default();
            let it = Item {
                path: PathBuf::from(&p),
                root: PathBuf::from(root),
                kind: if kind == "video" { Kind::Video } else { Kind::Image },
                ext,
                format,
                size: size as u64,
                mtime,
                jpeg_quality: None,
                width: None,
                height: None,
                fps: None,
                bitrate: None,
                vcodec: None,
            };
            if let Some(it) = fill(it) {
                items.push(it);
            }
        }
    }
    if !a.path.is_empty() {
        let roots: Vec<PathBuf> = a.path.iter().map(|p| clean_abs(Path::new(p))).collect();
        let wopts = WalkOptions::new(false, &[])?;
        let found = Mutex::new(Vec::new());
        let p = Progress::new("collect", None, None);
        walk::walk(&roots, &wopts, &p, &|f| found.lock().unwrap().push(f));
        p.finish();
        for f in found.into_inner().unwrap() {
            let root = if roots[f.root_idx].is_file() {
                roots[f.root_idx].parent().map(|x| x.to_path_buf()).unwrap_or_default()
            } else {
                roots[f.root_idx].clone()
            };
            let it = Item {
                path: f.path,
                root,
                kind: f.mt.kind,
                ext: f.ext,
                format: f.mt.format.to_string(),
                size: f.size,
                mtime: f.mtime,
                jpeg_quality: None,
                width: None,
                height: None,
                fps: None,
                bitrate: None,
                vcodec: None,
            };
            if let Some(it) = fill(it) {
                items.push(it);
            }
        }
    }
    items.retain(|i| i.size > 0 && !(a.no_images && i.kind == Kind::Image) && !(a.no_videos && i.kind == Kind::Video));
    items.retain(|i| !walk::is_temp_name(&i.path.to_string_lossy()));
    items.sort_by(|x, y| x.path.cmp(&y.path));
    items.dedup_by(|x, y| x.path == y.path);
    Ok(items)
}

/// Drops files a previous run already handled (unless --force).
fn resume_filter(conn: &Connection, items: Vec<Item>, force: bool) -> Result<(Vec<Item>, usize)> {
    if force {
        return Ok((items, 0));
    }
    let mut prev: HashMap<String, (String, i64, i64)> = HashMap::new();
    let mut st = conn.prepare("SELECT path, status, src_size, src_mtime, out_path, new_size, new_mtime FROM compress_results")?;
    for r in st.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, Option<i64>>(5)?, r.get::<_, Option<i64>>(6)?))
    })? {
        let (path, status, ss, sm, out, ns, nm) = r?;
        if status == "done" {
            if let (Some(out), Some(ns), Some(nm)) = (out, ns, nm) {
                prev.insert(out, ("done".into(), ns, nm));
            }
        } else {
            prev.insert(path, (status, ss, sm));
        }
    }
    let before = items.len();
    let kept: Vec<Item> = items
        .into_iter()
        .filter(|i| match prev.get(&path_str(&i.path)) {
            Some((_, size, mtime)) => !(*size as u64 == i.size && *mtime == i.mtime),
            None => true,
        })
        .collect();
    let dropped = before - kept.len();
    Ok((kept, dropped))
}

pub fn run(conn: &Connection, tools: &Tools, a: &CompressArgs, _io_threads: usize) -> Result<Value> {
    let preset = preset(&a.preset)?;
    let target = match a.mode.as_str() {
        "replace" => Target::Replace { backup: a.backup != "none", batch: format!("compress-{}", batch_id()) },
        "mirror" => {
            let Some(out) = &a.out else { bail!("--mode mirror needs --out <folder>") };
            Target::Mirror { out: clean_abs(Path::new(out)) }
        }
        m => bail!("unknown mode {m} (replace|mirror)"),
    };
    events::stage("collect", "Collecting files");
    let items = collect(conn, a)?;
    if a.dry_run {
        return estimate::run(tools, &items, &preset, a);
    }
    let (mut items, resumed) = resume_filter(conn, items, a.force)?;
    if resumed > 0 {
        events::info(format!("{resumed} files were handled by an earlier run — skipped (use --force to redo)"));
    }
    if let Some(l) = a.limit {
        items.truncate(l);
    }
    let (images, videos): (Vec<Item>, Vec<Item>) = items.into_iter().partition(|i| i.kind == Kind::Image);
    let caps = if videos.is_empty() || preset.lossless_only { Caps::default() } else { Caps::detect(tools) };
    let run_id = batch_id();
    let work_root = std::env::temp_dir().join(format!("ofs-{run_id}"));
    std::fs::create_dir_all(&work_root)?;

    let ip = Progress::new("images", Some(images.len() as u64), Some(images.iter().map(|i| i.size).sum()));
    let vp = Progress::new("videos", Some(videos.len() as u64), Some(videos.iter().map(|i| i.size).sum()));
    let (tx, rx) = crossbeam_channel::bounded::<Res>(256);
    let threads = rayon::current_num_threads();
    let video_jobs = a.video_jobs.clamp(1, 8);

    let commit = |it: &Item, payload: Payload, new_ext: Option<&str>, r: &mut Res| match output::commit(&it.path, &it.root, new_ext, payload, &target) {
        Ok(c) => {
            r.status = "done";
            r.new_size = Some(std::fs::metadata(&c.out_path).map(|m| m.len()).unwrap_or(0));
            r.new_mtime = Some(c.new_mtime);
            r.out_path = Some(path_str(&c.out_path));
            r.backup = c.backup.map(|b| path_str(&b));
            r.new_ext = new_ext.map(|e| e.to_string());
        }
        Err(e) => {
            r.status = "failed";
            r.reason = Some(format!("{e:#}"));
        }
    };

    let mut summary = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64); // done, skipped, failed, src, new, backup
    let queue = Mutex::new(videos.iter());
    let hints = image::Hints::default();
    std::thread::scope(|s| -> Result<()> {
        let (images, ip, preset, commit, hints) = (&images, &ip, &preset, &commit, &hints);
        if !images.is_empty() {
            let tx_img = tx.clone();
            events::stage("images", "Compressing photos");
            s.spawn(move || {
                images.par_iter().for_each_with(tx_img, |tx, it| {
                    let t = Instant::now();
                    let mut r = Res::new(it, t);
                    match image::compress(&it.path, &it.format, preset, a.min_saving, a.force, hints) {
                        Ok(Outcome::Done(c)) => {
                            r.metric = Some(c.metric);
                            r.score = Some(c.score);
                            r.setting = Some(c.setting);
                            commit(it, Payload::Bytes(c.bytes), None, &mut r);
                        }
                        Ok(Outcome::Skip(why)) => r.reason = Some(why),
                        Err(e) => {
                            r.status = "failed";
                            r.reason = Some(format!("{e:#}"));
                        }
                    }
                    r.elapsed_ms = t.elapsed().as_millis() as u64;
                    ip.tick(1, it.size, Some(&r.path));
                    let _ = tx.send(r);
                });
            });
        }
        if !videos.is_empty() {
            if preset.lossless_only {
                for it in &videos {
                    let mut r = Res::new(it, Instant::now());
                    r.reason = Some("videos have no lossless shrink; choose another preset".into());
                    let _ = tx.send(r);
                    vp.tick(1, it.size, None);
                }
            } else {
                events::stage("videos", "Compressing videos");
                for w in 0..video_jobs {
                    let (tx, queue, vp, caps, work_root, preset, commit) = (tx.clone(), &queue, &vp, &caps, &work_root, preset, commit);
                    s.spawn(move || loop {
                        let Some(it) = queue.lock().unwrap().next() else { break };
                        let t = Instant::now();
                        let mut r = Res::new(it, t);
                        let work = work_root.join(format!("w{w}"));
                        let _ = std::fs::create_dir_all(&work);
                        let ctx = video::Ctx {
                            tools,
                            caps,
                            preset,
                            codec: &a.video_codec,
                            hw: &a.hw,
                            min_saving: a.min_saving,
                            force: a.force,
                            work: &work,
                            vmaf_threads: (threads / video_jobs).clamp(2, 16),
                        };
                        let on_pct = |p: f64| video::item_progress(&it.path, p);
                        match video::compress(&ctx, &it.path, &it.ext, &on_pct) {
                            Ok(Outcome::Done(e)) => {
                                r.metric = Some("vmaf");
                                r.score = Some(e.score);
                                r.setting = Some(e.setting);
                                let same_ext = it.ext.eq_ignore_ascii_case(e.ext);
                                commit(it, Payload::File(e.file), if same_ext { None } else { Some(e.ext) }, &mut r);
                            }
                            Ok(Outcome::Skip(why)) => r.reason = Some(why),
                            Err(e) => {
                                r.status = "failed";
                                r.reason = Some(format!("{e:#}"));
                            }
                        }
                        let _ = std::fs::remove_dir_all(&work);
                        r.elapsed_ms = t.elapsed().as_millis() as u64;
                        vp.tick(1, it.size, Some(&r.path));
                        let _ = tx.send(r);
                    });
                }
            }
        }
        drop(tx);

        // single writer
        let mut b = Batcher::new(conn);
        for r in rx.iter() {
            let saved = r.new_size.map(|n| r.src_size.saturating_sub(n)).unwrap_or(0);
            events::emit(json!({
                "type": "item", "command": "compress", "kind": r.kind.as_str(), "path": r.path, "status": r.status,
                "src_size": r.src_size, "new_size": r.new_size, "saved": saved, "metric": r.metric, "score": r.score,
                "setting": r.setting, "reason": r.reason, "out_path": r.out_path, "elapsed_ms": r.elapsed_ms,
            }));
            match r.status {
                "done" => {
                    summary.0 += 1;
                    summary.3 += r.src_size;
                    summary.4 += r.new_size.unwrap_or(r.src_size);
                    if r.backup.is_some() {
                        summary.5 += r.src_size;
                    }
                }
                "skipped" => summary.1 += 1,
                _ => summary.2 += 1,
            }
            let c = b.conn()?;
            c.prepare_cached(
                "INSERT INTO compress_results(path, out_path, kind, status, reason, src_size, src_mtime, new_size, new_mtime,
                    metric, score, setting, elapsed_ms, run_id, at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
                 ON CONFLICT(path) DO UPDATE SET out_path=excluded.out_path, kind=excluded.kind, status=excluded.status,
                    reason=excluded.reason, src_size=excluded.src_size, src_mtime=excluded.src_mtime, new_size=excluded.new_size,
                    new_mtime=excluded.new_mtime, metric=excluded.metric, score=excluded.score, setting=excluded.setting,
                    elapsed_ms=excluded.elapsed_ms, run_id=excluded.run_id, at=excluded.at",
            )?
            .execute(params![
                r.path,
                r.out_path,
                r.kind.as_str(),
                r.status,
                r.reason,
                r.src_size as i64,
                r.src_mtime,
                r.new_size.map(|v| v as i64),
                r.new_mtime,
                r.metric,
                r.score,
                r.setting,
                r.elapsed_ms as i64,
                run_id,
                now_ms()
            ])?;
            if r.status == "done" {
                if let (Some(backup), Target::Replace { batch, .. }) = (&r.backup, &target) {
                    c.prepare_cached(
                        "INSERT INTO actions(batch, op, src_path, dst_path, size, at, state) VALUES(?1,'compress-backup',?2,?3,?4,?5,'quarantined')",
                    )?
                    .execute(params![batch, r.path, backup, r.src_size as i64, now_ms()])?;
                }
                if matches!(target, Target::Replace { .. }) {
                    let out = r.out_path.clone().unwrap_or_else(|| r.path.clone());
                    let name = Path::new(&out).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    let ext = r.new_ext.clone();
                    let fmt = ext.as_deref().and_then(media::from_ext).map(|m| m.format);
                    let _ = c.prepare_cached(
                        "UPDATE files SET path=?2, name=?3, ext=COALESCE(?4, ext), format=COALESCE(?5, format), size=?6, mtime=?7,
                           partial_hash=NULL, full_hash=NULL, analyzed=0, jpeg_quality=NULL, ofs_optimized=1 WHERE path=?1",
                    )?
                    .execute(params![r.path, out, name, ext, fmt, r.new_size.map(|v| v as i64), r.new_mtime]);
                }
            }
            b.row_done()?;
        }
        b.commit()?;
        Ok(())
    })?;
    ip.finish();
    vp.finish();
    let _ = std::fs::remove_dir_all(&work_root);
    let (done, skipped, failed, src, new, backup) = summary;
    Ok(json!({
        "preset": preset.name, "processed": done + skipped + failed, "done": done, "skipped": skipped, "failed": failed,
        "src_bytes": src, "new_bytes": new, "saved_bytes": src.saturating_sub(new), "resumed": resumed,
        "backup_bytes": backup,
        "note": if backup > 0 { "originals are in quarantine; purge them to free the space" } else { "" },
    }))
}
