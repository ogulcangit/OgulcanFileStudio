//! Quality scores (absolute 0..100), keeper preferences and human-readable reasons.

use crate::util::{fmt_bytes, is_under};

/// The subset of a `files` row the ranking logic needs.
#[derive(Debug, Clone, Default)]
pub struct Rec {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub kind: String,
    pub format: String,
    pub is_raw: bool,
    pub size: i64,
    pub mtime: i64,
    pub full_hash: Option<String>,
    pub width: i64,
    pub height: i64,
    pub duration: f64,
    pub fps: f64,
    pub bitrate: i64,
    pub vcodec: String,
    pub acodec: Option<String>,
    pub bit_depth: i64,
    pub hdr: bool,
    pub taken_at: Option<i64>,
    pub camera: Option<String>,
    pub has_gps: bool,
    pub has_exif: bool,
    pub jpeg_quality: Option<i64>,
    pub sharpness: f64,
    pub phash: Option<u64>,
    pub dhash: Option<u64>,
    pub vhash: Vec<Option<u64>>,
    pub quality: f64,
    pub decision: Option<String>,
}

impl Rec {
    pub fn pixels(&self) -> f64 {
        (self.width.max(0) * self.height.max(0)) as f64
    }
    pub fn aspect(&self) -> Option<f64> {
        (self.width > 0 && self.height > 0).then(|| self.width as f64 / self.height as f64)
    }
}

fn clamp01(v: f64) -> f64 {
    v.clamp(0.0, 1.0)
}

fn lerp_table(x: f64, t: &[(f64, f64)]) -> f64 {
    if x <= t[0].0 {
        return t[0].1;
    }
    for w in t.windows(2) {
        let ((x0, y0), (x1, y1)) = (w[0], w[1]);
        if x <= x1 {
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
        }
    }
    t[t.len() - 1].1
}

pub fn image_fidelity(r: &Rec) -> f64 {
    if r.is_raw {
        return 1.0;
    }
    match r.format.as_str() {
        "png" | "tiff" | "bmp" | "exr" | "hdr" | "qoi" | "psd" | "tga" | "pnm" | "dds" | "sgi" | "pcx" => 0.9,
        "heic" | "avif" | "jxl" | "jp2" | "jxr" => 0.82,
        "jpeg" => match r.jpeg_quality {
            Some(q) => lerp_table(q as f64, &[(40.0, 0.3), (60.0, 0.42), (75.0, 0.56), (85.0, 0.7), (92.0, 0.8), (97.0, 0.86), (100.0, 0.88)]),
            None => 0.7,
        },
        "webp" => 0.62,
        "gif" => 0.3,
        "ico" | "xbm" | "xpm" => 0.2,
        _ => 0.5,
    }
}

pub fn image_quality(r: &Rec) -> f64 {
    let mp = r.pixels() / 1e6;
    let res = if mp > 0.0 { clamp01((mp / 0.05).ln() / (50.0f64 / 0.05).ln()) } else { 0.0 };
    let sharp = clamp01((1.0 + r.sharpness.max(0.0)).ln() / 1500f64.ln());
    let meta = (if r.has_exif { 0.4 } else { 0.0 })
        + (if r.taken_at.is_some() { 0.3 } else { 0.0 })
        + (if r.camera.is_some() { 0.15 } else { 0.0 })
        + (if r.has_gps { 0.15 } else { 0.0 });
    let q = 0.45 * res + 0.30 * image_fidelity(r) + 0.15 * sharp + 0.10 * meta;
    (q * 1000.0).round() / 10.0
}

pub fn codec_factor(codec: &str) -> f64 {
    match codec {
        "av1" => 2.0,
        "hevc" | "vp9" | "vvc" => 1.6,
        "h264" | "vp8" => 1.0,
        "mpeg4" | "msmpeg4v3" | "msmpeg4v2" | "wmv3" | "vc1" | "theora" | "rv40" | "rv30" => 0.7,
        "mpeg2video" | "mpeg1video" | "wmv2" | "wmv1" | "h263" | "flv1" => 0.55,
        "dvvideo" => 0.3,
        "prores" | "dnxhd" | "cfhd" => 0.35,
        "mjpeg" => 0.25,
        "rawvideo" | "ffv1" | "huffyuv" | "utvideo" => 0.1,
        _ => 0.8,
    }
}

pub fn video_bpp(r: &Rec) -> f64 {
    let px = r.pixels() * r.fps.max(1.0);
    if px <= 0.0 { 0.0 } else { r.bitrate.max(0) as f64 / px }
}

pub fn video_quality(r: &Rec) -> f64 {
    let px = r.pixels();
    let res = if px > 0.0 { clamp01((px / 76800.0).ln() / (8_294_400f64 / 76800.0).ln()) } else { 0.0 };
    let eff = video_bpp(r) * codec_factor(&r.vcodec);
    let rate = if eff > 0.0 { clamp01((eff / 0.01).ln() / 30f64.ln()) } else { 0.0 };
    let fps = clamp01(r.fps / 60.0);
    let extra = (if r.acodec.is_some() { 0.5 } else { 0.0 }) + (if r.bit_depth >= 10 || r.hdr { 0.5 } else { 0.0 });
    let meta = (if r.taken_at.is_some() { 0.5 } else { 0.0 })
        + (if r.camera.is_some() { 0.25 } else { 0.0 })
        + (if r.has_gps { 0.25 } else { 0.0 });
    let q = 0.45 * res + 0.30 * rate + 0.10 * fps + 0.10 * extra + 0.05 * meta;
    (q * 1000.0).round() / 10.0
}

pub fn quality(r: &Rec) -> f64 {
    if r.kind == "video" { video_quality(r) } else { image_quality(r) }
}

pub struct Prefs {
    pub prefer: Vec<String>,
    pub avoid: Vec<String>,
}

const COPY_MARKERS: &[&str] = &[
    " - copy", "- copy", "_copy", " copy", "copy of", "(copy", " kopya", "-kopya", "_kopya", "kopyası", " copie", " kopie",
    " copia", "_edited_copy",
];
const MESSAGING: &[&str] = &["whatsapp", "telegram", "signal", "messenger", "viber", "wechat", "\\sent\\", "-wa0", "_wa0"];
const JUNK_DIRS: &[&str] = &[
    "\\thumbnails\\", "\\.thumbnails\\", "\\.thumb\\", "\\cache\\", "\\caches\\", "\\temp\\", "\\tmp\\", "\\trash\\",
    "\\.trash\\", "\\recycle", "\\thumbs\\",
];

fn has_number_suffix(stem: &str) -> bool {
    // "IMG_0001 (2)" or "photo(1)"
    let s = stem.trim_end();
    if let Some(open) = s.rfind('(') {
        let inner = &s[open + 1..];
        if let Some(inner) = inner.strip_suffix(')') {
            return !inner.is_empty() && inner.len() <= 3 && inner.chars().all(|c| c.is_ascii_digit());
        }
    }
    false
}

/// Higher is a better place to keep a file. Also returns short notes for reasons.
pub fn path_score(r: &Rec, prefs: &Prefs) -> (f64, Vec<&'static str>) {
    let p = r.path.to_lowercase();
    let mut score = 0.0;
    let mut notes = Vec::new();
    if prefs.prefer.iter().any(|d| is_under(&r.path, d)) {
        score += 100.0;
        notes.push("in a preferred folder");
    }
    if prefs.avoid.iter().any(|d| is_under(&r.path, d)) {
        score -= 100.0;
        notes.push("in a remove-first folder");
    }
    let name = r.name.to_lowercase();
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(&name);
    if COPY_MARKERS.iter().any(|m| stem.contains(m)) || has_number_suffix(stem) {
        score -= 30.0;
        notes.push("name looks like a copy");
    }
    if MESSAGING.iter().any(|m| p.contains(m)) {
        score -= 25.0;
        notes.push("messaging-app copy");
    }
    if JUNK_DIRS.iter().any(|m| p.contains(m)) {
        score -= 40.0;
        notes.push("in a cache/temp folder");
    }
    if p.contains("\\downloads\\") {
        score -= 10.0;
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    if crate::media::from_ext(ext).map(|m| m.kind.as_str() != r.kind).unwrap_or(true) {
        score -= 20.0;
        notes.push("missing or wrong file extension");
    }
    if is_camera_name(stem) {
        score += 5.0;
    }
    score -= p.matches('\\').count() as f64 * 0.5;
    (score, notes)
}

/// Names cameras and phones give originals: IMG_1234, DSC01234, PXL_2021…, GOPR0001, DJI_0001, 20190601_123456 …
fn is_camera_name(stem: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "img_", "img", "dsc_", "dsc", "dscn", "dscf", "pxl_", "mvimg_", "vid_", "mov_", "gopr", "gh01", "gx01", "dji_",
        "sam_", "_mg_", "imgp", "cimg",
    ];
    let digits = |s: &str| s.chars().take_while(|c| c.is_ascii_digit()).count();
    PREFIXES.iter().any(|p| stem.strip_prefix(p).map(|rest| digits(rest) >= 3).unwrap_or(false))
        || (stem.len() >= 15 && digits(stem) == 8 && stem.as_bytes()[8] == b'_')
}

fn res(r: &Rec) -> String {
    format!("{}×{}", r.width, r.height)
}

fn mbps(b: i64) -> String {
    format!("{:.1} Mb/s", b as f64 / 1e6)
}

/// Why `m` ranks below the keeper `k`.
pub fn loser_reasons(m: &Rec, k: &Rec, same_bytes: bool, notes: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    if same_bytes {
        out.push("Exact copy of the keeper".to_string());
    } else {
        if k.pixels() > m.pixels() * 1.05 {
            out.push(format!("Lower resolution ({} vs {})", res(m), res(k)));
        }
        if m.kind == "image" {
            if k.is_raw && !m.is_raw {
                out.push("Keeper is the RAW original".to_string());
            }
            match (m.jpeg_quality, k.jpeg_quality) {
                (Some(a), Some(b)) if a + 3 < b => out.push(format!("More compressed (JPEG q{a} vs q{b})")),
                _ => {}
            }
            if m.format != k.format {
                out.push(format!("{} copy of a {} file", m.format.to_uppercase(), k.format.to_uppercase()));
            }
            if k.has_exif && !m.has_exif {
                out.push("Metadata stripped (no EXIF)".to_string());
            } else if k.taken_at.is_some() && m.taken_at.is_none() {
                out.push("Missing capture date".to_string());
            }
            if k.sharpness > 0.0 && m.sharpness < k.sharpness * 0.7 {
                out.push("Blurrier".to_string());
            }
        } else {
            if k.bitrate > 0 && m.bitrate > 0 && (m.bitrate as f64) < k.bitrate as f64 * 0.85 {
                out.push(format!("Lower bitrate ({} vs {})", mbps(m.bitrate), mbps(k.bitrate)));
            }
            if k.fps > m.fps + 1.0 {
                out.push(format!("Lower frame rate ({:.0} vs {:.0} fps)", m.fps, k.fps));
            }
            if k.duration > m.duration * 1.02 + 0.2 {
                out.push(format!("Shorter ({:.1}s vs {:.1}s)", m.duration, k.duration));
            }
            if k.acodec.is_some() && m.acodec.is_none() {
                out.push("No audio".to_string());
            }
            if m.vcodec != k.vcodec {
                out.push(format!("{} vs {}", m.vcodec.to_uppercase(), k.vcodec.to_uppercase()));
            }
        }
        if out.is_empty() {
            if m.size < k.size {
                out.push(format!("Smaller file ({} vs {})", fmt_bytes(m.size as u64), fmt_bytes(k.size as u64)));
            } else {
                out.push(format!("Lower quality score ({:.0} vs {:.0})", m.quality, k.quality));
            }
        }
    }
    for n in notes {
        out.push(capitalise(n));
    }
    out
}

pub fn keeper_reasons(k: &Rec, others: &[&Rec], notes: &[&str]) -> Vec<String> {
    let mut out = vec!["Best copy".to_string()];
    if others.iter().all(|o| o.pixels() <= k.pixels()) && others.iter().any(|o| o.pixels() < k.pixels()) {
        out.push("Highest resolution".to_string());
    }
    if k.is_raw {
        out.push("RAW original".to_string());
    }
    if k.has_exif && others.iter().any(|o| !o.has_exif) {
        out.push("Original metadata".to_string());
    }
    if others.iter().all(|o| o.mtime >= k.mtime) && others.iter().any(|o| o.mtime > k.mtime) {
        out.push("Oldest copy".to_string());
    }
    for n in notes {
        if *n == "in a preferred folder" {
            out.push("In a preferred folder".to_string());
        }
    }
    out
}

fn capitalise(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn img(w: i64, q: Option<i64>, exif: bool) -> Rec {
        Rec { kind: "image".into(), format: "jpeg".into(), width: w, height: w * 3 / 4, jpeg_quality: q, has_exif: exif, sharpness: 400.0, ..Default::default() }
    }

    #[test]
    fn original_beats_whatsapp_copy() {
        let orig = img(4032, Some(95), true);
        let copy = img(1600, Some(75), false);
        assert!(image_quality(&orig) > image_quality(&copy) + 10.0);
    }

    #[test]
    fn copy_names() {
        let prefs = Prefs { prefer: vec![], avoid: vec![] };
        let a = Rec { path: r"D:\P\IMG_1.jpg".into(), name: "IMG_1.jpg".into(), ..Default::default() };
        let b = Rec { path: r"D:\P\IMG_1 (1).jpg".into(), name: "IMG_1 (1).jpg".into(), ..Default::default() };
        let c = Rec { path: r"D:\P\IMG_1 - Kopya.jpg".into(), name: "IMG_1 - Kopya.jpg".into(), ..Default::default() };
        assert!(path_score(&a, &prefs).0 > path_score(&b, &prefs).0);
        assert!(path_score(&a, &prefs).0 > path_score(&c, &prefs).0);
    }
}
