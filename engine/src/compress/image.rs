//! Photo compression.
//!
//! * JPEG: lossless re-pack (same pixels) is always tried; lossy presets then search the
//!   mozjpeg quality on full-resolution tiles against the SSIMULACRA2 gate, encode the whole
//!   image once and verify the real output on the same tiles. Smallest passing result wins.
//! * PNG: oxipng (lossless), pixels verified identical.
//! * Everything else (HEIC, AVIF, WebP, JXL, RAW, GIF, TIFF …) is left alone.

use super::metric::{self, Score, TileRefs};
use super::{Outcome, Preset};
use crate::jpeg;
use anyhow::{Result, bail};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

pub struct Candidate {
    pub bytes: Vec<u8>,
    pub metric: &'static str,
    pub score: f64,
    pub setting: String,
}

pub fn compress(path: &Path, format: &str, preset: &Preset, min_saving: f64, force: bool, hints: &Hints) -> Result<Outcome<Candidate>> {
    match format {
        "jpeg" => jpeg_file(path, preset, min_saving, force, hints),
        "png" => png_file(path, min_saving),
        "heic" | "avif" | "jxl" | "webp" => Ok(Outcome::Skip("modern format, already efficient".into())),
        "raw" => Ok(Outcome::Skip("camera RAW originals are never re-encoded".into())),
        _ => Ok(Outcome::Skip(format!("{format} files are not re-encoded"))),
    }
}

fn lossless_floor(min_saving: f64) -> f64 {
    // a re-pack costs no quality, so small wins are worth taking
    min_saving.min(2.0)
}

fn saving(orig: usize, new: usize) -> f64 {
    (1.0 - new as f64 / orig as f64) * 100.0
}

fn dbg(msg: impl AsRef<str>, t: std::time::Instant) {
    if std::env::var_os("OFS_DEBUG").is_some() {
        eprintln!("{:>7.1} ms  {}", t.elapsed().as_secs_f64() * 1000.0, msg.as_ref());
    }
}

/// Qualities chosen for earlier photos, keyed by their source quality: a good first guess
/// for the next photo from the same camera/app, so most searches finish in 1–2 steps.
#[derive(Default)]
pub struct Hints(Mutex<HashMap<u8, Vec<f32>>>);

impl Hints {
    fn start(&self, est_q: Option<u8>, default: f32) -> f32 {
        let Some(k) = est_q else { return default };
        let m = self.0.lock().unwrap();
        match m.get(&k) {
            Some(v) if v.len() >= 3 => {
                let mut s = v.clone();
                s.sort_by(|a, b| a.total_cmp(b));
                s[s.len() / 2]
            }
            _ => default,
        }
    }

    fn record(&self, est_q: Option<u8>, q: f32) {
        if let Some(k) = est_q {
            let mut m = self.0.lock().unwrap();
            let v = m.entry(k).or_default();
            v.push(q);
            if v.len() > 64 {
                v.remove(0);
            }
        }
    }
}

fn gray_plane(rgb: &[u8]) -> Vec<u8> {
    rgb.chunks_exact(3).map(|p| p[0]).collect()
}

fn encode_px(orig: &[u8], w: usize, h: usize, rgb: &[u8], gray: bool, q: f32) -> Result<Vec<u8>> {
    if gray {
        jpeg::encode(orig, w, h, &gray_plane(rgb), true, q)
    } else {
        jpeg::encode(orig, w, h, rgb, false, q)
    }
}

/// Score of quality `q` measured on tiles encoded on their own (cheap search step).
fn tile_score(rgb: &[u8], w: usize, refs: &TileRefs, gray: bool, q: f32) -> Result<Score> {
    let t0 = std::time::Instant::now();
    let dist: Vec<Vec<u8>> = refs
        .tiles
        .iter()
        .map(|t| {
            let src = metric::crop(rgb, w, t);
            let enc = encode_px(&[], t.w, t.h, &src, gray, q)?;
            Ok(jpeg::decode(&enc, 0)?.rgb)
        })
        .collect::<Result<_>>()?;
    let s = refs.score(&dist);
    dbg(format!("tile search q{q} -> {:?}", s.as_ref().map(|s| s.mean).ok()), t0);
    s
}

fn jpeg_file(path: &Path, preset: &Preset, min_saving: f64, force: bool, hints: &Hints) -> Result<Outcome<Candidate>> {
    let data = std::fs::read(path)?;
    if data.is_empty() {
        return Ok(Outcome::Skip("empty file".into()));
    }
    if jpeg::is_truncated(&data) {
        return Ok(Outcome::Skip("truncated JPEG — left untouched".into()));
    }
    let segs = jpeg::segments(&data);
    if jpeg::is_ofs_optimized(&segs) && !force {
        return Ok(Outcome::Skip("already optimized by OgulcanFileStudio".into()));
    }
    let info = jpeg::info(&segs);
    let est_q = jpeg::estimate_quality(&segs);
    let comps = info.map(|i| i.components).unwrap_or(3);
    let lossy_reason: Option<String> = if preset.lossless_only {
        Some("lossless preset".into())
    } else if comps == 4 {
        Some("CMYK JPEG".into())
    } else if let Some(q) = est_q.filter(|&q| q <= 70) {
        Some(format!("already compressed (q{q})"))
    } else {
        None
    };
    if lossy_reason.is_none() {
        if let Some(c) = lossy_search(&data, preset, est_q, comps == 1, hints)? {
            if saving(data.len(), c.bytes.len()) >= min_saving {
                return Ok(Outcome::Done(c));
            }
        }
    }
    // fallback: same pixels, better entropy coding
    if let Ok(r) = jpeg::lossless_repack(&data) {
        if saving(data.len(), r.len()) >= lossless_floor(min_saving) {
            return Ok(Outcome::Done(Candidate {
                bytes: r,
                metric: "lossless",
                score: 100.0,
                setting: "lossless re-pack (progressive, optimized Huffman)".into(),
            }));
        }
    }
    Ok(Outcome::Skip(match lossy_reason {
        Some(r) => format!("{r}; lossless re-pack saves < {:.0}%", lossless_floor(min_saving)),
        None => format!("no setting reaches SSIMULACRA2 {:.0} with ≥{:.0}% saving", preset.ssim2, min_saving),
    }))
}

fn lossy_search(data: &[u8], preset: &Preset, est_q: Option<u8>, gray_src: bool, hints: &Hints) -> Result<Option<Candidate>> {
    let t0 = std::time::Instant::now();
    let d = jpeg::decode(data, 0)?;
    let (w, h) = (d.width, d.height);
    let rgb = d.rgb;
    let refs = TileRefs::new(&rgb, w, h)?;
    dbg("decode + references", t0);
    let gate = preset.ssim2;
    // never search above the source quality: that only adds bytes
    let q_hi = est_q.map(|q| (q as f32 - 1.0).min(96.0)).unwrap_or(96.0);
    let q_lo = 55.0f32;
    let mut q = hints.start(est_q, preset.jpeg_q).clamp(q_lo, q_hi).round();

    // 1) search on tiles for the lowest quality that still passes the gate
    let mut pass: Option<f32> = None;
    let mut fail: Option<f32> = None;
    for _ in 0..6 {
        let s = tile_score(&rgb, w, &refs, gray_src, q)?;
        if s.passes(gate) {
            pass = Some(pass.map_or(q, |p| p.min(q)));
        } else {
            fail = Some(fail.map_or(q, |f| f.max(q)));
        }
        q = match (pass, fail) {
            (Some(p), Some(f)) => {
                if p - f <= 2.0 {
                    break;
                }
                ((p + f) / 2.0).round()
            }
            (Some(p), None) => {
                if p <= q_lo {
                    break;
                }
                (p - ((s.mean - gate) * 2.0).clamp(2.0, 10.0) as f32).max(q_lo).round()
            }
            (None, Some(f)) => {
                if f >= q_hi {
                    break;
                }
                (f + ((gate - s.mean) * 2.0).clamp(2.0, 8.0) as f32).min(q_hi).round()
            }
            (None, None) => unreachable!(),
        };
    }
    let Some(mut q) = pass else { return Ok(None) };

    // 2) encode the whole image and verify the real output; step quality up if needed
    for _ in 0..3 {
        let t0 = std::time::Instant::now();
        let enc = encode_px(data, w, h, &rgb, gray_src, q)?;
        let dec = jpeg::decode(&enc, 0)?.rgb;
        if dec.len() != rgb.len() {
            bail!("re-encoded size mismatch");
        }
        let s = refs.score_image(&dec, w)?;
        dbg(format!("full encode + verify q{q} -> {}", s.mean), t0);
        if s.passes(gate) {
            hints.record(est_q, q);
            return Ok(Some(Candidate {
                bytes: enc,
                metric: "ssimulacra2",
                score: s.mean,
                setting: format!("mozjpeg q{q:.0}{}", if gray_src { " gray" } else { "" }),
            }));
        }
        q += 2.0;
        if q > q_hi {
            break;
        }
    }
    Ok(None)
}

fn png_file(path: &Path, min_saving: f64) -> Result<Outcome<Candidate>> {
    let data = std::fs::read(path)?;
    let mut opts = oxipng::Options::from_preset(2);
    opts.strip = oxipng::StripChunks::None;
    opts.timeout = Some(std::time::Duration::from_secs(120));
    let out = match oxipng::optimize_from_memory(&data, &opts) {
        Ok(o) => o,
        Err(e) => return Ok(Outcome::Skip(format!("PNG optimizer: {e}"))),
    };
    if saving(data.len(), out.len()) < lossless_floor(min_saving) {
        return Ok(Outcome::Skip(format!("lossless optimization saves < {:.0}%", lossless_floor(min_saving))));
    }
    // belt and braces: pixels must be identical
    let a = image::load_from_memory(&data)?.into_rgba16();
    let b = image::load_from_memory(&out)?.into_rgba16();
    if a.dimensions() != b.dimensions() || a.as_raw() != b.as_raw() {
        return Ok(Outcome::Skip("optimizer output differs — kept original".into()));
    }
    Ok(Outcome::Done(Candidate { bytes: out, metric: "lossless", score: 100.0, setting: "oxipng lossless".into() }))
}
