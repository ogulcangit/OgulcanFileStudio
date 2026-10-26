//! `compress --dry-run`: quick savings forecast from metadata only (no encoding).

use super::{CompressArgs, Item, Preset};
use crate::events::{self, Progress};
use crate::ffmpeg::Tools;
use crate::jpeg;
use crate::media::Kind;
use crate::quality::codec_factor;
use crate::video;
use anyhow::Result;
use rayon::prelude::*;
use serde_json::{Value, json};
use std::io::Read;

/// Typical share of bytes saved for a JPEG of quality `q` (measured on camera photos).
fn jpeg_ratio(q: i64, p: &Preset) -> f64 {
    let lossless = 0.06;
    if p.lossless_only {
        return lossless;
    }
    let base = match q {
        q if q >= 95 => 0.50,
        q if q >= 90 => 0.38,
        q if q >= 85 => 0.25,
        q if q >= 80 => 0.14,
        q if q > 70 => 0.08,
        _ => lossless,
    };
    let scale = match p.name {
        "near" => 0.6,
        "max" => 1.25,
        _ => 1.0,
    };
    f64::max(base * scale, lossless).min(0.65)
}

fn read_jpeg_q(path: &std::path::Path) -> Option<i64> {
    let mut buf = vec![0u8; 256 * 1024];
    let n = std::fs::File::open(path).ok()?.read(&mut buf).ok()?;
    jpeg::estimate_quality(&jpeg::segments(&buf[..n])).map(|q| q as i64)
}

/// Target "H.264-equivalent bits per pixel" a preset typically lands on.
fn video_target_eff(p: &Preset) -> f64 {
    match p.name {
        "near" => 0.18,
        "max" => 0.11,
        _ => 0.14,
    }
}

pub fn run(tools: &Tools, items: &[Item], p: &Preset, a: &CompressArgs) -> Result<Value> {
    events::stage("estimate", "Estimating savings");
    let prog = Progress::new("estimate", Some(items.len() as u64), None);
    let target_cf = if a.video_codec == "av1" { 2.0 } else { 1.6 };
    let per: Vec<(Kind, u64, u64)> = items
        .par_iter()
        .map(|it| {
            let saved = match it.kind {
                Kind::Image => match it.format.as_str() {
                    "jpeg" => {
                        let q = it.jpeg_quality.or_else(|| read_jpeg_q(&it.path)).unwrap_or(90);
                        let r = jpeg_ratio(q, p);
                        let keep = r * 100.0 >= a.min_saving || (r <= 0.06 && 6.0 >= a.min_saving.min(2.0));
                        if keep { (it.size as f64 * r) as u64 } else { 0 }
                    }
                    "png" => (it.size as f64 * 0.12) as u64,
                    _ => 0,
                },
                Kind::Video if !p.lossless_only => {
                    let (w, h, fps, br, codec) = match (it.width, it.height, it.fps, it.bitrate, it.vcodec.clone()) {
                        (Some(w), Some(h), Some(f), Some(b), Some(c)) if b > 0 => (w as f64, h as f64, f, b as f64, c),
                        _ => match video::probe(tools, &it.path) {
                            Ok(i) => (i.width as f64, i.height as f64, i.fps, i.bitrate as f64, i.vcodec),
                            Err(_) => (0.0, 0.0, 0.0, 0.0, String::new()),
                        },
                    };
                    let px = w * h * fps.max(1.0);
                    if px <= 0.0 || br <= 0.0 || codec == "av1" {
                        0
                    } else {
                        let eff_src = br / px * codec_factor(&codec);
                        let eff_new = eff_src.min(video_target_eff(p));
                        let new_br = eff_new / target_cf * px;
                        let r = (1.0 - new_br / br).max(0.0);
                        if r * 100.0 >= a.min_saving { (it.size as f64 * r) as u64 } else { 0 }
                    }
                }
                Kind::Video => 0,
            };
            prog.tick(1, it.size, None);
            (it.kind, it.size, saved)
        })
        .collect();
    prog.finish();
    let sum = |k: Kind| {
        let v: Vec<&(Kind, u64, u64)> = per.iter().filter(|x| x.0 == k).collect();
        json!({
            "count": v.len(),
            "bytes": v.iter().map(|x| x.1).sum::<u64>(),
            "candidates": v.iter().filter(|x| x.2 > 0).count(),
            "est_saved": v.iter().map(|x| x.2).sum::<u64>(),
        })
    };
    let total: u64 = per.iter().map(|x| x.2).sum();
    Ok(json!({"estimate": true, "preset": p.name, "images": sum(Kind::Image), "videos": sum(Kind::Video), "est_saved": total}))
}
