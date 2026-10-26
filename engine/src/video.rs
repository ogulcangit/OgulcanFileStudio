//! Video metadata (ffprobe) and a 5-frame perceptual signature.

use crate::ffmpeg::{self, Tools};
use crate::imaging;
use crate::util::parse_datetime_ms;
use anyhow::{Result, bail};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone, Default)]
pub struct VideoInfo {
    pub stream_index: usize,
    /// Display orientation (rotation applied).
    pub width: u32,
    pub height: u32,
    pub coded_width: u32,
    pub coded_height: u32,
    pub rotation: i32,
    pub duration: f64,
    pub fps: f64,
    pub bitrate: u64,
    pub video_bitrate: u64,
    pub vcodec: String,
    pub profile: String,
    pub pix_fmt: String,
    pub bit_depth: u32,
    pub hdr: bool,
    pub dovi: bool,
    pub color_primaries: Option<String>,
    pub color_trc: Option<String>,
    pub colorspace: Option<String>,
    pub color_range: Option<String>,
    pub acodec: Option<String>,
    pub audio_streams: Vec<(usize, String)>,
    pub subtitle_streams: Vec<(usize, String)>,
    pub nb_frames: Option<u64>,
    pub format_name: String,
    pub taken_at: Option<i64>,
    pub camera: Option<String>,
    pub has_gps: bool,
    pub ofs_optimized: bool,
    pub interlaced: bool,
}

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(|x| x.as_str()).map(|x| x.to_string())
}

fn num(v: &Value, k: &str) -> Option<f64> {
    match v.get(k)? {
        Value::Number(n) => n.as_f64(),
        Value::String(t) => t.parse().ok(),
        _ => None,
    }
}

fn rate(r: &str) -> Option<f64> {
    let (a, b) = r.split_once('/')?;
    let (a, b): (f64, f64) = (a.parse().ok()?, b.parse().ok()?);
    (b > 0.0 && a > 0.0).then(|| a / b)
}

fn tag<'a>(tags: Option<&'a Value>, keys: &[&str]) -> Option<&'a str> {
    let t = tags?.as_object()?;
    for (k, v) in t {
        if keys.iter().any(|want| k.eq_ignore_ascii_case(want)) {
            return v.as_str();
        }
    }
    None
}

pub fn parse_probe(v: &Value) -> Result<VideoInfo> {
    let streams = v.get("streams").and_then(|s| s.as_array()).cloned().unwrap_or_default();
    let format = v.get("format").cloned().unwrap_or(Value::Null);
    let mut info = VideoInfo::default();
    let vs = streams.iter().find(|st| {
        s(st, "codec_type").as_deref() == Some("video")
            && st.get("disposition").and_then(|d| d.get("attached_pic")).and_then(|x| x.as_i64()) != Some(1)
    });
    let Some(vs) = vs else { bail!("no video stream") };
    info.stream_index = num(vs, "index").unwrap_or(0.0) as usize;
    info.coded_width = num(vs, "width").unwrap_or(0.0) as u32;
    info.coded_height = num(vs, "height").unwrap_or(0.0) as u32;
    info.vcodec = s(vs, "codec_name").unwrap_or_default();
    info.profile = s(vs, "profile").unwrap_or_default();
    info.pix_fmt = s(vs, "pix_fmt").unwrap_or_default();
    info.bit_depth = num(vs, "bits_per_raw_sample").map(|b| b as u32).unwrap_or_else(|| {
        if info.pix_fmt.contains("12") {
            12
        } else if info.pix_fmt.contains("10") || info.pix_fmt.contains("p010") {
            10
        } else {
            8
        }
    });
    info.color_primaries = s(vs, "color_primaries").filter(|x| x != "unknown");
    info.color_trc = s(vs, "color_transfer").filter(|x| x != "unknown");
    info.colorspace = s(vs, "color_space").filter(|x| x != "unknown");
    info.color_range = s(vs, "color_range").filter(|x| x != "unknown");
    info.hdr = matches!(info.color_trc.as_deref(), Some("smpte2084") | Some("arib-std-b67"));
    info.interlaced = matches!(s(vs, "field_order").as_deref(), Some("tt") | Some("bb") | Some("tb") | Some("bt"));
    info.fps = s(vs, "avg_frame_rate").and_then(|r| rate(&r)).or_else(|| s(vs, "r_frame_rate").and_then(|r| rate(&r))).unwrap_or(0.0);
    if info.fps > 1000.0 {
        info.fps = s(vs, "r_frame_rate").and_then(|r| rate(&r)).unwrap_or(0.0);
    }
    info.nb_frames = num(vs, "nb_frames").map(|n| n as u64).filter(|&n| n > 0);
    let mut rotation = 0i32;
    if let Some(sd) = vs.get("side_data_list").and_then(|x| x.as_array()) {
        for d in sd {
            if let Some(r) = num(d, "rotation") {
                rotation = r as i32;
            }
            let t = s(d, "side_data_type").unwrap_or_default();
            if t.contains("DOVI") || t.contains("Dolby Vision") {
                info.dovi = true;
            }
        }
    }
    if rotation == 0 {
        if let Some(r) = tag(vs.get("tags"), &["rotate"]).and_then(|r| r.parse::<i32>().ok()) {
            rotation = -r;
        }
    }
    info.rotation = rotation.rem_euclid(360);
    let swap = info.rotation == 90 || info.rotation == 270;
    (info.width, info.height) =
        if swap { (info.coded_height, info.coded_width) } else { (info.coded_width, info.coded_height) };
    info.duration = num(&format, "duration").or_else(|| num(vs, "duration")).unwrap_or(0.0);
    info.bitrate = num(&format, "bit_rate").unwrap_or(0.0) as u64;
    info.video_bitrate = num(vs, "bit_rate").unwrap_or(0.0) as u64;
    if info.bitrate == 0 && info.duration > 0.0 {
        if let Some(sz) = num(&format, "size") {
            info.bitrate = (sz * 8.0 / info.duration) as u64;
        }
    }
    if info.video_bitrate == 0 {
        info.video_bitrate = info.bitrate;
    }
    for st in &streams {
        let idx = num(st, "index").unwrap_or(0.0) as usize;
        let codec = s(st, "codec_name").unwrap_or_default();
        match s(st, "codec_type").as_deref() {
            Some("audio") => info.audio_streams.push((idx, codec)),
            Some("subtitle") => info.subtitle_streams.push((idx, codec)),
            _ => {}
        }
    }
    info.acodec = info.audio_streams.first().map(|a| a.1.clone());
    info.format_name = s(&format, "format_name").unwrap_or_default();
    let ftags = format.get("tags");
    info.taken_at = tag(ftags, &["com.apple.quicktime.creationdate", "creation_time", "date"])
        .or_else(|| tag(vs.get("tags"), &["creation_time"]))
        .and_then(parse_datetime_ms)
        .filter(|&t| t > 86_400_000 * 366); // ignore 1970/1904 placeholders
    let make = tag(ftags, &["com.apple.quicktime.make", "make", "com.android.manufacturer"]).unwrap_or("");
    let model = tag(ftags, &["com.apple.quicktime.model", "model", "com.android.model"]).unwrap_or("");
    let cam = format!("{make} {model}").trim().to_string();
    if !cam.is_empty() {
        info.camera = Some(cam);
    }
    info.has_gps = tag(ftags, &["com.apple.quicktime.location.iso6709", "location", "location-eng"]).is_some();
    info.ofs_optimized = tag(ftags, &["ofs_optimized"]).is_some()
        || tag(ftags, &["comment"]).map(|c| c.contains("OgulcanFileStudio")).unwrap_or(false);
    Ok(info)
}

pub fn probe(tools: &Tools, path: &Path) -> Result<VideoInfo> {
    parse_probe(&tools.probe(path)?)
}

pub const FRAMES: usize = 5;
const SIDE: usize = 64;

pub fn sample_times(duration: f64) -> Vec<f64> {
    if duration <= 0.0 {
        return vec![0.0, 0.5, 1.0, 1.5, 2.0];
    }
    [0.1, 0.3, 0.5, 0.7, 0.9].iter().map(|f| (duration * f).min((duration - 0.05).max(0.0))).collect()
}

/// Five gray 64x64 frames at 10/30/50/70/90 % in one ffmpeg process; pHash each.
pub fn signature(tools: &Tools, path: &Path, info: &VideoInfo) -> Result<Vec<Option<u64>>> {
    let times = sample_times(info.duration);
    let mut c = tools.ffmpeg_cmd();
    c.args(["-v", "error", "-threads", "2"]);
    for t in &times {
        c.args(["-ss", &format!("{t:.3}"), "-i"]).arg(path);
    }
    let mut graph = String::new();
    for i in 0..times.len() {
        graph.push_str(&format!(
            "[{i}:{si}]trim=end_frame=1,setpts=PTS-STARTPTS,scale={SIDE}:{SIDE}:flags=area,format=gray,setsar=1[v{i}];",
            si = info.stream_index
        ));
    }
    for i in 0..times.len() {
        graph.push_str(&format!("[v{i}]"));
    }
    graph.push_str(&format!("concat=n={}:v=1:a=0[out]", times.len()));
    c.args(["-filter_complex", &graph, "-map", "[out]", "-an", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
    let o = ffmpeg::run(c, Duration::from_secs(120))?;
    let frame = SIDE * SIDE;
    if o.stdout.len() == frame * times.len() {
        return Ok(o.stdout.chunks_exact(frame).map(|g| imaging::frame_hash(g, SIDE, SIDE)).collect());
    }
    // Fallback: one process per timestamp (handles streams where a seek lands past the end).
    let mut out = Vec::with_capacity(times.len());
    for t in &times {
        let mut c = tools.ffmpeg_cmd();
        c.args(["-v", "error", "-threads", "2", "-ss", &format!("{t:.3}"), "-i"]).arg(path);
        c.args(["-map", &format!("0:{}", info.stream_index), "-frames:v", "1"]);
        c.args(["-vf", &format!("scale={SIDE}:{SIDE}:flags=area,format=gray"), "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
        let o = ffmpeg::run(c, Duration::from_secs(60))?;
        out.push(if o.stdout.len() >= frame { imaging::frame_hash(&o.stdout[..frame], SIDE, SIDE) } else { None });
    }
    if out.iter().all(|h| h.is_none()) {
        bail!("could not decode frames: {}", ffmpeg::last_line(&o.stderr));
    }
    Ok(out)
}

pub fn vhash_hex(frames: &[Option<u64>]) -> String {
    frames.iter().map(|h| format!("{:016x}", h.unwrap_or(0))).collect()
}

pub fn parse_vhash(s: &str) -> Vec<Option<u64>> {
    (0..s.len() / 16)
        .map(|i| u64::from_str_radix(&s[i * 16..i * 16 + 16], 16).ok().filter(|&v| v != 0))
        .collect()
}

/// Mean Hamming distance over frames that are informative in both videos.
pub fn distance(a: &[Option<u64>], b: &[Option<u64>]) -> Option<(f64, u32, usize)> {
    let mut sum = 0u32;
    let mut max = 0u32;
    let mut n = 0usize;
    for (x, y) in a.iter().zip(b.iter()) {
        if let (Some(x), Some(y)) = (x, y) {
            let d = (x ^ y).count_ones();
            sum += d;
            max = max.max(d);
            n += 1;
        }
    }
    (n >= 3).then(|| (sum as f64 / n as f64, max, n))
}

/// JPEG thumbnail of the frame at 40 % (past intros and fades).
pub fn thumbnail(tools: &Tools, path: &Path, info: &VideoInfo) -> Result<Vec<u8>> {
    let t = if info.duration > 0.0 { info.duration * 0.4 } else { 0.0 };
    let mut c = tools.ffmpeg_cmd();
    c.args(["-v", "error", "-threads", "2", "-ss", &format!("{t:.3}"), "-i"]).arg(path);
    c.args(["-map", &format!("0:{}", info.stream_index), "-frames:v", "1"]);
    c.args(["-vf", "scale=320:320:force_original_aspect_ratio=decrease", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-"]);
    let o = ffmpeg::run(c, Duration::from_secs(60))?;
    if o.stdout.len() < 100 {
        bail!("no frame: {}", ffmpeg::last_line(&o.stderr));
    }
    Ok(o.stdout)
}
