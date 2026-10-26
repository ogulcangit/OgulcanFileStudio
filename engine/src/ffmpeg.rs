//! ffmpeg/ffprobe process helpers (no console windows, hard timeouts).

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub struct Tools {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

pub fn command(bin: &Path) -> Command {
    let mut c = Command::new(bin);
    c.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        c.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }
    c
}

pub struct Output {
    pub status: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub timed_out: bool,
}

/// Runs a command, collecting stdout/stderr, killing it after `timeout`.
pub fn run(mut cmd: Command, timeout: Duration) -> Result<Output> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| anyhow!("cannot start {:?}: {e}", cmd.get_program()))?;
    let mut so = child.stdout.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    let t_out = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        b
    });
    let t_err = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = se.read_to_end(&mut b);
        // keep only the tail of very chatty logs
        if b.len() > 256 * 1024 {
            b.drain(..b.len() - 256 * 1024);
        }
        String::from_utf8_lossy(&b).into_owned()
    });
    let start = Instant::now();
    let mut timed_out = false;
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break st.code();
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            timed_out = true;
            break None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    Ok(Output { status, stdout: t_out.join().unwrap_or_default(), stderr: t_err.join().unwrap_or_default(), timed_out })
}

impl Tools {
    pub fn new(ffmpeg: Option<String>, ffprobe: Option<String>) -> Tools {
        let ffmpeg = PathBuf::from(ffmpeg.unwrap_or_else(|| "ffmpeg".into()));
        let ffprobe = ffprobe.map(PathBuf::from).unwrap_or_else(|| sibling(&ffmpeg, "ffprobe"));
        Tools { ffmpeg, ffprobe }
    }

    pub fn ffmpeg_cmd(&self) -> Command {
        let mut c = command(&self.ffmpeg);
        c.args(["-hide_banner", "-nostdin"]);
        c
    }

    /// One still frame as BMP plus ffmpeg's stderr (stream description).
    pub fn decode_still(&self, path: &Path, map: Option<&str>, vf: &str) -> Result<(Vec<u8>, String)> {
        let mut c = self.ffmpeg_cmd();
        c.args(["-threads", "2", "-i"]).arg(path);
        if let Some(m) = map {
            c.args(["-map", m]);
        }
        c.args(["-frames:v", "1", "-vf", vf, "-f", "image2pipe", "-c:v", "bmp", "-"]);
        let o = run(c, Duration::from_secs(90))?;
        if o.timed_out {
            bail!("ffmpeg timed out");
        }
        if o.stdout.len() < 54 {
            bail!("ffmpeg could not decode: {}", last_line(&o.stderr));
        }
        Ok((o.stdout, o.stderr))
    }

    pub fn probe(&self, path: &Path) -> Result<Value> {
        let mut c = command(&self.ffprobe);
        c.args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-i"]).arg(path);
        let o = run(c, Duration::from_secs(60))?;
        if o.timed_out {
            bail!("ffprobe timed out");
        }
        let v: Value = serde_json::from_slice(&o.stdout).map_err(|_| anyhow!("ffprobe: {}", last_line(&o.stderr)))?;
        if v.get("streams").and_then(|s| s.as_array()).map(|a| a.is_empty()).unwrap_or(true) {
            bail!("no streams ({})", last_line(&o.stderr));
        }
        Ok(v)
    }

    pub fn available(&self) -> bool {
        let mut c = command(&self.ffmpeg);
        c.arg("-version");
        matches!(run(c, Duration::from_secs(15)), Ok(o) if o.status == Some(0))
    }
}

fn sibling(ffmpeg: &Path, name: &str) -> PathBuf {
    match ffmpeg.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => {
            let ext = ffmpeg.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
            dir.join(format!("{name}{ext}"))
        }
        _ => PathBuf::from(name),
    }
}

pub fn last_line(s: &str) -> String {
    s.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim().chars().take(300).collect()
}

/// Which encoders really work on this machine (hardware encoders are test-encoded).
#[derive(Clone, Debug, Default)]
pub struct Caps {
    pub ffmpeg: bool,
    pub ffprobe: bool,
    pub version: String,
    pub libvmaf: bool,
    pub libx265: bool,
    pub libsvtav1: bool,
    pub libaom: bool,
    pub hevc_nvenc: bool,
    pub av1_nvenc: bool,
    pub hevc_qsv: bool,
    pub av1_qsv: bool,
    pub hevc_amf: bool,
    pub av1_amf: bool,
}

impl Caps {
    pub fn detect(t: &Tools) -> Caps {
        let mut caps = Caps::default();
        let mut c = command(&t.ffmpeg);
        c.arg("-version");
        if let Ok(o) = run(c, Duration::from_secs(15)) {
            caps.ffmpeg = o.status == Some(0);
            caps.version = String::from_utf8_lossy(&o.stdout).lines().next().unwrap_or("").to_string();
        }
        let mut c = command(&t.ffprobe);
        c.arg("-version");
        caps.ffprobe = matches!(run(c, Duration::from_secs(15)), Ok(o) if o.status == Some(0));
        if !caps.ffmpeg {
            return caps;
        }
        let list = |what: &str| -> String {
            let mut c = t.ffmpeg_cmd();
            c.arg(what);
            run(c, Duration::from_secs(15)).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default()
        };
        let enc = list("-encoders");
        let has = |n: &str| enc.lines().any(|l| l.split_whitespace().nth(1) == Some(n));
        caps.libx265 = has("libx265");
        caps.libsvtav1 = has("libsvtav1");
        caps.libaom = has("libaom-av1");
        caps.libvmaf = list("-filters").lines().any(|l| l.split_whitespace().nth(1) == Some("libvmaf"));
        let hw: Vec<&str> = ["hevc_nvenc", "av1_nvenc", "hevc_qsv", "av1_qsv", "hevc_amf", "av1_amf"]
            .into_iter()
            .filter(|n| has(n))
            .collect();
        let ok: Vec<(String, bool)> = std::thread::scope(|s| {
            let hs: Vec<_> = hw
                .iter()
                .map(|&n| {
                    s.spawn(move || {
                        let mut c = t.ffmpeg_cmd();
                        c.args(["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=10:d=0.5", "-c:v", n, "-f", "null", "-"]);
                        (n.to_string(), matches!(run(c, Duration::from_secs(20)), Ok(o) if o.status == Some(0)))
                    })
                })
                .collect();
            hs.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        for (n, good) in ok {
            match n.as_str() {
                "hevc_nvenc" => caps.hevc_nvenc = good,
                "av1_nvenc" => caps.av1_nvenc = good,
                "hevc_qsv" => caps.hevc_qsv = good,
                "av1_qsv" => caps.av1_qsv = good,
                "hevc_amf" => caps.hevc_amf = good,
                "av1_amf" => caps.av1_amf = good,
                _ => {}
            }
        }
        caps
    }

    pub fn to_json(&self, t: &Tools) -> Value {
        json!({
            "ffmpeg": {"found": self.ffmpeg, "path": t.ffmpeg.to_string_lossy(), "version": self.version},
            "ffprobe": {"found": self.ffprobe, "path": t.ffprobe.to_string_lossy()},
            "filters": {"libvmaf": self.libvmaf},
            "encoders": {
                "libx265": self.libx265, "libsvtav1": self.libsvtav1, "libaom": self.libaom,
                "hevc_nvenc": self.hevc_nvenc, "av1_nvenc": self.av1_nvenc,
                "hevc_qsv": self.hevc_qsv, "av1_qsv": self.av1_qsv,
                "hevc_amf": self.hevc_amf, "av1_amf": self.av1_amf,
            }
        })
    }
}
