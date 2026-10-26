//! Removing duplicates (quarantine / recycle bin / delete), restoring and purging.
//!
//! Quarantine moves a file to `<volume>\.ofs-quarantine\<batch>\<original path>`:
//! a rename on the same volume, so it is instant even for huge videos, and a
//! `manifest.jsonl` next to it allows restoring without the database.

use crate::events::{self, Progress};
use crate::util::{batch_id, now_ms, strip_volume, volume_root};
use anyhow::{Result, bail};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Quarantine,
    Recycle,
    Delete,
}

impl Mode {
    pub fn parse(s: &str) -> Result<Mode> {
        Ok(match s {
            "quarantine" => Mode::Quarantine,
            "recycle" => Mode::Recycle,
            "delete" => Mode::Delete,
            _ => bail!("unknown mode {s} (quarantine|recycle|delete)"),
        })
    }
    fn op(self) -> &'static str {
        match self {
            Mode::Quarantine => "quarantine",
            Mode::Recycle => "recycle",
            Mode::Delete => "delete",
        }
    }
    fn state(self) -> &'static str {
        match self {
            Mode::Quarantine => "quarantined",
            Mode::Recycle => "recycled",
            Mode::Delete => "deleted",
        }
    }
}

pub fn quarantine_path(src: &Path, batch: &str) -> PathBuf {
    volume_root(src).join(".ofs-quarantine").join(batch).join(strip_volume(src))
}

/// Moves `src` to `dst`, creating parents; falls back to copy+delete across volumes.
pub fn move_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(p) = dst.parent() {
        std::fs::create_dir_all(p)?;
    }
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(src, dst)?;
            if let Ok(m) = std::fs::metadata(src) {
                if let Ok(t) = m.modified() {
                    let _ = filetime::set_file_mtime(dst, filetime::FileTime::from_system_time(t));
                }
            }
            std::fs::remove_file(src)
        }
    }
}

fn append_manifest(dst: &Path, batch: &str, src: &Path, size: i64) {
    // manifest lives at <volume>\.ofs-quarantine\<batch>\manifest.jsonl
    let mut dir = dst.to_path_buf();
    while let Some(p) = dir.parent() {
        if p.file_name().map(|n| n == ".ofs-quarantine").unwrap_or(false) {
            break;
        }
        dir = p.to_path_buf();
    }
    if dir.file_name().map(|n| n.to_string_lossy() == batch).unwrap_or(false) {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("manifest.jsonl")) {
            let _ = writeln!(f, "{}", json!({"src": src.to_string_lossy(), "dst": dst.to_string_lossy(), "size": size, "at": now_ms()}));
        }
    }
}

pub fn remove_one(src: &Path, mode: Mode, batch: &str, size: i64) -> Result<Option<PathBuf>> {
    match mode {
        Mode::Quarantine => {
            let dst = quarantine_path(src, batch);
            move_file(src, &dst)?;
            append_manifest(&dst, batch, src, size);
            Ok(Some(dst))
        }
        Mode::Recycle => {
            trash::delete(src)?;
            Ok(None)
        }
        Mode::Delete => {
            std::fs::remove_file(src)?;
            Ok(None)
        }
    }
}

struct Member {
    file_id: i64,
    path: String,
    size: i64,
    mtime: i64,
    effective: String,
}

pub struct ApplyOpts {
    pub mode: Mode,
    pub groups: Vec<i64>,
    pub kind: Option<String>,
    pub dry_run: bool,
}

fn unchanged(path: &str, size: i64, mtime: i64) -> bool {
    match std::fs::metadata(path) {
        Ok(m) => {
            let mt = m.modified().map(crate::util::system_time_ms).unwrap_or(0);
            m.len() as i64 == size && mt == mtime
        }
        Err(_) => false,
    }
}

pub fn apply(conn: &Connection, o: &ApplyOpts) -> Result<Value> {
    events::stage("apply", if o.dry_run { "Checking what would be removed" } else { "Removing duplicates" });
    let group_ids: Vec<i64> = if !o.groups.is_empty() {
        o.groups.clone()
    } else {
        let kind = o.kind.clone().unwrap_or_else(|| "exact".into());
        let mut st = conn.prepare("SELECT id FROM groups WHERE status='pending' AND (?1='all' OR kind=?1) ORDER BY id")?;
        st.query_map([kind], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
    };
    let mut plan: Vec<(i64, Vec<Member>)> = Vec::new();
    {
        let mut st = conn.prepare(
            "SELECT gm.file_id, f.path, f.size, f.mtime, COALESCE(f.decision, gm.auto_action)
             FROM group_members gm JOIN files f ON f.id = gm.file_id WHERE gm.group_id = ?1 ORDER BY gm.rank",
        )?;
        for gid in &group_ids {
            let ms: Vec<Member> = st
                .query_map([gid], |r| {
                    Ok(Member { file_id: r.get(0)?, path: r.get(1)?, size: r.get(2)?, mtime: r.get(3)?, effective: r.get(4)? })
                })?
                .collect::<rusqlite::Result<_>>()?;
            plan.push((*gid, ms));
        }
    }
    let total: u64 = plan.iter().map(|(_, ms)| ms.iter().filter(|m| m.effective == "remove").count() as u64).sum();
    let p = Progress::new("apply", Some(total), None);
    let batch = batch_id();
    let (mut removed, mut bytes, mut skipped, mut failed) = (0u64, 0i64, 0u64, 0u64);
    for (gid, ms) in &plan {
        let keepers: Vec<&Member> = ms.iter().filter(|m| m.effective == "keep").collect();
        let losers: Vec<&Member> = ms.iter().filter(|m| m.effective == "remove").collect();
        if losers.is_empty() {
            continue;
        }
        // Safety: a group is only touched when at least one kept copy is still on disk, unchanged.
        if keepers.is_empty() || !keepers.iter().any(|k| unchanged(&k.path, k.size, k.mtime)) {
            events::warn(format!("group {gid}: no kept copy is available on disk — skipped"));
            skipped += losers.len() as u64;
            p.tick(losers.len() as u64, 0, None);
            continue;
        }
        let mut gone: Vec<i64> = Vec::new();
        for m in losers {
            p.tick(1, m.size as u64, Some(&m.path));
            if !unchanged(&m.path, m.size, m.mtime) {
                skipped += 1;
                events::emit(json!({"type":"item","command":"apply","path":m.path,"status":"skipped","size":m.size,"reason":"changed or missing since scan"}));
                continue;
            }
            if o.dry_run {
                removed += 1;
                bytes += m.size;
                events::emit(json!({"type":"item","command":"apply","path":m.path,"status":"would-remove","size":m.size}));
                continue;
            }
            match remove_one(Path::new(&m.path), o.mode, &batch, m.size) {
                Ok(dst) => {
                    removed += 1;
                    bytes += m.size;
                    let dst_s = dst.as_ref().map(|d| d.to_string_lossy().into_owned());
                    conn.execute(
                        "INSERT INTO actions(batch, op, src_path, dst_path, size, group_id, at, state) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                        params![batch, o.mode.op(), m.path, dst_s, m.size, gid, now_ms(), o.mode.state()],
                    )?;
                    gone.push(m.file_id);
                    events::emit(json!({"type":"item","command":"apply","path":m.path,"status":o.mode.state(),"size":m.size,"dst":dst_s}));
                }
                Err(e) => {
                    failed += 1;
                    conn.execute(
                        "INSERT INTO actions(batch, op, src_path, size, group_id, at, state, error) VALUES(?1,?2,?3,?4,?5,?6,'failed',?7)",
                        params![batch, o.mode.op(), m.path, m.size, gid, now_ms(), format!("{e:#}")],
                    )?;
                    events::emit(json!({"type":"item","command":"apply","path":m.path,"status":"failed","size":m.size,"reason":format!("{e:#}")}));
                }
            }
        }
        if !o.dry_run && !gone.is_empty() {
            let tx = conn.unchecked_transaction()?;
            for id in &gone {
                tx.execute("DELETE FROM group_members WHERE file_id=?1", [id])?;
                tx.execute("DELETE FROM files WHERE id=?1", [id])?;
            }
            tx.execute(
                "UPDATE groups SET member_count=(SELECT COUNT(*) FROM group_members WHERE group_id=?1),
                   total_bytes=(SELECT COALESCE(SUM(f.size),0) FROM group_members gm JOIN files f ON f.id=gm.file_id WHERE gm.group_id=?1),
                   reclaim_bytes=(SELECT COALESCE(SUM(f.size),0) FROM group_members gm JOIN files f ON f.id=gm.file_id
                                  WHERE gm.group_id=?1 AND COALESCE(f.decision, gm.auto_action)='remove'),
                   status=CASE WHEN (SELECT COUNT(*) FROM group_members gm JOIN files f ON f.id=gm.file_id
                                     WHERE gm.group_id=?1 AND COALESCE(f.decision, gm.auto_action)='remove')=0
                               THEN 'applied' ELSE status END
                 WHERE id=?1",
                [gid],
            )?;
            tx.commit()?;
        }
    }
    p.finish();
    Ok(json!({"batch": batch, "removed": removed, "bytes": bytes, "skipped": skipped, "failed": failed,
              "mode": o.mode.op(), "dry_run": o.dry_run}))
}

fn batch_actions(conn: &Connection, batch: Option<&str>, ids: &[i64], state: &str) -> Result<Vec<(i64, String, String, i64)>> {
    let mut out = Vec::new();
    if !ids.is_empty() {
        let mut st = conn.prepare("SELECT id, src_path, dst_path, size FROM actions WHERE id=?1 AND state=?2 AND dst_path IS NOT NULL")?;
        for id in ids {
            if let Ok(r) = st.query_row(params![id, state], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))) {
                out.push(r);
            }
        }
    } else {
        let mut st = conn.prepare(
            "SELECT id, src_path, dst_path, size FROM actions WHERE (?1 IS NULL OR batch=?1) AND state=?2 AND dst_path IS NOT NULL",
        )?;
        out = st.query_map(params![batch, state], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<rusqlite::Result<_>>()?;
    }
    Ok(out)
}

fn free_name(p: &Path) -> PathBuf {
    if !p.exists() {
        return p.to_path_buf();
    }
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    for i in 1.. {
        let c = p.with_file_name(format!("{stem} (restored {i}){ext}"));
        if !c.exists() {
            return c;
        }
    }
    unreachable!()
}

/// Removes now-empty quarantine folders (deepest first); a lone manifest goes with its batch folder.
fn prune_dirs(dsts: &[PathBuf]) {
    let mut dirs: HashMap<PathBuf, ()> = HashMap::new();
    for d in dsts {
        let mut cur = d.parent().map(|x| x.to_path_buf());
        while let Some(c) = cur {
            if c.file_name().map(|n| n == ".ofs-quarantine").unwrap_or(true) {
                break;
            }
            dirs.insert(c.clone(), ());
            cur = c.parent().map(|x| x.to_path_buf());
        }
    }
    let mut ds: Vec<PathBuf> = dirs.into_keys().collect();
    ds.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
    for d in ds {
        let only_manifest = std::fs::read_dir(&d)
            .map(|r| {
                let names: Vec<_> = r.flatten().map(|e| e.file_name()).collect();
                names.len() == 1 && names[0] == "manifest.jsonl"
            })
            .unwrap_or(false);
        if only_manifest {
            let _ = std::fs::remove_file(d.join("manifest.jsonl"));
        }
        let _ = std::fs::remove_dir(&d);
    }
}

pub fn restore(conn: &Connection, batch: Option<&str>, ids: &[i64]) -> Result<Value> {
    if batch.is_none() && ids.is_empty() {
        bail!("restore needs --batch or --actions");
    }
    events::stage("restore", "Restoring files");
    let acts = batch_actions(conn, batch, ids, "quarantined")?;
    let p = Progress::new("restore", Some(acts.len() as u64), None);
    let (mut ok, mut failed, mut bytes) = (0u64, 0u64, 0i64);
    let mut moved: Vec<PathBuf> = Vec::new();
    for (id, src, dst, size) in acts {
        let target = free_name(Path::new(&src));
        match move_file(Path::new(&dst), &target) {
            Ok(()) => {
                ok += 1;
                bytes += size;
                conn.execute("UPDATE actions SET state='restored', error=NULL WHERE id=?1", [id])?;
                moved.push(PathBuf::from(&dst));
                events::emit(json!({"type":"item","command":"restore","path":target.to_string_lossy(),"status":"restored","size":size}));
            }
            Err(e) => {
                failed += 1;
                conn.execute("UPDATE actions SET error=?2 WHERE id=?1", params![id, e.to_string()])?;
                events::emit(json!({"type":"item","command":"restore","path":src,"status":"failed","reason":e.to_string()}));
            }
        }
        p.tick(1, size as u64, None);
    }
    prune_dirs(&moved);
    p.finish();
    Ok(json!({"restored": ok, "failed": failed, "bytes": bytes, "note": "rescan to see restored files again"}))
}

pub fn purge(conn: &Connection, batch: Option<&str>, all: bool) -> Result<Value> {
    if batch.is_none() && !all {
        bail!("purge needs --batch or --all");
    }
    events::stage("purge", "Permanently deleting quarantined files");
    let acts = batch_actions(conn, if all { None } else { batch }, &[], "quarantined")?;
    let p = Progress::new("purge", Some(acts.len() as u64), None);
    let (mut ok, mut failed, mut bytes) = (0u64, 0u64, 0i64);
    let mut gone: Vec<PathBuf> = Vec::new();
    for (id, _src, dst, size) in acts {
        let d = Path::new(&dst);
        let res = match std::fs::remove_file(d) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            r => r,
        };
        match res {
            Ok(()) => {
                ok += 1;
                bytes += size;
                conn.execute("UPDATE actions SET state='purged' WHERE id=?1", [id])?;
                gone.push(d.to_path_buf());
            }
            Err(e) => {
                failed += 1;
                conn.execute("UPDATE actions SET error=?2 WHERE id=?1", params![id, e.to_string()])?;
            }
        }
        p.tick(1, size as u64, None);
    }
    prune_dirs(&gone);
    p.finish();
    Ok(json!({"purged": ok, "failed": failed, "bytes": bytes}))
}
