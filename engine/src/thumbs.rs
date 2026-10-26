//! Thumbnail cache: `<thumbs>/<id % 256 as hex>/<id>.jpg`.

use crate::events::{self, Progress};
use crate::ffmpeg::Tools;
use crate::imaging;
use crate::media::{self, Kind};
use crate::video;
use anyhow::Result;
use rayon::prelude::*;
use rusqlite::{Connection, params};
use std::path::{Path, PathBuf};

pub fn rel_path(id: i64) -> String {
    format!("{:02x}/{id}.jpg", id.rem_euclid(256))
}

pub fn make_one(tools: &Tools, path: &Path, kind: &str, ext: &str, format: &str) -> Result<Vec<u8>> {
    let mt = media::from_ext(ext)
        .or_else(|| media::from_ext(format))
        .ok_or_else(|| anyhow::anyhow!("unknown media type"))?;
    if mt.kind == Kind::Video || kind == "video" {
        let info = video::probe(tools, path)?;
        return video::thumbnail(tools, path, &info);
    }
    let info = imaging::load(path, &mt, tools)?;
    let small = info.small.ok_or_else(|| anyhow::anyhow!("no preview for this format"))?;
    imaging::thumb_jpeg(&small)
}

/// Generates missing thumbnails for `ids` (or every group member when `None`).
pub fn run(conn: &Connection, tools: &Tools, dir: &Path, ids: Option<&[i64]>, quiet: bool) -> Result<(u64, u64)> {
    let mut rows: Vec<(i64, String, String, String, String)> = Vec::new();
    {
        let sql_all = "SELECT DISTINCT f.id, f.path, f.kind, f.ext, f.format FROM files f
                       JOIN group_members gm ON gm.file_id = f.id WHERE f.thumb IS NULL";
        match ids {
            Some(ids) => {
                let mut st = conn.prepare("SELECT id, path, kind, ext, format FROM files WHERE id = ?1")?;
                for id in ids {
                    if let Ok(r) = st.query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))) {
                        rows.push(r);
                    }
                }
            }
            None => {
                let mut st = conn.prepare(sql_all)?;
                for r in st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))? {
                    rows.push(r?);
                }
            }
        }
    }
    if !quiet {
        events::stage("thumbs", "Making thumbnails");
    }
    let p = Progress::new("thumbs", Some(rows.len() as u64), None);
    let made: Vec<(i64, Option<String>)> = rows
        .par_iter()
        .map(|(id, path, kind, ext, format)| {
            let rel = rel_path(*id);
            let out: PathBuf = dir.join(&rel);
            let res = make_one(tools, Path::new(path), kind, ext, format).and_then(|jpg| {
                if let Some(parent) = out.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&out, jpg)?;
                Ok(())
            });
            p.tick(1, 0, Some(path));
            (*id, res.ok().map(|_| rel))
        })
        .collect();
    let mut ok = 0;
    let mut failed = 0;
    conn.execute_batch("BEGIN")?;
    {
        let mut up = conn.prepare("UPDATE files SET thumb = ?2 WHERE id = ?1")?;
        for (id, rel) in &made {
            match rel {
                Some(r) => {
                    up.execute(params![id, r])?;
                    ok += 1;
                }
                None => failed += 1,
            }
        }
    }
    conn.execute_batch("COMMIT")?;
    p.finish();
    Ok((ok, failed))
}
