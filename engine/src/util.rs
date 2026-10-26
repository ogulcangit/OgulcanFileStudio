use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn system_time_ms(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    }
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Parses "YYYY:MM:DD HH:MM:SS" (EXIF) or "YYYY-MM-DDTHH:MM:SS[.fff][Z]" (ISO) into unix ms.
/// EXIF times carry no zone; they are stored as if UTC, which keeps comparisons consistent.
pub fn parse_datetime_ms(s: &str) -> Option<i64> {
    let b = s.trim().as_bytes();
    if b.len() < 19 {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> { std::str::from_utf8(&b[r]).ok()?.parse().ok() };
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, se) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if y < 1900 || !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    let mut ms = 0i64;
    if b.len() > 20 && b[19] == b'.' {
        let frac: String = b[20..].iter().take_while(|c| c.is_ascii_digit()).take(3).map(|&c| c as char).collect();
        if !frac.is_empty() {
            ms = frac.parse::<i64>().ok()? * 10i64.pow(3 - frac.len() as u32);
        }
    }
    Some(((days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se) * 1000) + ms)
}

/// Compact local-independent batch id, e.g. 20261025-101500.
pub fn batch_id() -> String {
    let ms = now_ms();
    let secs = ms.div_euclid(1000);
    let (y, m, d) = civil_from_days(secs.div_euclid(86400));
    let t = secs.rem_euclid(86400);
    format!("{y:04}{m:02}{d:02}-{:02}{:02}{:02}", t / 3600, (t / 60) % 60, t % 60)
}

pub fn hex64(v: u64) -> String {
    format!("{v:016x}")
}

pub fn parse_hex64(s: &str) -> Option<u64> {
    u64::from_str_radix(s, 16).ok()
}

/// Absolute, normalised path without the `\\?\` verbatim prefix.
pub fn clean_abs(p: &Path) -> PathBuf {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let s = abs.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Root of the volume a path lives on: `D:\` or `\\server\share\`.
pub fn volume_root(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Prefix(_) | Component::RootDir => out.push(c.as_os_str()),
            _ => break,
        }
    }
    if out.as_os_str().is_empty() { PathBuf::from("/") } else { out }
}

/// Path relative to its volume root (drive letter / share stripped).
pub fn strip_volume(p: &Path) -> PathBuf {
    p.components()
        .filter(|c| !matches!(c, Component::Prefix(_) | Component::RootDir))
        .collect()
}

pub fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Case-insensitive "is `p` inside `dir`" for Windows paths.
pub fn is_under(p: &str, dir: &str) -> bool {
    let d = dir.trim_end_matches(['\\', '/']);
    if p.len() < d.len() {
        return false;
    }
    let (head, tail) = p.split_at(d.len());
    head.eq_ignore_ascii_case(d) && (tail.is_empty() || tail.starts_with('\\') || tail.starts_with('/'))
}

pub fn fmt_bytes(b: u64) -> String {
    let f = b as f64;
    if f >= 1e12 {
        format!("{:.2} TB", f / 1e12)
    } else if f >= 1e9 {
        format!("{:.2} GB", f / 1e9)
    } else if f >= 1e6 {
        format!("{:.1} MB", f / 1e6)
    } else if f >= 1e3 {
        format!("{:.0} KB", f / 1e3)
    } else {
        format!("{b} B")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn datetime_parsing() {
        assert_eq!(parse_datetime_ms("1970:01:01 00:00:01"), Some(1000));
        assert_eq!(parse_datetime_ms("2000-03-01T00:00:00.5Z"), Some(951868800500));
        assert_eq!(parse_datetime_ms("0000:00:00 00:00:00"), None);
    }

    #[test]
    fn under() {
        assert!(is_under(r"D:\Photos\a.jpg", r"d:\photos\"));
        assert!(!is_under(r"D:\Photos2\a.jpg", r"D:\Photos"));
    }

    #[test]
    fn volumes() {
        assert_eq!(volume_root(Path::new(r"D:\a\b.jpg")), PathBuf::from(r"D:\"));
        assert_eq!(strip_volume(Path::new(r"D:\a\b.jpg")), PathBuf::from(r"a\b.jpg"));
    }
}
