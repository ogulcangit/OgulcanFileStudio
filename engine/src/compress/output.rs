//! Writing results safely: temp file next to the target, original timestamps,
//! optional backup of the original into quarantine, atomic rename into place.

use crate::apply::{move_file, quarantine_path};
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub enum Target {
    /// Replace the original (optionally keeping it in quarantine under `batch`).
    Replace { backup: bool, batch: String },
    /// Write into `out`, mirroring the path below `root`.
    Mirror { out: PathBuf },
}

pub enum Payload {
    Bytes(Vec<u8>),
    /// An already-encoded temp file (moved, not copied, when possible).
    File(PathBuf),
}

pub struct Committed {
    pub out_path: PathBuf,
    pub backup: Option<PathBuf>,
    pub new_mtime: i64,
}

pub struct Times {
    pub modified: Option<SystemTime>,
    pub created: Option<SystemTime>,
}

impl Times {
    pub fn of(p: &Path) -> Times {
        let m = std::fs::metadata(p).ok();
        Times { modified: m.as_ref().and_then(|m| m.modified().ok()), created: m.as_ref().and_then(|m| m.created().ok()) }
    }

    pub fn apply(&self, p: &Path) {
        if let Some(t) = self.modified {
            let ft = filetime::FileTime::from_system_time(t);
            let _ = filetime::set_file_times(p, ft, ft);
        }
        #[cfg(windows)]
        if let Some(c) = self.created {
            use std::os::windows::fs::FileTimesExt;
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(p) {
                let _ = f.set_times(std::fs::FileTimes::new().set_created(c));
            }
        }
    }
}

pub fn temp_name(final_path: &Path) -> PathBuf {
    let name = final_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    final_path.with_file_name(format!(".{name}.ofs-tmp"))
}

fn place(payload: Payload, tmp: &Path) -> Result<()> {
    if let Some(p) = tmp.parent() {
        std::fs::create_dir_all(p)?;
    }
    match payload {
        Payload::Bytes(b) => std::fs::write(tmp, b).with_context(|| format!("write {}", tmp.display())),
        Payload::File(f) => {
            if std::fs::rename(&f, tmp).is_err() {
                std::fs::copy(&f, tmp).with_context(|| format!("copy to {}", tmp.display()))?;
                let _ = std::fs::remove_file(&f);
            }
            Ok(())
        }
    }
}

fn free_variant(p: &Path, src: &Path) -> PathBuf {
    if !p.exists() || p == src {
        return p.to_path_buf();
    }
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (1..).map(|i| p.with_file_name(format!("{stem} (ofs {i}){ext}"))).find(|c| !c.exists()).unwrap()
}

/// `new_ext` changes the container extension (e.g. .avi → .mp4); `root` is the folder
/// the source was found under (for mirroring).
pub fn commit(src: &Path, root: &Path, new_ext: Option<&str>, payload: Payload, target: &Target) -> Result<Committed> {
    let times = Times::of(src);
    let mut final_path = match target {
        Target::Replace { .. } => src.to_path_buf(),
        Target::Mirror { out } => out.join(src.strip_prefix(root).unwrap_or(Path::new(src.file_name().unwrap_or_default()))),
    };
    if let Some(e) = new_ext {
        final_path.set_extension(e);
    }
    let final_path = match target {
        Target::Replace { .. } => free_variant(&final_path, src),
        Target::Mirror { .. } => final_path,
    };
    let tmp = temp_name(&final_path);
    place(payload, &tmp)?;
    times.apply(&tmp);
    let mut backup = None;
    match target {
        Target::Mirror { .. } => {
            std::fs::rename(&tmp, &final_path).with_context(|| format!("move into {}", final_path.display()))?;
        }
        Target::Replace { backup: keep, batch } => {
            if *keep {
                let dst = quarantine_path(src, batch);
                if let Err(e) = move_file(src, &dst) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(anyhow::anyhow!("could not back up original: {e}"));
                }
                if let Err(e) = std::fs::rename(&tmp, &final_path) {
                    let _ = move_file(&dst, src); // roll back
                    let _ = std::fs::remove_file(&tmp);
                    return Err(anyhow::anyhow!("could not move result into place: {e}"));
                }
                backup = Some(dst);
            } else {
                if let Err(e) = std::fs::rename(&tmp, &final_path) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(anyhow::anyhow!("could not replace original: {e}"));
                }
                if final_path != src {
                    std::fs::remove_file(src).with_context(|| format!("remove {}", src.display()))?;
                }
            }
        }
    }
    let new_mtime = std::fs::metadata(&final_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(crate::util::system_time_ms)
        .unwrap_or(0);
    Ok(Committed { out_path: final_path, backup, new_mtime })
}
