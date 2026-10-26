//! Video compression with a VMAF floor.
//!
//! 1. probe; skip what must not or need not be touched (Dolby Vision, pro masters,
//!    already efficient HEVC/AV1, GoPro telemetry, very short clips);
//! 2. cut up to three 4-second samples (stream copy), search the encoder quality that keeps
//!    VMAF ≥ gate on every sample, predict the size and skip early if the win is too small;
//! 3. encode the whole file (all audio/subtitle streams, metadata, chapters, timestamps);
//! 4. verify VMAF of the real output against the source; keep it only if it passes and is
//!    smaller by at least `min_saving`.

use super::metric;
use super::{Outcome, Preset};
use crate::events;
use crate::ffmpeg::{self, Caps, Tools};
use crate::quality::codec_factor;
use crate::video::{self, VideoInfo};
use anyhow::{Result, bail};
use serde_json::json;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

pub struct Encoded {
    pub file: PathBuf,
    pub ext: &'static str,
    pub score: f64,
    pub setting: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Enc {
    HevcNvenc,
    HevcQsv,
    HevcAmf,
    X265,
    Av1Nvenc,
    Av1Qsv,
    Av1Amf,
    SvtAv1,
}

impl Enc {
    pub fn pick(codec: &str, hw: &str, caps: &Caps) -> Option<Enc> {
        let av1 = codec == "av1";
        let order: Vec<Enc> = match (av1, hw) {
            (false, "nvenc") => vec![Enc::HevcNvenc],
            (false, "qsv") => vec![Enc::HevcQsv],
            (false, "amf") => vec![Enc::HevcAmf],
            (false, "cpu") => vec![Enc::X265],
            (false, _) => vec![Enc::HevcNvenc, Enc::HevcQsv, Enc::HevcAmf, Enc::X265],
            (true, "nvenc") => vec![Enc::Av1Nvenc],
            (true, "qsv") => vec![Enc::Av1Qsv],
            (true, "amf") => vec![Enc::Av1Amf],
            (true, "cpu") => vec![Enc::SvtAv1],
            (true, _) => vec![Enc::Av1Nvenc, Enc::Av1Qsv, Enc::Av1Amf, Enc::SvtAv1],
        };
        order.into_iter().find(|e| match e {
            Enc::HevcNvenc => caps.hevc_nvenc,
            Enc::HevcQsv => caps.hevc_qsv,
            Enc::HevcAmf => caps.hevc_amf,
            Enc::X265 => caps.libx265,
            Enc::Av1Nvenc => caps.av1_nvenc,
            Enc::Av1Qsv => caps.av1_qsv,
            Enc::Av1Amf => caps.av1_amf,
            Enc::SvtAv1 => caps.libsvtav1,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Enc::HevcNvenc => "hevc_nvenc",
            Enc::HevcQsv => "hevc_qsv",
            Enc::HevcAmf => "hevc_amf",
            Enc::X265 => "libx265",
            Enc::Av1Nvenc => "av1_nvenc",
            Enc::Av1Qsv => "av1_qsv",
            Enc::Av1Amf => "av1_amf",
            Enc::SvtAv1 => "libsvtav1",
        }
    }

    fn is_av1(self) -> bool {
        matches!(self, Enc::Av1Nvenc | Enc::Av1Qsv | Enc::Av1Amf | Enc::SvtAv1)
    }

    /// Quality parameter range (lower = better) and the preset's starting point.
    fn range(self, p: &Preset) -> (u32, u32, u32) {
        match self {
            Enc::HevcNvenc | Enc::HevcQsv | Enc::HevcAmf | Enc::Av1Nvenc | Enc::Av1Qsv | Enc::Av1Amf => (14, 40, p.nvenc_cq),
            Enc::X265 => (14, 34, p.x265_crf),
            Enc::SvtAv1 => (18, 50, p.svt_crf),
        }
    }

    fn args(self, q: u32, ten_bit: bool, max_bitrate: u64) -> Vec<String> {
        let mut a: Vec<String> = vec!["-c:v".into(), self.name().into()];
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        match self {
            Enc::HevcNvenc | Enc::Av1Nvenc => {
                a.extend(s(&["-preset", "p6", "-tune", "hq", "-rc", "vbr", "-b:v", "0", "-spatial-aq", "1", "-temporal-aq", "1"]));
                a.extend(s(&["-rc-lookahead", "32", "-bf", "3", "-multipass", "qres"]));
                a.extend(["-cq".into(), q.to_string()]);
                if self == Enc::HevcNvenc {
                    a.extend(s(&["-profile:v", if ten_bit { "main10" } else { "main" }]));
                }
                a.extend(s(&["-pix_fmt", if ten_bit { "p010le" } else { "yuv420p" }]));
            }
            Enc::HevcQsv | Enc::Av1Qsv => {
                a.extend(s(&["-preset", "slower", "-look_ahead", "1"]));
                a.extend(["-global_quality".into(), q.to_string()]);
                a.extend(s(&["-pix_fmt", if ten_bit { "p010le" } else { "nv12" }]));
            }
            Enc::HevcAmf | Enc::Av1Amf => {
                a.extend(s(&["-quality", "quality", "-rc", "cqp"]));
                a.extend(["-qp_i".into(), q.to_string(), "-qp_p".into(), (q + 2).to_string()]);
                if self == Enc::HevcAmf {
                    a.extend(["-qp_b".into(), (q + 4).to_string()]);
                }
                a.extend(s(&["-pix_fmt", if ten_bit { "p010le" } else { "nv12" }]));
            }
            Enc::X265 => {
                a.extend(s(&["-preset", "medium", "-x265-params", "log-level=error:aq-mode=3"]));
                a.extend(["-crf".into(), q.to_string()]);
                a.extend(s(&["-pix_fmt", if ten_bit { "yuv420p10le" } else { "yuv420p" }]));
            }
            Enc::SvtAv1 => {
                a.extend(s(&["-preset", "6", "-g", "240"]));
                a.extend(["-crf".into(), q.to_string()]);
                a.extend(s(&["-pix_fmt", if ten_bit { "yuv420p10le" } else { "yuv420p" }]));
            }
        }
        if max_bitrate > 0 && !matches!(self, Enc::HevcAmf | Enc::Av1Amf) {
            // never spend more bits than the source did
            a.extend(["-maxrate".into(), max_bitrate.to_string(), "-bufsize".into(), (max_bitrate * 2).to_string()]);
        }
        a
    }
}

pub struct Ctx<'a> {
    pub tools: &'a Tools,
    pub caps: &'a Caps,
    pub preset: &'a Preset,
    pub codec: &'a str,
    pub hw: &'a str,
    pub min_saving: f64,
    pub force: bool,
    pub work: &'a Path,
    pub vmaf_threads: usize,
}

fn mp4_audio_ok(c: &str) -> bool {
    matches!(c, "aac" | "mp3" | "ac3" | "eac3" | "alac" | "flac" | "opus" | "mp2")
}

/// Output container and whether audio must be re-encoded for it.
fn container(info: &VideoInfo, src_ext: &str, av1: bool) -> (&'static str, bool) {
    let audio_ok = |f: fn(&str) -> bool| info.audio_streams.iter().all(|(_, c)| f(c));
    match src_ext {
        "mov" | "qt" => ("mov", !audio_ok(|c| mp4_audio_ok(c) || c.starts_with("pcm_"))),
        "mp4" => ("mp4", !audio_ok(mp4_audio_ok)),
        "m4v" => ("m4v", !audio_ok(mp4_audio_ok)),
        "mkv" | "mk3d" => ("mkv", false),
        "webm" if av1 => ("webm", !audio_ok(|c| matches!(c, "opus" | "vorbis"))),
        "webm" => ("mkv", false),
        _ => ("mp4", !audio_ok(mp4_audio_ok)),
    }
}

fn skip_reason(info: &VideoInfo, enc: Enc, ctx: &Ctx) -> Option<String> {
    if info.ofs_optimized && !ctx.force {
        return Some("already optimized by OgulcanFileStudio".into());
    }
    if info.dovi {
        return Some("Dolby Vision video (metadata would be lost)".into());
    }
    if info.duration > 0.0 && info.duration < 1.5 {
        return Some("clip shorter than 1.5 s".into());
    }
    if matches!(info.vcodec.as_str(), "prores" | "dnxhd" | "cfhd" | "ffv1" | "rawvideo" | "huffyuv" | "utvideo" | "v210") {
        return Some(format!("{} master / intermediate kept as-is", info.vcodec));
    }
    if info.width < 64 || info.height < 64 {
        return Some("resolution too small".into());
    }
    let px = info.width as f64 * info.height as f64 * info.fps.max(1.0);
    let bpp = if px > 0.0 { info.video_bitrate as f64 / px } else { 0.0 };
    let eff = bpp * codec_factor(&info.vcodec);
    if info.vcodec == "av1" && !ctx.force {
        return Some("already AV1".into());
    }
    if (info.vcodec == "hevc" || info.vcodec == "vp9") && !enc.is_av1() && eff < 0.13 {
        return Some(format!("already efficient {} ({:.1} Mb/s)", info.vcodec.to_uppercase(), info.video_bitrate as f64 / 1e6));
    }
    if eff > 0.0 && eff < 0.035 {
        return Some(format!("already low bitrate ({:.1} Mb/s)", info.video_bitrate as f64 / 1e6));
    }
    None
}

fn run_ok(c: std::process::Command, secs: u64) -> Result<String> {
    let o = ffmpeg::run(c, Duration::from_secs(secs))?;
    if o.timed_out {
        bail!("ffmpeg timed out");
    }
    if o.status != Some(0) {
        bail!("ffmpeg failed: {}", ffmpeg::last_line(&o.stderr));
    }
    Ok(o.stderr)
}

fn size(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

struct Sample {
    file: PathBuf,
    bytes: u64,
}

fn cut_samples(ctx: &Ctx, src: &Path, info: &VideoInfo) -> Result<Vec<Sample>> {
    let starts: Vec<f64> = if info.duration <= 20.0 { vec![0.0] } else { vec![0.22, 0.5, 0.78].iter().map(|f| info.duration * f).collect() };
    let whole = starts.len() == 1;
    let mut out = Vec::new();
    for (k, t) in starts.iter().enumerate() {
        let f = ctx.work.join(format!("ref{k}.mkv"));
        let mut c = ctx.tools.ffmpeg_cmd();
        c.args(["-v", "error", "-y"]);
        if !whole {
            c.args(["-ss", &format!("{t:.3}")]);
        }
        c.arg("-i").arg(src);
        if !whole {
            c.args(["-t", "4"]);
        }
        c.args(["-map", &format!("0:{}", info.stream_index), "-c", "copy", "-an", "-sn", "-dn", "-avoid_negative_ts", "make_zero"]);
        c.arg(&f);
        run_ok(c, 600)?;
        let bytes = size(&f);
        if bytes == 0 {
            bail!("could not cut a sample");
        }
        out.push(Sample { file: f, bytes });
    }
    Ok(out)
}

fn encode_samples(ctx: &Ctx, enc: Enc, q: u32, samples: &[Sample], ten_bit: bool, big: bool, maxrate: u64) -> Result<(f64, u64)> {
    let mut worst = f64::INFINITY;
    let mut bytes = 0u64;
    for (k, s) in samples.iter().enumerate() {
        let out = ctx.work.join(format!("enc{k}_q{q}.mkv"));
        let mut c = ctx.tools.ffmpeg_cmd();
        c.args(["-v", "error", "-y", "-i"]).arg(&s.file);
        c.args(["-map", "0:v:0", "-an", "-fps_mode", "passthrough"]);
        c.args(enc.args(q, ten_bit, maxrate));
        c.arg(&out);
        run_ok(c, 3600)?;
        let v = metric::vmaf(ctx.tools, &out, &s.file, ten_bit, big, 1, ctx.vmaf_threads)?;
        worst = worst.min(v);
        bytes += size(&out);
        let _ = std::fs::remove_file(&out);
    }
    Ok((worst, bytes))
}

pub fn compress(ctx: &Ctx, src: &Path, src_ext: &str, on_pct: &dyn Fn(f64)) -> Result<Outcome<Encoded>> {
    let info = video::probe(ctx.tools, src)?;
    let Some(enc) = Enc::pick(ctx.codec, ctx.hw, ctx.caps) else {
        return Ok(Outcome::Skip(format!("no working {} encoder found (see doctor)", ctx.codec.to_uppercase())));
    };
    if !ctx.caps.libvmaf {
        return Ok(Outcome::Skip("ffmpeg has no libvmaf — cannot verify quality, refusing to encode".into()));
    }
    if let Some(r) = skip_reason(&info, enc, ctx) {
        return Ok(Outcome::Skip(r));
    }
    let probe = ctx.tools.probe(src)?;
    let telemetry = probe["streams"].as_array().map(|ss| {
        ss.iter().any(|s| {
            s["codec_type"] == "data"
                && (s["codec_tag_string"] == "gpmd" || s["tags"]["handler_name"].as_str().unwrap_or("").contains("GoPro MET"))
        })
    });
    if telemetry == Some(true) {
        return Ok(Outcome::Skip("contains GoPro telemetry that cannot be carried over".into()));
    }
    let ten_bit = info.bit_depth >= 10 || info.hdr;
    let big = info.width.max(info.height) > 2560;
    let src_size = size(src);
    let maxrate = info.video_bitrate.max(500_000);
    let (lo, hi, start) = enc.range(ctx.preset);
    let gate = ctx.preset.vmaf;

    // ---- sample search ----
    let samples = cut_samples(ctx, src, &info)?;
    let ref_bytes: u64 = samples.iter().map(|s| s.bytes).sum();
    let mut results: Vec<(u32, f64, u64)> = Vec::new();
    let mut q = start.clamp(lo, hi);
    let mut best: Option<(u32, f64, u64)> = None;
    for _ in 0..6 {
        let (v, b) = encode_samples(ctx, enc, q, &samples, ten_bit, big, maxrate)?;
        results.push((q, v, b));
        on_pct(results.len() as f64 * 4.0);
        if v >= gate {
            if best.map(|bq| q > bq.0).unwrap_or(true) {
                best = Some((q, v, b));
            }
            let next = q + if v > gate + 2.0 { 3 } else { 2 };
            if next > hi || results.iter().any(|r| r.0 <= next && r.1 < gate) {
                break;
            }
            q = next;
        } else {
            if best.is_some() {
                break;
            }
            let next = q.saturating_sub(if v < gate - 3.0 { 4 } else { 2 });
            if next < lo {
                break;
            }
            q = next;
        }
    }
    let Some((q, sv, sb)) = best else {
        let top = results.iter().map(|r| r.1).fold(0.0, f64::max);
        return Ok(Outcome::Skip(format!("VMAF {gate:.0} not reachable (best {top:.1})")));
    };
    let ratio = sb as f64 / ref_bytes.max(1) as f64;
    let predicted = (1.0 - ratio) * 100.0;
    if predicted < ctx.min_saving {
        return Ok(Outcome::Skip(format!("predicted saving {predicted:.0}% < {:.0}% (VMAF {sv:.1} at {} q{q})", ctx.min_saving, enc.name())));
    }

    // ---- full encode (+ one retry one step better if verification misses) ----
    let (ext, reencode_audio) = container(&info, src_ext, enc.is_av1());
    let mut q = q;
    for attempt in 0..2 {
        let out = ctx.work.join(format!("out.{ext}"));
        let _ = std::fs::remove_file(&out);
        full_encode(ctx, src, &out, &info, enc, q, ten_bit, maxrate, ext, reencode_audio, on_pct)?;
        let frames = info.nb_frames.unwrap_or((info.duration * info.fps.max(1.0)) as u64).max(1);
        let sub = (frames / 600).max(1);
        let v = metric::vmaf(ctx.tools, &out, src, ten_bit, big, sub, ctx.vmaf_threads)?;
        let new = size(&out);
        let saved = (1.0 - new as f64 / src_size.max(1) as f64) * 100.0;
        if v >= gate - 0.5 {
            if saved < ctx.min_saving {
                let _ = std::fs::remove_file(&out);
                return Ok(Outcome::Skip(format!("saving {saved:.0}% < {:.0}% (VMAF {v:.1})", ctx.min_saving)));
            }
            let check = video::probe(ctx.tools, &out)?;
            if (check.duration - info.duration).abs() > 1.0 || check.audio_streams.len() != info.audio_streams.len() {
                let _ = std::fs::remove_file(&out);
                bail!("output check failed (duration or audio streams differ)");
            }
            return Ok(Outcome::Done(Encoded {
                file: out,
                ext,
                score: v,
                setting: format!("{} q{q}{}{}", enc.name(), if ten_bit { " 10-bit" } else { "" }, if reencode_audio { " +aac" } else { "" }),
            }));
        }
        let _ = std::fs::remove_file(&out);
        if attempt == 0 && q > lo + 1 {
            q -= 2;
            continue;
        }
        return Ok(Outcome::Skip(format!("final VMAF {v:.1} below {gate:.0} — original kept")));
    }
    unreachable!()
}

#[allow(clippy::too_many_arguments)]
fn full_encode(
    ctx: &Ctx,
    src: &Path,
    out: &Path,
    info: &VideoInfo,
    enc: Enc,
    q: u32,
    ten_bit: bool,
    maxrate: u64,
    ext: &str,
    reencode_audio: bool,
    on_pct: &dyn Fn(f64),
) -> Result<()> {
    let mut c = ctx.tools.ffmpeg_cmd();
    c.args(["-v", "error", "-y", "-i"]).arg(src);
    c.args(["-map", &format!("0:{}", info.stream_index), "-map", "0:a?", "-map_metadata", "0", "-map_chapters", "0"]);
    if ext == "mkv" {
        c.args(["-map", "0:s?", "-map", "0:t?", "-c:s", "copy", "-c:t", "copy"]);
    } else if info.subtitle_streams.iter().all(|(_, c)| c == "mov_text") && !info.subtitle_streams.is_empty() {
        c.args(["-map", "0:s?", "-c:s", "copy"]);
    }
    c.args(["-fps_mode", "passthrough"]);
    c.args(enc.args(q, ten_bit, maxrate));
    for (flag, v) in [
        ("-color_primaries", &info.color_primaries),
        ("-color_trc", &info.color_trc),
        ("-colorspace", &info.colorspace),
        ("-color_range", &info.color_range),
    ] {
        if let Some(v) = v {
            c.args([flag, v]);
        }
    }
    if reencode_audio {
        c.args(["-c:a", "aac", "-b:a", "192k"]);
    } else {
        c.args(["-c:a", "copy"]);
    }
    if matches!(ext, "mp4" | "m4v" | "mov") {
        c.args(["-movflags", "+faststart+use_metadata_tags"]);
        if !enc.is_av1() {
            c.args(["-tag:v", "hvc1"]);
        }
    }
    c.args(["-metadata", "ofs_optimized=1", "-metadata", "comment=OgulcanFileStudio optimized"]);
    c.args(["-progress", "pipe:1", "-nostats"]);
    c.arg(out);
    c.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn()?;
    let stderr = child.stderr.take().unwrap();
    let err_t = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut BufReader::new(stderr), &mut s);
        s
    });
    let started = Instant::now();
    let total_us = (info.duration * 1e6).max(1.0);
    if let Some(so) = child.stdout.take() {
        for line in BufReader::new(so).lines().map_while(Result::ok) {
            if let Some(v) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = v.trim().parse::<f64>() {
                    on_pct(25.0 + 65.0 * (us / total_us).clamp(0.0, 1.0));
                }
            }
            if started.elapsed() > Duration::from_secs(12 * 3600) {
                let _ = child.kill();
                bail!("encode timed out");
            }
        }
    }
    let st = child.wait()?;
    let err = err_t.join().unwrap_or_default();
    if !st.success() {
        bail!("encode failed: {}", ffmpeg::last_line(&err));
    }
    on_pct(92.0);
    Ok(())
}

/// Per-item progress line for the UI (percent of the current video).
pub fn item_progress(path: &Path, pct: f64) {
    events::emit(json!({"type":"progress","stage":"video-item","current":path.to_string_lossy(),"pct":(pct * 10.0).round() / 10.0}));
}
