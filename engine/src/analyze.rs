//! Per-file media analysis and its DB representation.

use crate::ffmpeg::Tools;
use crate::imaging;
use crate::media::{Kind, MediaType};
use crate::quality::{self, Rec};
use crate::util::hex64;
use crate::video;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::path::Path;

/// Bump when analysis output changes so old rows are re-analyzed.
pub const VERSION: i64 = 1;

#[derive(Debug, Default, Clone)]
pub struct Analysis {
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub duration: Option<f64>,
    pub fps: Option<f64>,
    pub bitrate: Option<i64>,
    pub vcodec: Option<String>,
    pub acodec: Option<String>,
    pub pix_fmt: Option<String>,
    pub bit_depth: Option<i64>,
    pub hdr: Option<bool>,
    pub taken_at: Option<i64>,
    pub camera: Option<String>,
    pub has_gps: bool,
    pub has_exif: bool,
    pub orientation: Option<i64>,
    pub jpeg_quality: Option<i64>,
    pub sharpness: Option<f64>,
    pub phash: Option<String>,
    pub dhash: Option<String>,
    pub vhash: Option<String>,
    pub quality: Option<f64>,
    pub error: Option<String>,
    pub ofs_optimized: bool,
}

pub fn analyze(path: &Path, mt: &MediaType, size: i64, tools: &Tools, perceptual: bool) -> Analysis {
    match mt.kind {
        Kind::Image => analyze_image(path, mt, size, tools, perceptual),
        Kind::Video => analyze_video(path, mt, size, tools, perceptual),
    }
}

fn analyze_image(path: &Path, mt: &MediaType, size: i64, tools: &Tools, perceptual: bool) -> Analysis {
    let mut a = Analysis::default();
    if mt.decoder == crate::media::Decoder::None {
        return a;
    }
    match imaging::load(path, mt, tools) {
        Ok(info) => {
            a.width = Some(info.width as i64);
            a.height = Some(info.height as i64);
            a.has_exif = info.exif.has_exif;
            a.orientation = Some(info.exif.orientation as i64);
            a.taken_at = info.exif.taken_at;
            a.camera = info.exif.camera.clone();
            a.has_gps = info.exif.has_gps;
            a.jpeg_quality = info.jpeg_quality.map(|q| q as i64);
            a.ofs_optimized = info.ofs_optimized;
            if let (true, Some(small)) = (perceptual, info.small.as_ref()) {
                let f = imaging::features(small);
                a.sharpness = Some((f.sharpness * 10.0).round() / 10.0);
                a.phash = f.phash.map(hex64);
                a.dhash = f.dhash.map(hex64);
            }
        }
        Err(e) => a.error = Some(format!("{e:#}")),
    }
    a.quality = Some(quality::image_quality(&rec_of(&a, mt, size)));
    a
}

fn analyze_video(path: &Path, mt: &MediaType, size: i64, tools: &Tools, perceptual: bool) -> Analysis {
    let mut a = Analysis::default();
    if mt.decoder == crate::media::Decoder::None {
        return a;
    }
    let info = match video::probe(tools, path) {
        Ok(i) => i,
        Err(e) => {
            a.error = Some(format!("{e:#}"));
            return a;
        }
    };
    a.width = Some(info.width as i64);
    a.height = Some(info.height as i64);
    a.duration = Some((info.duration * 1000.0).round() / 1000.0);
    a.fps = Some((info.fps * 1000.0).round() / 1000.0);
    a.bitrate = Some(info.bitrate as i64);
    a.vcodec = Some(info.vcodec.clone());
    a.acodec = info.acodec.clone();
    a.pix_fmt = Some(info.pix_fmt.clone());
    a.bit_depth = Some(info.bit_depth as i64);
    a.hdr = Some(info.hdr);
    a.taken_at = info.taken_at;
    a.camera = info.camera.clone();
    a.has_gps = info.has_gps;
    a.ofs_optimized = info.ofs_optimized;
    if perceptual {
        match video::signature(tools, path, &info) {
            Ok(frames) => a.vhash = Some(video::vhash_hex(&frames)),
            Err(e) => a.error = Some(format!("{e:#}")),
        }
    }
    a.quality = Some(quality::video_quality(&rec_of(&a, mt, size)));
    a
}

fn rec_of(a: &Analysis, mt: &MediaType, size: i64) -> Rec {
    Rec {
        kind: mt.kind.as_str().into(),
        format: mt.format.into(),
        is_raw: mt.is_raw,
        size,
        width: a.width.unwrap_or(0),
        height: a.height.unwrap_or(0),
        duration: a.duration.unwrap_or(0.0),
        fps: a.fps.unwrap_or(0.0),
        bitrate: a.bitrate.unwrap_or(0),
        vcodec: a.vcodec.clone().unwrap_or_default(),
        acodec: a.acodec.clone(),
        bit_depth: a.bit_depth.unwrap_or(8),
        hdr: a.hdr.unwrap_or(false),
        taken_at: a.taken_at,
        camera: a.camera.clone(),
        has_gps: a.has_gps,
        has_exif: a.has_exif,
        jpeg_quality: a.jpeg_quality,
        sharpness: a.sharpness.unwrap_or(0.0),
        ..Default::default()
    }
}

pub fn write(conn: &Connection, id: i64, a: &Analysis) -> rusqlite::Result<usize> {
    conn.prepare_cached(
        "UPDATE files SET analyzed=?2, width=?3, height=?4, duration=?5, fps=?6, bitrate=?7, vcodec=?8, acodec=?9,
         pix_fmt=?10, bit_depth=?11, hdr=?12, taken_at=?13, camera=?14, has_gps=?15, has_exif=?16, orientation=?17,
         jpeg_quality=?18, sharpness=?19, phash=?20, dhash=?21, vhash=?22, quality=?23, error=?24, ofs_optimized=?25
         WHERE id=?1",
    )?
    .execute(params![
        id,
        VERSION,
        a.width,
        a.height,
        a.duration,
        a.fps,
        a.bitrate,
        a.vcodec,
        a.acodec,
        a.pix_fmt,
        a.bit_depth,
        a.hdr,
        a.taken_at,
        a.camera,
        a.has_gps,
        a.has_exif,
        a.orientation,
        a.jpeg_quality,
        a.sharpness,
        a.phash,
        a.dhash,
        a.vhash,
        a.quality,
        a.error,
        a.ofs_optimized
    ])
}

/// Byte-identical files share one analysis: copy it from an analyzed sibling.
pub fn copy_to_exact_siblings(conn: &Connection) -> rusqlite::Result<usize> {
    conn.execute(
        "UPDATE files AS f SET analyzed=r.analyzed, width=r.width, height=r.height, duration=r.duration, fps=r.fps,
           bitrate=r.bitrate, vcodec=r.vcodec, acodec=r.acodec, pix_fmt=r.pix_fmt, bit_depth=r.bit_depth, hdr=r.hdr,
           taken_at=r.taken_at, camera=r.camera, has_gps=r.has_gps, has_exif=r.has_exif, orientation=r.orientation,
           jpeg_quality=r.jpeg_quality, sharpness=r.sharpness, phash=r.phash, dhash=r.dhash, vhash=r.vhash,
           quality=r.quality, error=r.error, ofs_optimized=r.ofs_optimized, thumb=COALESCE(f.thumb, r.thumb)
         FROM files AS r
         WHERE f.full_hash IS NOT NULL AND r.full_hash = f.full_hash AND r.id <> f.id
           AND f.analyzed < ?1 AND r.analyzed = ?1",
        [VERSION],
    )
}

pub fn to_json(path: &Path, mt: &MediaType, size: i64, a: &Analysis) -> Value {
    json!({
        "path": path.to_string_lossy(), "kind": mt.kind.as_str(), "format": mt.format, "is_raw": mt.is_raw, "size": size,
        "width": a.width, "height": a.height, "duration": a.duration, "fps": a.fps, "bitrate": a.bitrate,
        "vcodec": a.vcodec, "acodec": a.acodec, "pix_fmt": a.pix_fmt, "bit_depth": a.bit_depth, "hdr": a.hdr,
        "taken_at": a.taken_at, "camera": a.camera, "has_gps": a.has_gps, "has_exif": a.has_exif,
        "orientation": a.orientation, "jpeg_quality": a.jpeg_quality, "sharpness": a.sharpness,
        "phash": a.phash, "dhash": a.dhash, "vhash": a.vhash, "quality": a.quality, "error": a.error,
        "ofs_optimized": a.ofs_optimized,
    })
}
