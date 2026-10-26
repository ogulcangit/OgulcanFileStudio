//! Pixel access for every still-image family plus the perceptual features
//! computed from them (pHash, dHash, sharpness, thumbnails).

use crate::exifmeta::{self, ExifMeta};
use crate::ffmpeg::Tools;
use crate::jpeg;
use crate::media::{Decoder, MediaType};
use anyhow::{Context, Result, anyhow, bail};
use std::path::Path;

/// A downscaled, display-oriented RGB8 image.
#[derive(Clone)]
pub struct Small {
    pub w: usize,
    pub h: usize,
    pub rgb: Vec<u8>,
}

pub struct ImageInfo {
    /// Full resolution in display orientation.
    pub width: u32,
    pub height: u32,
    pub exif: ExifMeta,
    pub jpeg_quality: Option<u8>,
    pub ofs_optimized: bool,
    pub small: Option<Small>,
}

/// Decoded short side we aim for; enough for hashes, sharpness and thumbnails.
const TARGET_SHORT: usize = 320;
const MAX_LONG: usize = 640;

pub fn load(path: &Path, mt: &MediaType, tools: &Tools) -> Result<ImageInfo> {
    let data = std::fs::read(path).with_context(|| "read failed")?;
    load_from(&data, path, mt, tools)
}

pub fn load_from(data: &[u8], path: &Path, mt: &MediaType, tools: &Tools) -> Result<ImageInfo> {
    if data.is_empty() {
        bail!("empty file");
    }
    let exif = exifmeta::read(data);
    let mut info = ImageInfo { width: 0, height: 0, exif, jpeg_quality: None, ofs_optimized: false, small: None };
    let mut apply_orientation = true;
    match mt.decoder {
        Decoder::Jpeg => {
            if jpeg::is_truncated(data) {
                bail!("truncated JPEG (image data is incomplete)");
            }
            let segs = jpeg::segments(data);
            info.jpeg_quality = jpeg::estimate_quality(&segs);
            info.ofs_optimized = jpeg::is_ofs_optimized(&segs);
            match jpeg::decode(data, TARGET_SHORT) {
                Ok(d) => {
                    let ji = jpeg::info(&segs);
                    info.width = ji.map(|j| j.width).unwrap_or(d.width as u32);
                    info.height = ji.map(|j| j.height).unwrap_or(d.height as u32);
                    info.small = Some(fit(Small { w: d.width, h: d.height, rgb: d.rgb }, MAX_LONG));
                }
                // CMYK/YCCK and other exotic JPEGs: the image crate can convert them.
                Err(e) => match native(data, None) {
                    Ok((w, h, s)) => {
                        info.width = w;
                        info.height = h;
                        info.small = Some(s);
                    }
                    Err(_) => return Err(e),
                },
            }
        }
        Decoder::Native => {
            let fmt = image::ImageFormat::from_path(path).ok();
            match native(data, fmt) {
                Ok((w, h, s)) => {
                    info.width = w;
                    info.height = h;
                    info.small = Some(s);
                }
                Err(e) => {
                    // e.g. JPEG-compressed or planar TIFF the pure-Rust decoder rejects
                    let (w, h, s) = via_ffmpeg(path, tools).map_err(|_| e)?;
                    info.width = w;
                    info.height = h;
                    info.small = Some(s);
                    apply_orientation = false;
                }
            }
        }
        Decoder::Raw => match raw_preview(data) {
            Some((w, h, s)) => {
                info.width = w.max(info.exif.width.unwrap_or(0));
                info.height = h.max(info.exif.height.unwrap_or(0));
                info.small = Some(s);
            }
            None => {
                let (w, h, s) = via_ffmpeg(path, tools).context("no embedded preview")?;
                info.width = w;
                info.height = h;
                info.small = Some(s);
                apply_orientation = false;
            }
        },
        Decoder::Ffmpeg => {
            let (mut w, mut h, s) = via_ffmpeg(path, tools)?;
            if let Some((iw, ih)) = heif_dims(data) {
                if (iw as u64 * ih as u64) > (w as u64 * h as u64) {
                    // ispe is stored before rotation; follow the decoded aspect.
                    let rotated = (iw > ih) != (s.w > s.h);
                    (w, h) = if rotated { (ih, iw) } else { (iw, ih) };
                }
            }
            info.width = w;
            info.height = h;
            info.small = Some(s);
            apply_orientation = false;
        }
        Decoder::None => {}
    }
    if apply_orientation && info.exif.orientation > 1 {
        if let Some(s) = info.small.take() {
            info.small = Some(orient(s, info.exif.orientation));
        }
        if info.exif.orientation >= 5 {
            std::mem::swap(&mut info.width, &mut info.height);
        }
    }
    Ok(info)
}

fn native(data: &[u8], fmt: Option<image::ImageFormat>) -> Result<(u32, u32, Small)> {
    let img = match fmt {
        Some(f) => image::load_from_memory_with_format(data, f).or_else(|_| image::load_from_memory(data)),
        None => image::load_from_memory(data),
    }
    .map_err(|e| anyhow!("decode failed: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let rgb = img.into_rgb8();
    let s = fit(Small { w: w as usize, h: h as usize, rgb: rgb.into_raw() }, MAX_LONG);
    Ok((w, h, s))
}

/// Largest decodable embedded JPEG inside a camera RAW (CR2/CR3/NEF/ARW/DNG/RAF/ORF/RW2 …).
/// Lossless-JPEG sensor data (SOF3) is ignored; only baseline/progressive previews count.
fn raw_preview(data: &[u8]) -> Option<(u32, u32, Small)> {
    let mut cands: Vec<(usize, u32, u32)> = Vec::new();
    let mut i = 0;
    while i + 3 < data.len() && cands.len() < 64 {
        let Some(off) = memchr3(&data[i..]) else { break };
        let pos = i + off;
        let segs = jpeg::segments(&data[pos..]);
        let lossy = segs.iter().any(|s| matches!(s.marker, 0xC0 | 0xC1 | 0xC2));
        if let (true, Some(ji)) = (lossy, jpeg::info(&segs)) {
            if ji.width >= 64 && ji.height >= 64 && segs.iter().any(|s| s.marker == 0xDA) {
                cands.push((pos, ji.width, ji.height));
            }
        }
        i = pos + 3;
    }
    cands.sort_by_key(|&(_, w, h)| std::cmp::Reverse(w as u64 * h as u64));
    cands.into_iter().take(3).find_map(|(pos, w, h)| {
        let d = jpeg::decode(&data[pos..], TARGET_SHORT).ok()?;
        Some((w, h, fit(Small { w: d.width, h: d.height, rgb: d.rgb }, MAX_LONG)))
    })
}

fn memchr3(hay: &[u8]) -> Option<usize> {
    hay.windows(3).position(|w| w[0] == 0xFF && w[1] == 0xD8 && w[2] == 0xFF)
}

/// Max `ispe` (image spatial extents) in a HEIF/AVIF container = the primary/grid image size.
pub fn heif_dims(data: &[u8]) -> Option<(u32, u32)> {
    let lim = data.len().min(4 << 20);
    let hay = &data[..lim];
    let mut best: Option<(u32, u32)> = None;
    let mut i = 0;
    while let Some(p) = hay[i..].windows(4).position(|w| w == b"ispe") {
        let at = i + p;
        if at + 16 <= hay.len() {
            let w = u32::from_be_bytes(hay[at + 8..at + 12].try_into().ok()?);
            let h = u32::from_be_bytes(hay[at + 12..at + 16].try_into().ok()?);
            if w > 0 && h > 0 && w < 1 << 16 && h < 1 << 16 && best.map(|(bw, bh)| w * h > bw * bh).unwrap_or(true) {
                best = Some((w, h));
            }
        }
        i = at + 4;
    }
    best
}

fn via_ffmpeg(path: &Path, tools: &Tools) -> Result<(u32, u32, Small)> {
    let vf = format!("scale=w={MAX_LONG}:h={MAX_LONG}:force_original_aspect_ratio=decrease:flags=area,format=rgb24");
    let run = |map: Option<&str>| tools.decode_still(path, map, &vf);
    let (out, stderr) = run(None)?;
    let img = image::load_from_memory_with_format(&out, image::ImageFormat::Bmp)
        .map_err(|e| anyhow!("ffmpeg output: {e}"))?
        .into_rgb8();
    let (sw, sh) = (img.width() as usize, img.height() as usize);
    let (mut w, mut h) = largest_dims(&stderr).unwrap_or((sw as u32, sh as u32));
    // HEIF tile grids: default mapping may give one 512px tile; retry with the stream group.
    if stderr.contains("Tile Grid") && sw <= 512 && sh <= 512 {
        if let Ok((out2, _)) = run(Some("0:g:0")) {
            if let Ok(img2) = image::load_from_memory_with_format(&out2, image::ImageFormat::Bmp) {
                let img2 = img2.into_rgb8();
                let s = Small { w: img2.width() as usize, h: img2.height() as usize, rgb: img2.into_raw() };
                return Ok((w, h, s));
            }
        }
    }
    if (w > h) != (sw > sh) && sw != sh {
        std::mem::swap(&mut w, &mut h);
    }
    Ok((w, h, Small { w: sw, h: sh, rgb: img.into_raw() }))
}

/// Largest WxH mentioned in ffmpeg's input stream description.
pub fn largest_dims(stderr: &str) -> Option<(u32, u32)> {
    let mut best: Option<(u32, u32)> = None;
    for line in stderr.lines() {
        if line.starts_with("Output #") {
            break;
        }
        if !(line.contains("Video:") || line.contains("Tile Grid")) {
            continue;
        }
        for tok in line.split([',', ' ']) {
            let Some((a, b)) = tok.split_once('x') else { continue };
            if let (Ok(w), Ok(h)) = (a.parse::<u32>(), b.parse::<u32>()) {
                if w >= 8 && h >= 8 && best.map(|(bw, bh)| w * h > bw * bh).unwrap_or(true) {
                    best = Some((w, h));
                }
            }
        }
    }
    best
}

// ---------- pixel helpers ----------

pub fn fit_dims(w: usize, h: usize, max_long: usize) -> (usize, usize) {
    let long = w.max(h);
    if long <= max_long {
        return (w, h);
    }
    let s = max_long as f64 / long as f64;
    (((w as f64 * s).round() as usize).max(1), ((h as f64 * s).round() as usize).max(1))
}

pub fn fit(s: Small, max_long: usize) -> Small {
    let (w, h) = fit_dims(s.w, s.h, max_long);
    if (w, h) == (s.w, s.h) {
        return s;
    }
    Small { w, h, rgb: resize_area(&s.rgb, s.w, s.h, 3, w, h) }
}

/// Box-filter downscale (area average), `ch` interleaved channels.
pub fn resize_area(src: &[u8], sw: usize, sh: usize, ch: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh * ch];
    let xs: Vec<(usize, usize)> = (0..dw)
        .map(|x| {
            let a = x * sw / dw;
            let b = ((x + 1) * sw).div_ceil(dw).max(a + 1).min(sw);
            (a, b)
        })
        .collect();
    let mut acc = vec![0u32; ch];
    for y in 0..dh {
        let y0 = y * sh / dh;
        let y1 = ((y + 1) * sh).div_ceil(dh).max(y0 + 1).min(sh);
        for (x, &(x0, x1)) in xs.iter().enumerate() {
            acc.iter_mut().for_each(|a| *a = 0);
            for yy in y0..y1 {
                let row = &src[(yy * sw + x0) * ch..(yy * sw + x1) * ch];
                for px in row.chunks_exact(ch) {
                    for c in 0..ch {
                        acc[c] += px[c] as u32;
                    }
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u32;
            let o = (y * dw + x) * ch;
            for c in 0..ch {
                out[o + c] = ((acc[c] + n / 2) / n) as u8;
            }
        }
    }
    out
}

pub fn to_gray(rgb: &[u8]) -> Vec<u8> {
    rgb.chunks_exact(3).map(|p| ((p[0] as u32 * 299 + p[1] as u32 * 587 + p[2] as u32 * 114 + 500) / 1000) as u8).collect()
}

/// Applies an EXIF orientation (2..8) to an RGB image.
pub fn orient(s: Small, o: u8) -> Small {
    let (w, h) = (s.w, s.h);
    let (nw, nh) = if o >= 5 { (h, w) } else { (w, h) };
    let mut out = vec![0u8; s.rgb.len()];
    for y in 0..h {
        for x in 0..w {
            let (nx, ny) = match o {
                2 => (w - 1 - x, y),
                3 => (w - 1 - x, h - 1 - y),
                4 => (x, h - 1 - y),
                5 => (y, x),
                6 => (h - 1 - y, x),
                7 => (h - 1 - y, w - 1 - x),
                8 => (y, w - 1 - x),
                _ => (x, y),
            };
            let si = (y * w + x) * 3;
            let di = (ny * nw + nx) * 3;
            out[di..di + 3].copy_from_slice(&s.rgb[si..si + 3]);
        }
    }
    Small { w: nw, h: nh, rgb: out }
}

// ---------- perceptual features ----------

pub struct Features {
    /// None for flat/blank images (they would match everything).
    pub phash: Option<u64>,
    pub dhash: Option<u64>,
    pub sharpness: f64,
}

fn cos_table() -> &'static [[f64; 32]; 32] {
    static T: std::sync::OnceLock<[[f64; 32]; 32]> = std::sync::OnceLock::new();
    T.get_or_init(|| {
        let mut t = [[0f64; 32]; 32];
        for (u, row) in t.iter_mut().enumerate() {
            for (x, v) in row.iter_mut().enumerate() {
                *v = ((2 * x + 1) as f64 * u as f64 * std::f64::consts::PI / 64.0).cos();
            }
        }
        t
    })
}

/// 64-bit DCT perceptual hash from a 32x32 gray image.
pub fn phash32(g: &[u8]) -> u64 {
    let t = cos_table();
    // rows then columns, only the 8 lowest frequencies are needed
    let mut tmp = [[0f64; 32]; 8];
    for u in 0..8 {
        for y in 0..32 {
            let mut s = 0.0;
            for x in 0..32 {
                s += g[y * 32 + x] as f64 * t[u][x];
            }
            tmp[u][y] = s;
        }
    }
    let mut c = [0f64; 64];
    for v in 0..8 {
        for u in 0..8 {
            let mut s = 0.0;
            for y in 0..32 {
                s += tmp[u][y] * t[v][y];
            }
            c[v * 8 + u] = s;
        }
    }
    let mut ac: Vec<f64> = c[1..].to_vec();
    ac.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = (ac[31] + ac[32]) / 2.0;
    let mut h = 0u64;
    for (i, &v) in c.iter().enumerate() {
        if v > median {
            h |= 1 << i;
        }
    }
    h
}

fn dhash(g9x8: &[u8]) -> u64 {
    let mut h = 0u64;
    for y in 0..8 {
        for x in 0..8 {
            if g9x8[y * 9 + x] > g9x8[y * 9 + x + 1] {
                h |= 1 << (y * 8 + x);
            }
        }
    }
    h
}

fn stddev(g: &[u8]) -> f64 {
    let n = g.len() as f64;
    let mean = g.iter().map(|&v| v as f64).sum::<f64>() / n;
    (g.iter().map(|&v| (v as f64 - mean).powi(2)).sum::<f64>() / n).sqrt()
}

/// Variance of the 4-neighbour Laplacian on a gray image scaled to fit 256 px.
fn sharpness(gray: &[u8], w: usize, h: usize) -> f64 {
    let (sw, sh) = fit_dims(w, h, 256);
    let g = if (sw, sh) == (w, h) { gray.to_vec() } else { resize_area(gray, w, h, 1, sw, sh) };
    if sw < 3 || sh < 3 {
        return 0.0;
    }
    let mut sum = 0f64;
    let mut sq = 0f64;
    let mut n = 0f64;
    for y in 1..sh - 1 {
        for x in 1..sw - 1 {
            let c = g[y * sw + x] as f64 * 4.0;
            let l = c - g[y * sw + x - 1] as f64 - g[y * sw + x + 1] as f64 - g[(y - 1) * sw + x] as f64
                - g[(y + 1) * sw + x] as f64;
            sum += l;
            sq += l * l;
            n += 1.0;
        }
    }
    let mean = sum / n;
    sq / n - mean * mean
}

pub fn features(s: &Small) -> Features {
    let gray = to_gray(&s.rgb);
    let g32 = resize_area(&gray, s.w, s.h, 1, 32, 32);
    let g9 = resize_area(&gray, s.w, s.h, 1, 9, 8);
    // Only truly uniform images (blank, solid colour) are excluded; fine textures that
    // average out at 32x32 still get a hash.
    let flat = stddev(&gray) < 3.0;
    Features {
        phash: (!flat).then(|| phash32(&g32)),
        dhash: (!flat).then(|| dhash(&g9)),
        sharpness: sharpness(&gray, s.w, s.h),
    }
}

/// pHash of a 64x64 (or any size) gray frame, `None` when flat (black/fade frames).
pub fn frame_hash(gray: &[u8], w: usize, h: usize) -> Option<u64> {
    let g32 = resize_area(gray, w, h, 1, 32, 32);
    (stddev(&g32) >= 4.0).then(|| phash32(&g32))
}

pub fn thumb_jpeg(s: &Small) -> Result<Vec<u8>> {
    let t = fit(s.clone(), 320);
    jpeg::encode_thumb(t.w, t.h, &t.rgb)
}

pub fn hamming(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mosaic of pseudo-random rectangles: broadband content like a real photo.
    fn pattern(w: usize, h: usize, seed: u32) -> Small {
        let mut rng = seed.wrapping_mul(2654435761).wrapping_add(12345);
        let mut next = || {
            rng ^= rng << 13;
            rng ^= rng >> 17;
            rng ^= rng << 5;
            rng
        };
        let mut rgb = vec![90u8; w * h * 3];
        for _ in 0..40 {
            let (x0, y0) = (next() as usize % w, next() as usize % h);
            let (rw, rh) = (w / 8 + next() as usize % (w / 3), h / 8 + next() as usize % (h / 3));
            let c = [next() as u8, next() as u8, next() as u8];
            for y in y0..(y0 + rh).min(h) {
                for x in x0..(x0 + rw).min(w) {
                    rgb[(y * w + x) * 3..(y * w + x) * 3 + 3].copy_from_slice(&c);
                }
            }
        }
        Small { w, h, rgb }
    }

    #[test]
    fn resized_copies_hash_alike() {
        let a = pattern(640, 480, 0);
        let b = fit(a.clone(), 200);
        let c = pattern(640, 480, 3);
        let (fa, fb, fc) = (features(&a), features(&b), features(&c));
        assert!(hamming(fa.phash.unwrap(), fb.phash.unwrap()) <= 4);
        assert!(hamming(fa.phash.unwrap(), fc.phash.unwrap()) > 10);
    }

    #[test]
    fn flat_has_no_hash() {
        let s = Small { w: 64, h: 64, rgb: vec![128; 64 * 64 * 3] };
        assert!(features(&s).phash.is_none());
    }

    #[test]
    fn orientation_swaps() {
        let s = Small { w: 4, h: 2, rgb: (0..24).collect() };
        let r = orient(s, 6);
        assert_eq!((r.w, r.h), (2, 4));
    }
}
