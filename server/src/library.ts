import type { Database } from "bun:sqlite";
import { chunked, getDb, placeholders } from "./db.ts";
import { FILE_SELECT } from "./groups.ts";
import { HttpError } from "./http.ts";
import type { Root } from "./types.ts";

// ---------------------------------------------------------------- roots

export function listRoots(db: Database): Root[] {
  return db
    .query(`SELECT id, path, added_at, last_scan_at, file_count, total_bytes FROM roots ORDER BY path COLLATE NOCASE`)
    .all() as Root[];
}

export function addRoot(db: Database, path: string): { root: Root; created: boolean } {
  const existing = db.query(`SELECT * FROM roots WHERE path = ? COLLATE NOCASE`).get(path) as Root | null;
  if (existing) return { root: existing, created: false };
  db.query(`INSERT INTO roots (path, added_at, file_count, total_bytes) VALUES (?, ?, 0, 0)`).run(path, Date.now());
  return { root: db.query(`SELECT * FROM roots WHERE path = ?`).get(path) as Root, created: true };
}

/** Remove a root and its file rows from the index (never touches the disk). */
export function deleteRoot(db: Database, id: number) {
  db.transaction(() => {
    const root = db.query(`SELECT id FROM roots WHERE id = ?`).get(id);
    if (!root) throw new HttpError(404, "root not found");
    const fileIds = (db.query(`SELECT id FROM files WHERE root_id = ?`).all(id) as { id: number }[]).map((r) => r.id);
    const affected = new Set<number>();
    chunked(fileIds, 500, (chunk) => {
      const rows = db
        .query(`SELECT DISTINCT group_id AS g FROM group_members WHERE file_id IN (${placeholders(chunk.length)})`)
        .all(...chunk) as { g: number }[];
      for (const r of rows) affected.add(r.g);
      db.query(`DELETE FROM group_members WHERE file_id IN (${placeholders(chunk.length)})`).run(...chunk);
      return [];
    });
    db.query(`DELETE FROM files WHERE root_id = ?`).run(id);
    db.query(`DELETE FROM roots WHERE id = ?`).run(id);
    // Repair groups that lost members: drop groups with < 2 members, otherwise refresh aggregates.
    for (const gid of affected) {
      const members = db
        .query(
          `SELECT gm.file_id AS id, gm.rank AS rank, f.size AS size, COALESCE(f.decision, gm.auto_action) AS eff
             FROM group_members gm JOIN files f ON f.id = gm.file_id WHERE gm.group_id = ? ORDER BY gm.rank`,
        )
        .all(gid) as { id: number; rank: number; size: number; eff: string }[];
      if (members.length < 2) {
        db.query(`DELETE FROM group_members WHERE group_id = ?`).run(gid);
        db.query(`DELETE FROM groups WHERE id = ?`).run(gid);
        continue;
      }
      const g = db.query(`SELECT keeper_id FROM groups WHERE id = ?`).get(gid) as { keeper_id: number };
      const keeper = members.some((m) => m.id === g.keeper_id) ? g.keeper_id : members[0]!.id;
      db.query(
        `UPDATE groups SET member_count = ?, total_bytes = ?, reclaim_bytes = ?, keeper_id = ? WHERE id = ?`,
      ).run(
        members.length,
        members.reduce((a, m) => a + m.size, 0),
        members.filter((m) => m.eff === "remove").reduce((a, m) => a + m.size, 0),
        keeper,
        gid,
      );
    }
  })();
}

// ---------------------------------------------------------------- issues

/** Issue definitions (contract leaves thresholds open). */
export const ISSUE_THRESHOLDS = { tinyMaxSide: 256, tinyVideoSeconds: 1, blurrySharpness: 100 };

export const ISSUE_SQL: Record<"error" | "empty" | "tiny" | "blurry", string> = {
  error: `f.error IS NOT NULL`,
  empty: `f.size = 0`,
  tiny: `f.error IS NULL AND f.size > 0 AND (
           (f.kind = 'image' AND f.width > 0 AND f.height > 0 AND MAX(f.width, f.height) < ${ISSUE_THRESHOLDS.tinyMaxSide})
        OR (f.kind = 'video' AND f.duration IS NOT NULL AND f.duration < ${ISSUE_THRESHOLDS.tinyVideoSeconds}))`,
  blurry: `f.error IS NULL AND f.kind = 'image' AND f.sharpness IS NOT NULL AND f.sharpness < ${ISSUE_THRESHOLDS.blurrySharpness}`,
};

const ISSUE_ORDER: Record<keyof typeof ISSUE_SQL, string> = {
  error: "f.path COLLATE NOCASE",
  empty: "f.path COLLATE NOCASE",
  tiny: "f.size ASC, f.path COLLATE NOCASE",
  blurry: "f.sharpness ASC, f.path COLLATE NOCASE",
};

export function issueCounts(db: Database) {
  const row = db
    .query(
      `SELECT SUM(CASE WHEN ${ISSUE_SQL.error} THEN 1 ELSE 0 END) AS error,
              SUM(CASE WHEN ${ISSUE_SQL.empty} THEN 1 ELSE 0 END) AS empty,
              SUM(CASE WHEN ${ISSUE_SQL.tiny} THEN 1 ELSE 0 END) AS tiny,
              SUM(CASE WHEN ${ISSUE_SQL.blurry} THEN 1 ELSE 0 END) AS blurry,
              SUM(CASE WHEN (${ISSUE_SQL.error}) OR (${ISSUE_SQL.empty}) OR (${ISSUE_SQL.tiny}) OR (${ISSUE_SQL.blurry}) THEN 1 ELSE 0 END) AS any
         FROM files f`,
    )
    .get() as Record<string, number | null>;
  return {
    error: row.error ?? 0,
    empty: row.empty ?? 0,
    tiny: row.tiny ?? 0,
    blurry: row.blurry ?? 0,
    any: row.any ?? 0,
  };
}

export function listIssues(db: Database, type: keyof typeof ISSUE_SQL, page: number, pageSize: number) {
  const where = ISSUE_SQL[type];
  const total = (db.query(`SELECT COUNT(*) AS n FROM files f WHERE ${where}`).get() as { n: number }).n;
  const items = db
    .query(`SELECT ${FILE_SELECT} FROM files f WHERE ${where} ORDER BY ${ISSUE_ORDER[type]} LIMIT ? OFFSET ?`)
    .all(pageSize, (page - 1) * pageSize);
  return { total, page, pageSize, items, counts: issueCounts(db), thresholds: ISSUE_THRESHOLDS };
}

// ---------------------------------------------------------------- stats (cached briefly)

let statsCache: { at: number; value: unknown } | null = null;

export function invalidateStats() {
  statsCache = null;
}

const EMPTY_STATS = {
  files: { image: { count: 0, bytes: 0 }, video: { count: 0, bytes: 0 }, total: { count: 0, bytes: 0 } },
  roots: 0,
  groups: { exact: { count: 0, reclaim: 0 }, similar: { count: 0, reclaim: 0 }, burst: { count: 0, reclaim: 0 } },
  issues: 0,
  quarantine: { count: 0, bytes: 0 },
  compress: { done: 0, skipped: 0, failed: 0, saved_bytes: 0 },
  lastScanAt: null as number | null,
  dbReady: false,
};

export function getStats() {
  const db = getDb();
  if (!db) return EMPTY_STATS;
  if (statsCache && Date.now() - statsCache.at < 2500) return statsCache.value;
  const s = structuredClone(EMPTY_STATS);
  s.dbReady = true;
  for (const r of db.query(`SELECT kind, COUNT(*) AS c, COALESCE(SUM(size),0) AS b FROM files GROUP BY kind`).all() as {
    kind: string;
    c: number;
    b: number;
  }[]) {
    if (r.kind === "image" || r.kind === "video") s.files[r.kind] = { count: r.c, bytes: r.b };
    s.files.total.count += r.c;
    s.files.total.bytes += r.b;
  }
  s.roots = (db.query(`SELECT COUNT(*) AS n FROM roots`).get() as { n: number }).n;
  for (const r of db
    .query(`SELECT kind, COUNT(*) AS c, COALESCE(SUM(reclaim_bytes),0) AS r FROM groups WHERE status = 'pending' GROUP BY kind`)
    .all() as { kind: string; c: number; r: number }[]) {
    if (r.kind === "exact" || r.kind === "similar" || r.kind === "burst") s.groups[r.kind] = { count: r.c, reclaim: r.r };
  }
  s.issues = issueCounts(db).any;
  const q = db.query(`SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS b FROM actions WHERE state = 'quarantined'`).get() as {
    c: number;
    b: number;
  };
  s.quarantine = { count: q.c, bytes: q.b };
  for (const r of db
    .query(
      `SELECT status, COUNT(*) AS c,
              COALESCE(SUM(CASE WHEN status = 'done' AND new_size IS NOT NULL THEN src_size - new_size ELSE 0 END),0) AS saved
         FROM compress_results GROUP BY status`,
    )
    .all() as { status: string; c: number; saved: number }[]) {
    if (r.status === "done" || r.status === "skipped" || r.status === "failed") s.compress[r.status] = r.c;
    s.compress.saved_bytes += r.saved;
  }
  const meta = db.query(`SELECT value FROM meta WHERE key = 'last_scan_at'`).get() as { value: string } | null;
  const metaTs = meta ? Number(meta.value) : NaN;
  if (Number.isFinite(metaTs) && metaTs > 0) s.lastScanAt = metaTs;
  else {
    const r = db.query(`SELECT MAX(last_scan_at) AS t FROM roots`).get() as { t: number | null };
    s.lastScanAt = r.t ?? null;
  }
  statsCache = { at: Date.now(), value: s };
  return s;
}

// ---------------------------------------------------------------- compress results

export function listCompressResults(
  db: Database,
  opts: { status: string; kind: string; page: number; pageSize: number; q: string },
) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.kind !== "all") {
    where.push(`kind = ?`);
    params.push(opts.kind);
  }
  if (opts.q) {
    where.push(`path LIKE ? ESCAPE '\\'`);
    params.push(`%${opts.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  const totalsWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const t = db
    .query(
      `SELECT COALESCE(SUM(status = 'done'),0) AS done, COALESCE(SUM(status = 'skipped'),0) AS skipped,
              COALESCE(SUM(status = 'failed'),0) AS failed,
              COALESCE(SUM(CASE WHEN status = 'done' AND new_size IS NOT NULL THEN src_size END),0) AS src_bytes,
              COALESCE(SUM(CASE WHEN status = 'done' AND new_size IS NOT NULL THEN new_size END),0) AS new_bytes
         FROM compress_results ${totalsWhere}`,
    )
    .get(...params) as { done: number; skipped: number; failed: number; src_bytes: number; new_bytes: number };
  const totals = { ...t, saved_bytes: t.src_bytes - t.new_bytes };
  if (opts.status !== "all") {
    where.push(`status = ?`);
    params.push(opts.status);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (db.query(`SELECT COUNT(*) AS n FROM compress_results ${whereSql}`).get(...params) as { n: number }).n;
  const items = db
    .query(`SELECT * FROM compress_results ${whereSql} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, opts.pageSize, (opts.page - 1) * opts.pageSize);
  return { total, page: opts.page, pageSize: opts.pageSize, totals, items };
}

// ---------------------------------------------------------------- quarantine

export function listQuarantine(db: Database, batch: string | null, page: number, pageSize: number) {
  const rows = db
    .query(
      `SELECT batch, COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes, MIN(at) AS at, MAX(at) AS last_at,
              GROUP_CONCAT(DISTINCT op) AS ops
         FROM actions GROUP BY batch ORDER BY MAX(at) DESC LIMIT 500`,
    )
    .all() as { batch: string; count: number; bytes: number; at: number; last_at: number; ops: string | null }[];
  const stateRows = db
    .query(`SELECT batch, state, COUNT(*) AS c, COALESCE(SUM(size),0) AS b FROM actions GROUP BY batch, state`)
    .all() as { batch: string; state: string; c: number; b: number }[];
  const states = new Map<string, { states: Record<string, number>; quarantined_bytes: number }>();
  for (const r of stateRows) {
    let e = states.get(r.batch);
    if (!e) states.set(r.batch, (e = { states: {}, quarantined_bytes: 0 }));
    e.states[r.state] = r.c;
    if (r.state === "quarantined") e.quarantined_bytes = r.b;
  }
  const batches = rows.map((r) => ({
    batch: r.batch,
    count: r.count,
    bytes: r.bytes,
    at: r.at,
    last_at: r.last_at,
    ops: (r.ops ?? "").split(",").filter(Boolean),
    states: states.get(r.batch)?.states ?? {},
    quarantined_bytes: states.get(r.batch)?.quarantined_bytes ?? 0,
  }));
  if (!batch) return { batches };
  const itemsTotal = (db.query(`SELECT COUNT(*) AS n FROM actions WHERE batch = ?`).get(batch) as { n: number }).n;
  const items = db
    .query(`SELECT * FROM actions WHERE batch = ? ORDER BY id LIMIT ? OFFSET ?`)
    .all(batch, pageSize, (page - 1) * pageSize);
  return { batches, batch, items, itemsTotal, page, pageSize };
}
