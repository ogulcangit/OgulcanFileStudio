//! Duplicate grouping: exact (byte-identical) sets, perceptual near-duplicates
//! via multi-index hashing, leader clustering (no transitive chaining), ranking.

use crate::events::{self, Progress};
use crate::imaging::hamming;
use crate::quality::{self, Prefs, Rec};
use crate::util::parse_hex64;
use crate::video;
use anyhow::Result;
use rayon::prelude::*;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub struct GroupOpts {
    pub image_threshold: u32,
    pub video_threshold: u32,
    pub prefs: Prefs,
    pub similar: bool,
}

pub fn load_recs(conn: &Connection) -> Result<Vec<Rec>> {
    let mut st = conn.prepare(
        "SELECT id, path, name, kind, format, is_raw, size, mtime, full_hash, width, height, duration, fps, bitrate,
                vcodec, acodec, bit_depth, hdr, taken_at, camera, has_gps, has_exif, jpeg_quality, sharpness,
                phash, dhash, vhash, quality, decision
         FROM files WHERE size > 0",
    )?;
    let rows = st.query_map([], |r| {
        Ok(Rec {
            id: r.get(0)?,
            path: r.get(1)?,
            name: r.get(2)?,
            kind: r.get(3)?,
            format: r.get(4)?,
            is_raw: r.get::<_, i64>(5)? != 0,
            size: r.get(6)?,
            mtime: r.get(7)?,
            full_hash: r.get(8)?,
            width: r.get::<_, Option<i64>>(9)?.unwrap_or(0),
            height: r.get::<_, Option<i64>>(10)?.unwrap_or(0),
            duration: r.get::<_, Option<f64>>(11)?.unwrap_or(0.0),
            fps: r.get::<_, Option<f64>>(12)?.unwrap_or(0.0),
            bitrate: r.get::<_, Option<i64>>(13)?.unwrap_or(0),
            vcodec: r.get::<_, Option<String>>(14)?.unwrap_or_default(),
            acodec: r.get(15)?,
            bit_depth: r.get::<_, Option<i64>>(16)?.unwrap_or(8),
            hdr: r.get::<_, Option<i64>>(17)?.unwrap_or(0) != 0,
            taken_at: r.get(18)?,
            camera: r.get(19)?,
            has_gps: r.get::<_, Option<i64>>(20)?.unwrap_or(0) != 0,
            has_exif: r.get::<_, Option<i64>>(21)?.unwrap_or(0) != 0,
            jpeg_quality: r.get(22)?,
            sharpness: r.get::<_, Option<f64>>(23)?.unwrap_or(0.0),
            phash: r.get::<_, Option<String>>(24)?.and_then(|s| parse_hex64(&s)),
            dhash: r.get::<_, Option<String>>(25)?.and_then(|s| parse_hex64(&s)),
            vhash: r.get::<_, Option<String>>(26)?.map(|s| video::parse_vhash(&s)).unwrap_or_default(),
            quality: r.get::<_, Option<f64>>(27)?.unwrap_or(0.0),
            decision: r.get(28)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

struct Unit {
    files: Vec<usize>,
    rep: usize,
}

struct Cluster {
    leader: usize,
    /// (unit, distance to leader)
    members: Vec<(usize, u32)>,
    burst: bool,
}

struct MemberOut {
    file: usize,
    rank: usize,
    score: f64,
    distance: u32,
    exact_of_keeper: bool,
    auto_action: &'static str,
    reasons: Vec<String>,
}

struct GroupOut {
    kind: &'static str,
    media: String,
    keeper: usize,
    confidence: f64,
    members: Vec<MemberOut>,
}

/// Distinct captures (burst/similar shots) rather than copies of one capture.
fn distinct_shot(a: &Rec, b: &Rec) -> bool {
    let (Some(ta), Some(tb)) = (a.taken_at, b.taken_at) else { return false };
    let cams_match = match (&a.camera, &b.camera) {
        (Some(x), Some(y)) => x == y,
        _ => true,
    };
    if a.kind == "video" {
        return cams_match && (ta - tb).abs() > 2000;
    }
    cams_match && ta.div_euclid(1000) != tb.div_euclid(1000)
}

fn aspect_close(a: &Rec, b: &Rec, tol: f64) -> bool {
    match (a.aspect(), b.aspect()) {
        (Some(x), Some(y)) => (x - y).abs() / x.max(y) <= tol,
        _ => true,
    }
}

/// All near-duplicate image unit pairs (i < j) with distance, via 4x16-bit multi-index hashing.
fn image_edges(units: &[Unit], recs: &[Rec], t: u32) -> Vec<(usize, usize, u32)> {
    let items: Vec<(usize, u64)> =
        units.iter().enumerate().filter_map(|(u, un)| recs[un.rep].phash.map(|h| (u, h))).collect();
    if items.len() < 2 {
        return Vec::new();
    }
    let mut tables: Vec<HashMap<u16, Vec<u32>>> = vec![HashMap::new(); 4];
    for (k, &(_, h)) in items.iter().enumerate() {
        for (c, table) in tables.iter_mut().enumerate() {
            table.entry((h >> (16 * c)) as u16).or_default().push(k as u32);
        }
    }
    let r = (t / 4) as usize;
    // all 16-bit masks with popcount <= r
    let masks: Vec<u16> = (0..=u16::MAX).filter(|m| (m.count_ones() as usize) <= r).collect();
    let n = items.len();
    (0..n)
        .into_par_iter()
        .map_init(
            || (vec![u32::MAX; n], 0u32),
            |(seen, _), k| {
                let (ui, h) = items[k];
                let a = &recs[units[ui].rep];
                let mut out = Vec::new();
                for (c, table) in tables.iter().enumerate() {
                    let key = (h >> (16 * c)) as u16;
                    for &m in &masks {
                        let Some(list) = table.get(&(key ^ m)) else { continue };
                        for &j in list {
                            let j = j as usize;
                            if j <= k || seen[j] == k as u32 {
                                continue;
                            }
                            seen[j] = k as u32;
                            let (uj, hj) = items[j];
                            let d = hamming(h, hj);
                            if d > t {
                                continue;
                            }
                            let b = &recs[units[uj].rep];
                            if let (Some(x), Some(y)) = (a.dhash, b.dhash) {
                                if hamming(x, y) > t + 8 {
                                    continue;
                                }
                            }
                            if !aspect_close(a, b, 0.05) {
                                continue;
                            }
                            out.push((ui, uj, d));
                        }
                    }
                }
                out
            },
        )
        .flatten()
        .collect()
}

fn video_edges(units: &[Unit], recs: &[Rec], t: u32) -> Vec<(usize, usize, u32)> {
    let mut items: Vec<usize> =
        (0..units.len()).filter(|&u| recs[units[u].rep].vhash.iter().filter(|h| h.is_some()).count() >= 3).collect();
    items.sort_by(|&a, &b| recs[units[a].rep].duration.total_cmp(&recs[units[b].rep].duration));
    (0..items.len())
        .into_par_iter()
        .flat_map_iter(|i| {
            let a = &recs[units[items[i]].rep];
            let mut out = Vec::new();
            for &uj in &items[i + 1..] {
                let b = &recs[units[uj].rep];
                if b.duration - a.duration > (0.015 * b.duration).max(1.0) {
                    break;
                }
                if let Some((mean, max, _)) = video::distance(&a.vhash, &b.vhash) {
                    if mean <= t as f64 && max <= t + 12 && aspect_close(a, b, 0.06) {
                        out.push((items[i], uj, mean.round() as u32));
                    }
                }
            }
            out
        })
        .collect()
}

/// Greedy leader clustering: the best unit claims its direct neighbours. No chaining.
fn cluster(units: &[Unit], recs: &[Rec], edges: &[(usize, usize, u32)], members_of: &[usize]) -> Vec<Cluster> {
    let mut adj: HashMap<usize, Vec<(usize, u32)>> = HashMap::new();
    for &(a, b, d) in edges {
        adj.entry(a).or_default().push((b, d));
        adj.entry(b).or_default().push((a, d));
    }
    let mut order: Vec<usize> = members_of.to_vec();
    order.sort_by(|&a, &b| {
        let (ra, rb) = (&recs[units[a].rep], &recs[units[b].rep]);
        rb.quality.total_cmp(&ra.quality).then(rb.size.cmp(&ra.size)).then(ra.mtime.cmp(&rb.mtime))
    });
    let mut assigned: HashSet<usize> = HashSet::new();
    let mut clusters = Vec::new();
    let mut burst_edges: Vec<(usize, usize, u32)> = Vec::new();
    for &u in &order {
        if assigned.contains(&u) {
            continue;
        }
        assigned.insert(u);
        let mut c = Cluster { leader: u, members: Vec::new(), burst: false };
        if let Some(ns) = adj.get(&u) {
            let mut ns = ns.clone();
            ns.sort_by_key(|&(_, d)| d);
            for (v, d) in ns {
                if assigned.contains(&v) {
                    continue;
                }
                if distinct_shot(&recs[units[u].rep], &recs[units[v].rep]) {
                    burst_edges.push((u, v, d));
                    continue;
                }
                assigned.insert(v);
                c.members.push((v, d));
            }
        }
        clusters.push(c);
    }
    // Burst groups: single-file units that found no copies, linked as similar shots.
    let lone: HashSet<usize> = clusters
        .iter()
        .filter(|c| c.members.is_empty() && units[c.leader].files.len() == 1)
        .map(|c| c.leader)
        .collect();
    let mut badj: HashMap<usize, Vec<(usize, u32)>> = HashMap::new();
    for &(a, b, d) in &burst_edges {
        if lone.contains(&a) && lone.contains(&b) {
            badj.entry(a).or_default().push((b, d));
            badj.entry(b).or_default().push((a, d));
        }
    }
    let mut in_burst: HashSet<usize> = HashSet::new();
    let mut bursts = Vec::new();
    for &u in &order {
        if !badj.contains_key(&u) || in_burst.contains(&u) {
            continue;
        }
        in_burst.insert(u);
        let mut c = Cluster { leader: u, members: Vec::new(), burst: true };
        for &(v, d) in &badj[&u] {
            if in_burst.insert(v) {
                c.members.push((v, d));
            }
        }
        if !c.members.is_empty() {
            bursts.push(c);
        } else {
            in_burst.remove(&u);
        }
    }
    clusters.retain(|c| !(c.members.is_empty() && in_burst.contains(&c.leader)));
    clusters.extend(bursts);
    clusters
}

fn build_group(c: &Cluster, units: &[Unit], recs: &[Rec], prefs: &Prefs, t: u32) -> Option<GroupOut> {
    let total_files: usize = units[c.leader].files.len() + c.members.iter().map(|(u, _)| units[*u].files.len()).sum::<usize>();
    if total_files < 2 {
        return None;
    }
    let sort_unit = |u: usize| -> Vec<(usize, Vec<&'static str>)> {
        let mut fs: Vec<(usize, f64, Vec<&'static str>)> = units[u]
            .files
            .iter()
            .map(|&f| {
                let (s, n) = quality::path_score(&recs[f], prefs);
                (f, s, n)
            })
            .collect();
        fs.sort_by(|a, b| {
            b.1.total_cmp(&a.1).then(recs[a.0].mtime.cmp(&recs[b.0].mtime)).then(recs[a.0].path.len().cmp(&recs[b.0].path.len()))
        });
        fs.into_iter().map(|(f, _, n)| (f, n)).collect()
    };
    let lead = sort_unit(c.leader);
    let keeper = lead[0].0;
    let k = &recs[keeper];
    let kq = k.quality.max(0.1);
    let mut members: Vec<MemberOut> = Vec::new();
    let others: Vec<&Rec> = std::iter::once(c.leader)
        .chain(c.members.iter().map(|m| m.0))
        .flat_map(|u| units[u].files.iter())
        .filter(|&&f| f != keeper)
        .map(|&f| &recs[f])
        .collect();
    let burst = c.burst;
    members.push(MemberOut {
        file: keeper,
        rank: 0,
        score: 100.0,
        distance: 0,
        exact_of_keeper: false,
        auto_action: "keep",
        reasons: if burst { vec!["Best of these similar shots".into()] } else { quality::keeper_reasons(k, &others, &lead[0].1) },
    });
    for (f, notes) in lead.iter().skip(1) {
        members.push(MemberOut {
            file: *f,
            rank: 0,
            score: 100.0,
            distance: 0,
            exact_of_keeper: true,
            auto_action: "remove",
            reasons: quality::loser_reasons(&recs[*f], k, true, notes),
        });
    }
    let mut rest: Vec<(usize, u32)> = c.members.clone();
    rest.sort_by(|a, b| recs[units[b.0].rep].quality.total_cmp(&recs[units[a.0].rep].quality));
    let mut dist_sum = 0u32;
    for &(u, d) in &rest {
        dist_sum += d;
        for (f, notes) in sort_unit(u) {
            let m = &recs[f];
            let reasons = if burst {
                let secs = match (m.taken_at, k.taken_at) {
                    (Some(a), Some(b)) => format!(" (taken {:.1}s apart)", (a - b).abs() as f64 / 1000.0),
                    _ => String::new(),
                };
                vec![format!("Similar shot{secs}")]
            } else {
                quality::loser_reasons(m, k, false, &notes)
            };
            members.push(MemberOut {
                file: f,
                rank: 0,
                score: ((m.quality / kq) * 1000.0).round().min(1000.0) / 10.0,
                distance: d,
                exact_of_keeper: false,
                auto_action: if burst { "keep" } else { "remove" },
                reasons,
            });
        }
    }
    for (i, m) in members.iter_mut().enumerate() {
        m.rank = i;
    }
    let kind = if burst {
        "burst"
    } else if c.members.is_empty() {
        "exact"
    } else {
        "similar"
    };
    let confidence = match kind {
        "exact" => 1.0,
        "burst" => 0.5,
        _ => {
            let avg = dist_sum as f64 / rest.len().max(1) as f64;
            (1.0 - avg / (t as f64 * 2.5)).clamp(0.5, 0.99)
        }
    };
    Some(GroupOut { kind, media: k.kind.clone(), keeper, confidence: (confidence * 100.0).round() / 100.0, members })
}

pub fn rebuild(conn: &Connection, opts: &GroupOpts) -> Result<Value> {
    events::stage("similar", "Matching similar photos and videos");
    let recs = load_recs(conn)?;
    let p = Progress::new("similar", Some(recs.len() as u64), None);

    // exact sets → units
    let mut by_hash: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, r) in recs.iter().enumerate() {
        if let Some(h) = r.full_hash.as_deref() {
            by_hash.entry(h).or_default().push(i);
        }
    }
    let mut units: Vec<Unit> = Vec::new();
    let mut in_unit = vec![false; recs.len()];
    for files in by_hash.values().filter(|v| v.len() > 1) {
        let rep = *files.iter().find(|&&f| recs[f].phash.is_some() || !recs[f].vhash.is_empty()).unwrap_or(&files[0]);
        for &f in files {
            in_unit[f] = true;
        }
        units.push(Unit { files: files.clone(), rep });
    }
    for (i, _) in recs.iter().enumerate() {
        if !in_unit[i] {
            units.push(Unit { files: vec![i], rep: i });
        }
    }

    let (img_units, vid_units): (Vec<usize>, Vec<usize>) = (0..units.len()).partition(|&u| recs[units[u].rep].kind != "video");
    let (ie, ve) = if opts.similar {
        rayon::join(
            || image_edges(&units, &recs, opts.image_threshold),
            || video_edges(&units, &recs, opts.video_threshold),
        )
    } else {
        (Vec::new(), Vec::new())
    };
    p.tick(recs.len() as u64, 0, None);
    p.finish();

    events::stage("groups", "Ranking copies and choosing keepers");
    let mut clusters = cluster(&units, &recs, &ie, &img_units);
    clusters.extend(cluster(&units, &recs, &ve, &vid_units));
    let groups: Vec<GroupOut> = clusters
        .par_iter()
        .filter_map(|c| {
            let t = if recs[units[c.leader].rep].kind == "video" { opts.video_threshold } else { opts.image_threshold };
            build_group(c, &units, &recs, &opts.prefs, t)
        })
        .collect();

    // keep "ignored" decisions for groups whose members were all in an ignored group before
    let mut ignored: Vec<HashSet<i64>> = Vec::new();
    {
        let mut st = conn.prepare(
            "SELECT gm.group_id, gm.file_id FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE g.status = 'ignored'",
        )?;
        let mut cur: HashMap<i64, HashSet<i64>> = HashMap::new();
        for row in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (g, f) = row?;
            cur.entry(g).or_default().insert(f);
        }
        ignored.extend(cur.into_values());
    }

    let gp = Progress::new("groups", Some(groups.len() as u64), None);
    conn.execute_batch("BEGIN; DELETE FROM group_members; DELETE FROM groups;")?;
    let mut counts: HashMap<&str, (u64, i64)> = HashMap::new();
    {
        let mut ins_g = conn.prepare(
            "INSERT INTO groups(kind, media, member_count, total_bytes, reclaim_bytes, keeper_id, confidence, status)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        )?;
        let mut ins_m = conn.prepare(
            "INSERT INTO group_members(group_id, file_id, rank, score, distance, exact_of_keeper, auto_action, reasons)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        )?;
        for g in &groups {
            let ids: HashSet<i64> = g.members.iter().map(|m| recs[m.file].id).collect();
            let status = if ignored.iter().any(|s| ids.is_subset(s)) { "ignored" } else { "pending" };
            let total: i64 = g.members.iter().map(|m| recs[m.file].size).sum();
            let reclaim: i64 = g
                .members
                .iter()
                .filter(|m| recs[m.file].decision.as_deref().unwrap_or(m.auto_action) == "remove")
                .map(|m| recs[m.file].size)
                .sum();
            ins_g.execute(params![
                g.kind,
                g.media,
                g.members.len() as i64,
                total,
                reclaim,
                recs[g.keeper].id,
                g.confidence,
                status
            ])?;
            let gid = conn.last_insert_rowid();
            for m in &g.members {
                ins_m.execute(params![
                    gid,
                    recs[m.file].id,
                    m.rank as i64,
                    m.score,
                    m.distance as i64,
                    m.exact_of_keeper,
                    m.auto_action,
                    serde_json::to_string(&m.reasons)?
                ])?;
            }
            if status == "pending" {
                let e = counts.entry(g.kind).or_insert((0, 0));
                e.0 += 1;
                e.1 += reclaim;
            }
            gp.tick(1, 0, None);
        }
    }
    conn.execute_batch("COMMIT")?;
    gp.finish();
    let c = |k: &str| counts.get(k).copied().unwrap_or((0, 0));
    Ok(json!({
        "groups": {"exact": c("exact").0, "similar": c("similar").0, "burst": c("burst").0},
        "reclaim_bytes": c("exact").1 + c("similar").1 + c("burst").1,
    }))
}
