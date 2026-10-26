//! Media type detection by extension (fast path) and magic bytes (`--sniff`).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Image,
    Video,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Image => "image",
            Kind::Video => "video",
        }
    }
    pub fn parse(s: &str) -> Kind {
        if s == "video" { Kind::Video } else { Kind::Image }
    }
}

/// How the engine gets pixels out of a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decoder {
    /// mozjpeg/libjpeg-turbo with DCT-domain downscaling.
    Jpeg,
    /// Pure-Rust `image` crate.
    Native,
    /// Embedded JPEG preview inside a camera RAW, ffmpeg as fallback.
    Raw,
    /// ffmpeg (HEIC, AVIF, JXL, JPEG 2000, PSD, all video).
    Ffmpeg,
    /// No pixel decoder (vector, proprietary): exact duplicates only.
    None,
}

#[derive(Clone, Copy, Debug)]
pub struct MediaType {
    pub kind: Kind,
    pub format: &'static str,
    pub is_raw: bool,
    pub decoder: Decoder,
}

const fn img(format: &'static str, decoder: Decoder) -> Option<MediaType> {
    Some(MediaType { kind: Kind::Image, format, is_raw: false, decoder })
}
const fn raw() -> Option<MediaType> {
    Some(MediaType { kind: Kind::Image, format: "raw", is_raw: true, decoder: Decoder::Raw })
}
const fn vid(format: &'static str) -> Option<MediaType> {
    Some(MediaType { kind: Kind::Video, format, is_raw: false, decoder: Decoder::Ffmpeg })
}
const fn vid_opaque(format: &'static str) -> Option<MediaType> {
    Some(MediaType { kind: Kind::Video, format, is_raw: false, decoder: Decoder::None })
}

/// `ext` must be lowercase without the dot.
pub fn from_ext(ext: &str) -> Option<MediaType> {
    use Decoder::*;
    match ext {
        "jpg" | "jpeg" | "jpe" | "jfif" | "jif" | "pjpeg" | "pjp" => img("jpeg", Jpeg),
        "png" | "apng" => img("png", Native),
        "gif" => img("gif", Native),
        "webp" => img("webp", Native),
        "bmp" | "dib" => img("bmp", Native),
        "tif" | "tiff" => img("tiff", Native),
        "ico" | "cur" => img("ico", Native),
        "tga" | "icb" | "vda" | "vst" => img("tga", Native),
        "pbm" | "pgm" | "ppm" | "pnm" | "pam" => img("pnm", Native),
        "hdr" => img("hdr", Native),
        "exr" => img("exr", Native),
        "qoi" => img("qoi", Native),
        "dds" => img("dds", Native),
        "heic" | "heif" | "hif" | "heics" | "heifs" | "avci" => img("heic", Ffmpeg),
        "avif" | "avifs" => img("avif", Ffmpeg),
        "jxl" => img("jxl", Ffmpeg),
        "jp2" | "j2k" | "jpf" | "jpx" | "jpm" | "j2c" | "jpc" | "jph" => img("jp2", Ffmpeg),
        "psd" | "psb" => img("psd", Ffmpeg),
        "pcx" => img("pcx", Ffmpeg),
        "sgi" | "rgb" | "rgba" | "bw" => img("sgi", Ffmpeg),
        "xbm" => img("xbm", Ffmpeg),
        "xpm" => img("xpm", Ffmpeg),
        "jxr" | "wdp" | "hdp" => img("jxr", None),
        "svg" | "svgz" => img("svg", None),
        "dng" | "cr2" | "cr3" | "crw" | "nef" | "nrw" | "arw" | "srf" | "sr2" | "raf" | "orf" | "rw2"
        | "rwl" | "pef" | "ptx" | "srw" | "x3f" | "3fr" | "fff" | "iiq" | "mos" | "mrw" | "dcr"
        | "kdc" | "k25" | "erf" | "mef" | "raw" | "rwz" | "cap" | "eip" | "gpr" | "bay" | "mdc" => raw(),

        "mp4" | "m4v" | "m4p" | "f4v" | "lrv" | "insv" | "gifv" => vid("mp4"),
        "mov" | "qt" => vid("mov"),
        "mkv" | "mk3d" => vid("mkv"),
        "webm" => vid("webm"),
        "avi" | "divx" | "xvid" | "amv" => vid("avi"),
        "wmv" | "asf" | "wtv" | "dvr-ms" => vid("wmv"),
        "flv" | "f4p" => vid("flv"),
        "mpg" | "mpeg" | "mpe" | "mpv" | "m1v" | "m2v" | "m2p" | "vob" | "vro" | "evo" | "mod" => vid("mpeg"),
        "ts" | "mts" | "m2ts" | "m2t" | "trp" | "tod" | "tp" => vid("ts"),
        "3gp" | "3gpp" | "3g2" | "3gp2" => vid("3gp"),
        "ogv" | "ogm" | "ogx" => vid("ogv"),
        "rm" | "rmvb" => vid("rm"),
        "dv" | "dif" => vid("dv"),
        "mxf" => vid("mxf"),
        "nsv" => vid("nsv"),
        "y4m" => vid("y4m"),
        "mjpeg" | "mjpg" => vid("mjpeg"),
        "hevc" | "h265" | "265" | "h264" | "264" | "avc" => vid("bitstream"),
        "braw" => vid_opaque("braw"),
        "r3d" => vid_opaque("r3d"),
        _ => Option::None,
    }
}

/// Media type from magic bytes. Used for files with no or unknown extensions.
pub fn sniff(head: &[u8]) -> Option<(MediaType, &'static str)> {
    let h = head;
    let at = |o: usize, s: &[u8]| h.len() >= o + s.len() && &h[o..o + s.len()] == s;
    let t = |ext: &'static str| from_ext(ext).map(|m| (m, ext));
    if at(0, &[0xFF, 0xD8, 0xFF]) {
        return t("jpg");
    }
    if at(0, b"\x89PNG\r\n\x1a\n") {
        return t("png");
    }
    if at(0, b"GIF87a") || at(0, b"GIF89a") {
        return t("gif");
    }
    if at(0, b"RIFF") && at(8, b"WEBP") {
        return t("webp");
    }
    if at(0, b"RIFF") && at(8, b"AVI ") {
        return t("avi");
    }
    if at(0, b"8BPS") {
        return t("psd");
    }
    if at(0, &[0xFF, 0x0A]) || at(0, b"\0\0\0\x0cJXL \r\n\x87\n") {
        return t("jxl");
    }
    if at(0, b"\0\0\0\x0cjP  ") {
        return t("jp2");
    }
    if at(4, b"ftyp") {
        let brand = h.get(8..12).unwrap_or(&[]);
        return match brand {
            b"heic" | b"heix" | b"heim" | b"heis" | b"hevc" | b"hevx" | b"mif1" | b"msf1" => t("heic"),
            b"avif" | b"avis" => t("avif"),
            b"crx " => t("cr3"),
            b"qt  " => t("mov"),
            b"3gp4" | b"3gp5" | b"3gp6" | b"3g2a" => t("3gp"),
            _ => t("mp4"),
        };
    }
    if at(0, &[0x1A, 0x45, 0xDF, 0xA3]) {
        return t("mkv");
    }
    if at(0, &[0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11]) {
        return t("wmv");
    }
    if at(0, b"FLV\x01") {
        return t("flv");
    }
    if at(0, &[0, 0, 1, 0xBA]) || at(0, &[0, 0, 1, 0xB3]) {
        return t("mpg");
    }
    if h.len() > 376 && h[0] == 0x47 && h[188] == 0x47 && h[376] == 0x47 {
        return t("ts");
    }
    if at(0, b"II*\0") || at(0, b"MM\0*") {
        return t("tif");
    }
    if at(0, b"FUJIFILMCCD-RAW") {
        return t("raf");
    }
    if at(0, b"IIRO") || at(0, b"IIRS") || at(0, b"IIU\0") {
        return t("orf");
    }
    Option::None
}

/// Formats a browser can render natively (used for previews).
pub fn browser_viewable(format: &str) -> bool {
    matches!(format, "jpeg" | "png" | "gif" | "webp" | "avif" | "bmp" | "ico" | "svg")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ext_table() {
        assert_eq!(from_ext("jpg").unwrap().format, "jpeg");
        assert!(from_ext("cr3").unwrap().is_raw);
        assert_eq!(from_ext("mts").unwrap().kind, Kind::Video);
        assert!(from_ext("txt").is_none());
    }

    #[test]
    fn magic() {
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0]).unwrap().1, "jpg");
        let mut heic = b"\0\0\0\x18ftypheic".to_vec();
        heic.resize(32, 0);
        assert_eq!(sniff(&heic).unwrap().1, "heic");
    }
}
