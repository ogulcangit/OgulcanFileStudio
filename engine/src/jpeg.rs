//! JPEG specifics: marker parsing, quality estimation, scaled decoding,
//! lossless re-pack (jpegtran-style) and mozjpeg re-encoding.

use anyhow::{Result, anyhow, bail};
use mozjpeg_sys as ffi;
use std::os::raw::{c_int, c_ulong};
use std::panic::{AssertUnwindSafe, catch_unwind};

pub struct Segment<'a> {
    pub marker: u8,
    pub data: &'a [u8],
}

/// Header segments up to SOS (APPn, COM, DQT, SOFn …).
pub fn segments(data: &[u8]) -> Vec<Segment<'_>> {
    let mut out = Vec::new();
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return out;
    }
    let mut i = 2;
    while i + 4 <= data.len() {
        if data[i] != 0xFF {
            break;
        }
        let marker = data[i + 1];
        if marker == 0xFF {
            i += 1;
            continue;
        }
        if marker == 0xD8 || (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            i += 2;
            continue;
        }
        if marker == 0xD9 {
            break;
        }
        let len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
        if len < 2 || i + 2 + len > data.len() {
            break;
        }
        out.push(Segment { marker, data: &data[i + 4..i + 2 + len] });
        if marker == 0xDA {
            break;
        }
        i += 2 + len;
    }
    out
}

/// True when the entropy-coded data never reaches an EOI marker (cut-off download/copy).
/// libjpeg only warns about this and pads the image with gray.
pub fn is_truncated(data: &[u8]) -> bool {
    let mut i = 2;
    // skip header segments up to and including the first SOS
    while i + 4 <= data.len() && data[i] == 0xFF {
        let m = data[i + 1];
        if m == 0xFF {
            i += 1;
            continue;
        }
        let len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
        i += 2 + len;
        if m == 0xDA {
            break;
        }
    }
    if i >= data.len() {
        return true;
    }
    !data[i..].windows(2).any(|w| w[0] == 0xFF && w[1] == 0xD9)
}

const STD_LUMA: [u16; 64] = [
    16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51,
    87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101,
    72, 92, 95, 98, 112, 100, 103, 99,
];

/// Estimates the IJG quality (1..100) from the luminance quantisation table.
/// Order of entries does not matter because we compare sums.
pub fn estimate_quality(segs: &[Segment]) -> Option<u8> {
    for s in segs.iter().filter(|s| s.marker == 0xDB) {
        let d = s.data;
        let mut i = 0;
        while i < d.len() {
            let pq = d[i] >> 4;
            let tq = d[i] & 0x0F;
            i += 1;
            let n = if pq == 0 { 64 } else { 128 };
            if i + n > d.len() {
                return None;
            }
            if tq == 0 {
                let mut sum = 0f64;
                for k in 0..64 {
                    sum += if pq == 0 { d[i + k] as f64 } else { u16::from_be_bytes([d[i + 2 * k], d[i + 2 * k + 1]]) as f64 };
                }
                let std: f64 = STD_LUMA.iter().map(|&v| v as f64).sum();
                let scale = sum / std * 100.0; // IJG scale factor in percent
                let q = if scale <= 100.0 { (200.0 - scale) / 2.0 } else { 5000.0 / scale };
                return Some(q.round().clamp(1.0, 100.0) as u8);
            }
            i += n;
        }
    }
    None
}

#[derive(Debug, Clone, Copy)]
pub struct JpegInfo {
    pub width: u32,
    pub height: u32,
    pub components: u8,
    pub progressive: bool,
    /// (h, v) sampling of the first component.
    pub sampling: (u8, u8),
}

pub fn info(segs: &[Segment]) -> Option<JpegInfo> {
    let s = segs.iter().find(|s| matches!(s.marker, 0xC0..=0xCF) && !matches!(s.marker, 0xC4 | 0xC8 | 0xCC))?;
    let d = s.data;
    if d.len() < 6 {
        return None;
    }
    let height = u16::from_be_bytes([d[1], d[2]]) as u32;
    let width = u16::from_be_bytes([d[3], d[4]]) as u32;
    let components = d[5];
    let sampling = if d.len() >= 8 { (d[7] >> 4, d[7] & 0x0F) } else { (1, 1) };
    Some(JpegInfo { width, height, components, progressive: matches!(s.marker, 0xC2 | 0xC6 | 0xCA | 0xCE), sampling })
}

pub struct Decoded {
    pub width: usize,
    pub height: usize,
    /// RGB8 interleaved.
    pub rgb: Vec<u8>,
}

fn panic_msg(e: Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = e.downcast_ref::<String>() {
        s.clone()
    } else if let Some(s) = e.downcast_ref::<&str>() {
        s.to_string()
    } else {
        "libjpeg error".into()
    }
}

/// Decodes with DCT-domain downscaling so the short side is at least `min_short` pixels.
/// `min_short = 0` decodes at full size.
pub fn decode(data: &[u8], min_short: usize) -> Result<Decoded> {
    catch_unwind(AssertUnwindSafe(|| -> Result<Decoded> {
        let mut d = mozjpeg::Decompress::new_mem(data)?;
        let (w, h) = d.size();
        if min_short > 0 {
            let short = w.min(h).max(1);
            let mut num = 1u8;
            while num < 8 && short * num as usize / 8 < min_short {
                num += 1;
            }
            d.scale(num);
        }
        d.do_fancy_upsampling(min_short == 0);
        let mut s = d.rgb()?;
        let (width, height) = (s.width(), s.height());
        let rgb: Vec<u8> = s.read_scanlines::<u8>()?;
        let _ = s.finish();
        if rgb.len() != width * height * 3 {
            bail!("truncated JPEG");
        }
        Ok(Decoded { width, height, rgb })
    }))
    .map_err(|e| anyhow!(panic_msg(e)))?
}

/// Decodes luminance only (for grayscale sources).
pub fn decode_gray(data: &[u8]) -> Result<(usize, usize, Vec<u8>)> {
    catch_unwind(AssertUnwindSafe(|| -> Result<(usize, usize, Vec<u8>)> {
        let d = mozjpeg::Decompress::new_mem(data)?;
        let mut s = d.grayscale()?;
        let (w, h) = (s.width(), s.height());
        let px: Vec<u8> = s.read_scanlines::<u8>()?;
        let _ = s.finish();
        Ok((w, h, px))
    }))
    .map_err(|e| anyhow!(panic_msg(e)))?
}

/// Metadata segments worth carrying over on re-encode (EXIF/XMP, ICC, IPTC, comments …).
fn keep_marker(m: u8, data: &[u8]) -> bool {
    match m {
        0xE0 => !data.starts_with(b"JFIF\0"),
        0xEE => !data.starts_with(b"Adobe"),
        0xE1..=0xEF | 0xFE => !(m == 0xFE && data.starts_with(OFS_COMMENT)),
        _ => false,
    }
}

pub const OFS_COMMENT: &[u8] = b"OgulcanFileStudio";

pub fn is_ofs_optimized(segs: &[Segment]) -> bool {
    segs.iter().any(|s| s.marker == 0xFE && s.data.starts_with(OFS_COMMENT))
}

/// mozjpeg re-encode of already-decoded pixels, copying metadata markers from `orig`.
pub fn encode(orig: &[u8], width: usize, height: usize, pixels: &[u8], gray: bool, quality: f32) -> Result<Vec<u8>> {
    let segs = segments(orig);
    catch_unwind(AssertUnwindSafe(|| -> Result<Vec<u8>> {
        let cs = if gray { mozjpeg::ColorSpace::JCS_GRAYSCALE } else { mozjpeg::ColorSpace::JCS_RGB };
        let mut c = mozjpeg::Compress::new(cs);
        c.set_size(width, height);
        c.set_quality(quality);
        c.set_progressive_mode();
        c.set_optimize_coding(true);
        // scan optimization doubles encode time for ~3 % size; trellis quantization stays on
        c.set_optimize_scans(false);
        let mut c = c.start_compress(Vec::with_capacity(orig.len() / 2))?;
        for s in &segs {
            if keep_marker(s.marker, s.data) {
                let m = if s.marker == 0xFE { mozjpeg::Marker::COM } else { mozjpeg::Marker::APP(s.marker - 0xE0) };
                c.write_marker(m, s.data);
            }
        }
        c.write_marker(mozjpeg::Marker::COM, OFS_COMMENT);
        c.write_scanlines(pixels)?;
        Ok(c.finish()?)
    }))
    .map_err(|e| anyhow!(panic_msg(e)))?
}

/// Small, fast JPEG for thumbnails.
pub fn encode_thumb(width: usize, height: usize, rgb: &[u8]) -> Result<Vec<u8>> {
    catch_unwind(AssertUnwindSafe(|| -> Result<Vec<u8>> {
        let mut c = mozjpeg::Compress::new(mozjpeg::ColorSpace::JCS_RGB);
        c.set_size(width, height);
        c.set_fastest_defaults();
        c.set_quality(80.0);
        let mut c = c.start_compress(Vec::new())?;
        c.write_scanlines(rgb)?;
        Ok(c.finish()?)
    }))
    .map_err(|e| anyhow!(panic_msg(e)))?
}

#[cold]
extern "C-unwind" fn silence(_c: &mut ffi::jpeg_common_struct, _l: c_int) {}

#[cold]
extern "C-unwind" fn fatal(c: &mut ffi::jpeg_common_struct) {
    let code = unsafe { c.err.as_ref().map(|e| e.msg_code).unwrap_or(0) };
    std::panic::resume_unwind(Box::new(format!("libjpeg error code {code}")));
}

struct Structs {
    err: Box<ffi::jpeg_error_mgr>,
    src: Box<ffi::jpeg_decompress_struct>,
    dst: Box<ffi::jpeg_compress_struct>,
    src_ok: bool,
    dst_ok: bool,
    out: *mut u8,
}

impl Drop for Structs {
    fn drop(&mut self) {
        unsafe {
            if self.dst_ok {
                ffi::jpeg_destroy_compress(&mut self.dst);
            }
            if self.src_ok {
                ffi::jpeg_destroy_decompress(&mut self.src);
            }
            if !self.out.is_null() {
                libc_free(self.out);
            }
        }
    }
}

unsafe extern "C" {
    #[link_name = "free"]
    fn libc_free_raw(p: *mut std::ffi::c_void);
}
unsafe fn libc_free(p: *mut u8) {
    unsafe { libc_free_raw(p as *mut std::ffi::c_void) }
}

/// Lossless re-pack: same DCT coefficients, optimized Huffman tables, progressive scans.
/// Pixels are bit-identical to the source; all metadata markers are kept.
pub fn lossless_repack(data: &[u8]) -> Result<Vec<u8>> {
    catch_unwind(AssertUnwindSafe(|| -> Result<Vec<u8>> {
        unsafe {
            let mut st = Structs {
                err: Box::new(std::mem::zeroed()),
                src: Box::new(std::mem::zeroed()),
                dst: Box::new(std::mem::zeroed()),
                src_ok: false,
                dst_ok: false,
                out: std::ptr::null_mut(),
            };
            ffi::jpeg_std_error(&mut st.err);
            st.err.error_exit = Some(fatal);
            st.err.emit_message = Some(silence);
            st.src.common.err = &mut *st.err;
            ffi::jpeg_create_decompress(&mut *st.src);
            st.src_ok = true;
            ffi::jpeg_mem_src(&mut st.src, data.as_ptr(), data.len() as c_ulong);
            for m in 0..16 {
                ffi::jpeg_save_markers(&mut st.src, 0xE0 + m, 0xFFFF);
            }
            ffi::jpeg_save_markers(&mut st.src, 0xFE, 0xFFFF);
            ffi::jpeg_read_header(&mut st.src, 1);
            let coefs = ffi::jpeg_read_coefficients(&mut st.src);
            if coefs.is_null() {
                bail!("cannot read coefficients");
            }
            st.dst.common.err = &mut *st.err;
            ffi::jpeg_create_compress(&mut *st.dst);
            st.dst_ok = true;
            ffi::jpeg_copy_critical_parameters(&st.src, &mut st.dst);
            st.dst.optimize_coding = 1;
            ffi::jpeg_simple_progression(&mut st.dst);
            let mut size: c_ulong = 0;
            ffi::jpeg_mem_dest(&mut st.dst, &mut st.out, &mut size);
            ffi::jpeg_write_coefficients(&mut st.dst, coefs);
            let mut m = st.src.marker_list;
            while !m.is_null() {
                let mk = &*m;
                let payload = std::slice::from_raw_parts(mk.data, mk.data_length as usize);
                if keep_marker(mk.marker, payload) {
                    ffi::jpeg_write_marker(&mut st.dst, mk.marker as c_int, mk.data, mk.data_length);
                }
                m = mk.next;
            }
            ffi::jpeg_write_marker(&mut st.dst, 0xFE, OFS_COMMENT.as_ptr(), OFS_COMMENT.len() as u32);
            ffi::jpeg_finish_compress(&mut st.dst);
            ffi::jpeg_finish_decompress(&mut st.src);
            let out = std::slice::from_raw_parts(st.out, size as usize).to_vec();
            Ok(out)
        }
    }))
    .map_err(|e| anyhow!(panic_msg(e)))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(q: u8) -> Vec<u8> {
        let (w, h) = (64u32, 48u32);
        let mut px = vec![0u8; (w * h * 3) as usize];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 3) as usize;
                px[i] = (x * 4) as u8;
                px[i + 1] = (y * 5) as u8;
                px[i + 2] = ((x ^ y) * 3) as u8;
            }
        }
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, q)
            .encode(&px, w, h, image::ExtendedColorType::Rgb8)
            .unwrap();
        out
    }

    #[test]
    fn quality_estimate() {
        for q in [50u8, 75, 90] {
            let j = sample(q);
            let est = estimate_quality(&segments(&j)).unwrap() as i32;
            assert!((est - q as i32).abs() <= 3, "q {q} est {est}");
        }
    }

    #[test]
    fn repack_is_lossless() {
        let j = sample(92);
        let r = lossless_repack(&j).unwrap();
        assert_eq!(decode(&j, 0).unwrap().rgb, decode(&r, 0).unwrap().rgb);
        assert!(is_ofs_optimized(&segments(&r)));
    }

    #[test]
    fn scaled_decode() {
        let d = decode(&sample(90), 6).unwrap();
        assert_eq!((d.width, d.height), (8, 6));
    }
}
