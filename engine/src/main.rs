//! OgulcanFileStudio engine (`ofs`). See docs/CONTRACT.md for the CLI and event contract.

mod analyze;
mod apply;
mod compress;
mod db;
mod events;
mod exifmeta;
mod ffmpeg;
mod groups;
mod hash;
mod imaging;
mod jpeg;
mod media;
mod quality;
mod scan;
mod thumbs;
mod util;
mod video;
mod walk;

use anyhow::{Result, anyhow};
use clap::{Args, Parser, Subcommand};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Parser)]
#[command(name = "ofs", version, about = "OgulcanFileStudio engine: duplicate finder and verified media compressor")]
struct Cli {
    #[command(flatten)]
    global: Global,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Args, Clone)]
struct Global {
    /// SQLite database
    #[arg(long, global = true, default_value = "data/ofs.db")]
    db: PathBuf,
    /// Thumbnail cache (default: <db dir>/thumbs)
    #[arg(long, global = true)]
    thumbs: Option<PathBuf>,
    #[arg(long, global = true)]
    ffmpeg: Option<String>,
    #[arg(long, global = true)]
    ffprobe: Option<String>,
    /// CPU worker threads (0 = all logical CPUs)
    #[arg(long, global = true, default_value_t = 0)]
    threads: usize,
    /// Parallel file readers for hashing (lower this for spinning disks)
    #[arg(long, global = true, default_value_t = 8)]
    io_threads: usize,
}

#[derive(Args, Clone)]
struct GroupArgs {
    /// Max pHash distance (0-64) for similar photos
    #[arg(long, default_value_t = 8)]
    image_threshold: u32,
    /// Max mean frame distance for similar videos
    #[arg(long, default_value_t = 10)]
    video_threshold: u32,
    /// Prefer keeping copies inside these folders
    #[arg(long)]
    prefer: Vec<String>,
    /// Remove copies inside these folders first
    #[arg(long)]
    avoid: Vec<String>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Create or migrate the database
    Init,
    /// Check ffmpeg, encoders and libvmaf
    Doctor,
    /// Scan roots for media, hash, analyze and group duplicates
    Scan {
        #[arg(long)]
        root: Vec<String>,
        #[arg(long)]
        only: Vec<String>,
        #[command(flatten)]
        group: GroupArgs,
        #[arg(long)]
        sniff: bool,
        #[arg(long)]
        exclude: Vec<String>,
        /// Exact duplicates only (skip perceptual analysis)
        #[arg(long)]
        no_similar: bool,
    },
    /// Rebuild groups from existing analysis
    Regroup {
        #[command(flatten)]
        group: GroupArgs,
    },
    /// Make missing thumbnails
    Thumbs {
        #[arg(long, value_delimiter = ',')]
        ids: Vec<i64>,
    },
    /// Remove every group member whose effective action is "remove"
    Apply {
        #[arg(long, default_value = "quarantine")]
        mode: String,
        #[arg(long, value_delimiter = ',')]
        groups: Vec<i64>,
        #[arg(long)]
        kind: Option<String>,
        #[arg(long)]
        dry_run: bool,
    },
    /// Move quarantined files back
    Restore {
        #[arg(long)]
        batch: Option<String>,
        #[arg(long, value_delimiter = ',')]
        actions: Vec<i64>,
    },
    /// Permanently delete quarantined files
    Purge {
        #[arg(long)]
        batch: Option<String>,
        #[arg(long)]
        all: bool,
    },
    /// Shrink photos and videos with a measured quality floor
    Compress(compress::CompressArgs),
    /// Analyze one file and print the result
    Probe { file: PathBuf },
}

fn main() {
    let cli = Cli::parse();
    let started = Instant::now();
    let name = match &cli.cmd {
        Cmd::Init => "init",
        Cmd::Doctor => "doctor",
        Cmd::Scan { .. } => "scan",
        Cmd::Regroup { .. } => "regroup",
        Cmd::Thumbs { .. } => "thumbs",
        Cmd::Apply { .. } => "apply",
        Cmd::Restore { .. } => "restore",
        Cmd::Purge { .. } => "purge",
        Cmd::Compress(_) => "compress",
        Cmd::Probe { .. } => "probe",
    };
    let threads = if cli.global.threads == 0 {
        std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4)
    } else {
        cli.global.threads
    };
    let _ = rayon::ThreadPoolBuilder::new().num_threads(threads).build_global();
    match run(cli) {
        Ok(()) => events::emit(json!({"type":"done","command":name,"elapsed_ms":started.elapsed().as_millis() as u64})),
        Err(e) => {
            events::emit(json!({"type":"error","command":name,"msg":format!("{e:#}")}));
            std::process::exit(1);
        }
    }
}

fn thumbs_dir(g: &Global) -> PathBuf {
    g.thumbs.clone().unwrap_or_else(|| g.db.parent().unwrap_or(Path::new(".")).join("thumbs"))
}

fn group_opts(a: &GroupArgs, similar: bool) -> groups::GroupOpts {
    let abs = |v: &Vec<String>| v.iter().map(|p| util::path_str(&util::clean_abs(Path::new(p)))).collect();
    groups::GroupOpts {
        image_threshold: a.image_threshold.min(32),
        video_threshold: a.video_threshold.min(32),
        prefs: quality::Prefs { prefer: abs(&a.prefer), avoid: abs(&a.avoid) },
        similar,
    }
}

fn run(cli: Cli) -> Result<()> {
    let g = cli.global;
    let tools = ffmpeg::Tools::new(g.ffmpeg.clone(), g.ffprobe.clone());
    match cli.cmd {
        Cmd::Init => {
            let conn = db::open(&g.db)?;
            let files: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
            events::result("init", json!({"db": g.db.to_string_lossy(), "schema_version": db::SCHEMA_VERSION, "files": files}));
        }
        Cmd::Doctor => {
            let caps = ffmpeg::Caps::detect(&tools);
            let mut v = caps.to_json(&tools);
            v["threads"] = json!(rayon::current_num_threads());
            v["engine"] = json!(env!("CARGO_PKG_VERSION"));
            events::result("doctor", v);
        }
        Cmd::Scan { root, only, group, sniff, exclude, no_similar } => {
            let conn = db::open(&g.db)?;
            let opts = scan::ScanOpts {
                roots: root,
                only,
                sniff,
                excludes: exclude,
                group: group_opts(&group, !no_similar),
                io_threads: g.io_threads,
            };
            let summary = scan::run(&conn, &tools, &opts, &thumbs_dir(&g))?;
            events::result("scan", summary);
        }
        Cmd::Regroup { group } => {
            let conn = db::open(&g.db)?;
            let mut s = groups::rebuild(&conn, &group_opts(&group, true))?;
            let (ok, _) = thumbs::run(&conn, &tools, &thumbs_dir(&g), None, false)?;
            s["thumbs"] = json!(ok);
            events::result("regroup", s);
        }
        Cmd::Thumbs { ids } => {
            let conn = db::open(&g.db)?;
            let ids = if ids.is_empty() { None } else { Some(ids.as_slice()) };
            let (ok, failed) = thumbs::run(&conn, &tools, &thumbs_dir(&g), ids, ids.is_some())?;
            events::result("thumbs", json!({"made": ok, "failed": failed}));
        }
        Cmd::Apply { mode, groups, kind, dry_run } => {
            let conn = db::open(&g.db)?;
            let o = apply::ApplyOpts { mode: apply::Mode::parse(&mode)?, groups, kind, dry_run };
            events::result("apply", apply::apply(&conn, &o)?);
        }
        Cmd::Restore { batch, actions } => {
            let conn = db::open(&g.db)?;
            events::result("restore", apply::restore(&conn, batch.as_deref(), &actions)?);
        }
        Cmd::Purge { batch, all } => {
            let conn = db::open(&g.db)?;
            events::result("purge", apply::purge(&conn, batch.as_deref(), all)?);
        }
        Cmd::Compress(args) => {
            let conn = db::open(&g.db)?;
            let summary = compress::run(&conn, &tools, &args, g.io_threads)?;
            events::result("compress", summary);
        }
        Cmd::Probe { file } => {
            let ext = file.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            let mt = media::from_ext(&ext)
                .or_else(|| {
                    let mut head = vec![0u8; 512];
                    let n = std::fs::File::open(&file).and_then(|mut f| std::io::Read::read(&mut f, &mut head)).ok()?;
                    media::sniff(&head[..n]).map(|m| m.0)
                })
                .ok_or_else(|| anyhow!("not a recognised photo or video: {}", file.display()))?;
            let size = std::fs::metadata(&file)?.len() as i64;
            let a = analyze::analyze(&file, &mt, size, &tools, true);
            events::result("probe", json!({"file": analyze::to_json(&file, &mt, size, &a)}));
        }
    }
    Ok(())
}
