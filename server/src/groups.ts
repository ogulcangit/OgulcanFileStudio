import type { Database } from "bun:sqlite";
import { chunked, placeholders } from "./db.ts";
import { HttpError } from "./http.ts";
import type { Decision, GroupKind, GroupStatus, MediaKind } from "./types.ts";

/** Columns of the contract `FileRow` (+ a few harmless extras). */
export const FILE_COLUMNS = [
  "id", "path", "dir", "name", "ext", "kind", "format", "size", "mtime", "width", "height",
  "duration", "fps", "bitrate", "vcodec", "acodec", "bit_depth", "hdr", "taken_at", "camera",
  "has_gps", "has_exif", "jpeg_quality", "sharpness", "quality", "error", "decision",
  "is_raw", "pix_fmt", "orientation",
] as const;

export const FILE_SELECT = FILE_COLUMNS.map((c) => `f.${c}`).join(", ");

export type FileRow = Record<(typeof FILE_COLUMNS)[number], unknown>;

export type Member = FileRow & {
  rank: number;
  score: number;
  distance: number;
  exact_of_keeper: number;
  auto_action: Decision;
  reasons: string[];
  effective: Decision;
};

export type Group = {
  id: number;
  kind: GroupKind;
  media: MediaKind;
  member_count: number;
  total_bytes: number;
  reclaim_bytes: number;
  keeper_id: number;
  confidence: number;
  status: GroupStatus;
  members: Member[];
  warning?: string;
};

export const ALL_REMOVE_WARNING =
  "Every file in this group is marked remove. The engine refuses to apply such groups; keep at least one file.";

function parseReasons(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [String(v)];
  } catch {
    return [raw];
  }
}

function loadMembers(db: Database, groupIds: number[]): Map<number, Member[]> {
  const out = new Map<number, Member[]>();
  if (!groupIds.length) return out;
  const rows = chunked(groupIds, 500, (chunk) =>
    db
      .query(
        `SELECT gm.group_id AS _gid, gm.rank AS _rank, gm.score AS _score, gm.distance AS _distance,
                gm.exact_of_keeper AS _exact, gm.auto_action AS _auto, gm.reasons AS _reasons, ${FILE_SELECT}
           FROM group_members gm JOIN files f ON f.id = gm.file_id
          WHERE gm.group_id IN (${placeholders(chunk.length)})
          ORDER BY gm.group_id, gm.rank, f.id`,
      )
      .all(...chunk) as Record<string, unknown>[],
  );
  for (const r of rows) {
    const gid = r._gid as number;
    const auto = (r._auto as Decision) ?? "keep";
    const m: Member = {
      ...(Object.fromEntries(FILE_COLUMNS.map((c) => [c, r[c]])) as FileRow),
      rank: r._rank as number,
      score: r._score as number,
      distance: r._distance as number,
      exact_of_keeper: r._exact as number,
      auto_action: auto,
      reasons: parseReasons(r._reasons),
      effective: ((r.decision as Decision | null) ?? auto) as Decision,
    };
    let list = out.get(gid);
    if (!list) out.set(gid, (list = []));
    list.push(m);
  }
  return out;
}

function toGroups(db: Database, rows: Record<string, unknown>[]): Group[] {
  const members = loadMembers(db, rows.map((r) => r.id as number));
  return rows.map((r) => {
    const ms = members.get(r.id as number) ?? [];
    const g: Group = {
      id: r.id as number,
      kind: r.kind as GroupKind,
      media: r.media as MediaKind,
      member_count: r.member_count as number,
      total_bytes: r.total_bytes as number,
      reclaim_bytes: r.reclaim_bytes as number,
      keeper_id: r.keeper_id as number,
      confidence: r.confidence as number,
      status: r.status as GroupStatus,
      members: ms,
    };
    if (ms.length > 0 && ms.every((m) => m.effective === "remove")) g.warning = ALL_REMOVE_WARNING;
    return g;
  });
}

export function getGroups(db: Database, ids: number[]): Group[] {
  if (!ids.length) return [];
  const rows = chunked(ids, 500, (chunk) =>
    db.query(`SELECT * FROM groups WHERE id IN (${placeholders(chunk.length)})`).all(...chunk) as Record<string, unknown>[],
  );
  const order = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => (order.get(a.id as number) ?? 0) - (order.get(b.id as number) ?? 0));
  return toGroups(db, rows);
}

export function getGroup(db: Database, id: number): Group {
  const g = getGroups(db, [id])[0];
  if (!g) throw new HttpError(404, "group not found");
  return g;
}

export type GroupQuery = {
  kind: GroupKind | "all";
  media: MediaKind | "all";
  status: GroupStatus | "all";
  sort: "reclaim" | "size" | "count" | "confidence";
  order: "asc" | "desc";
  page: number;
  pageSize: number;
  q: string;
};

const SORT_SQL: Record<GroupQuery["sort"], string> = {
  reclaim: "g.reclaim_bytes",
  size: "g.total_bytes",
  count: "g.member_count",
  confidence: "g.confidence",
};

function likeEscape(s: string) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function listGroups(db: Database, q: GroupQuery) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.media !== "all") {
    where.push("g.media = ?");
    params.push(q.media);
  }
  if (q.status !== "all") {
    where.push("g.status = ?");
    params.push(q.status);
  }
  if (q.q) {
    where.push(
      `EXISTS (SELECT 1 FROM group_members gm2 JOIN files f2 ON f2.id = gm2.file_id
                WHERE gm2.group_id = g.id AND f2.path LIKE ? ESCAPE '\\')`,
    );
    params.push(`%${likeEscape(q.q)}%`);
  }
  // per-kind counts honour every filter except `kind` (used for the tab badges)
  const baseWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const countRows = db
    .query(
      `SELECT g.kind AS kind, COUNT(*) AS count, COALESCE(SUM(g.reclaim_bytes),0) AS reclaim,
              COALESCE(SUM(g.total_bytes),0) AS bytes
         FROM groups g ${baseWhere} GROUP BY g.kind`,
    )
    .all(...params) as { kind: string; count: number; reclaim: number; bytes: number }[];
  const counts: Record<string, { count: number; reclaim: number; bytes: number }> = {
    exact: { count: 0, reclaim: 0, bytes: 0 },
    similar: { count: 0, reclaim: 0, bytes: 0 },
    burst: { count: 0, reclaim: 0, bytes: 0 },
    all: { count: 0, reclaim: 0, bytes: 0 },
  };
  for (const r of countRows) {
    counts[r.kind] = { count: r.count, reclaim: r.reclaim, bytes: r.bytes };
    counts.all!.count += r.count;
    counts.all!.reclaim += r.reclaim;
    counts.all!.bytes += r.bytes;
  }

  if (q.kind !== "all") {
    where.push("g.kind = ?");
    params.push(q.kind);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (db.query(`SELECT COUNT(*) AS n FROM groups g ${whereSql}`).get(...params) as { n: number }).n;
  const dir = q.order === "asc" ? "ASC" : "DESC";
  const rows = db
    .query(`SELECT g.* FROM groups g ${whereSql} ORDER BY ${SORT_SQL[q.sort]} ${dir}, g.id ASC LIMIT ? OFFSET ?`)
    .all(...params, q.pageSize, (q.page - 1) * q.pageSize) as Record<string, unknown>[];
  return { total, page: q.page, pageSize: q.pageSize, items: toGroups(db, rows), counts };
}

// ---------------------------------------------------------------- decisions

/** Recompute groups.reclaim_bytes from effective member actions. */
export function recomputeReclaim(db: Database, groupIds: number[]) {
  const stmt = db.prepare(
    `UPDATE groups SET reclaim_bytes = (
        SELECT COALESCE(SUM(f.size), 0) FROM group_members gm JOIN files f ON f.id = gm.file_id
         WHERE gm.group_id = groups.id AND COALESCE(f.decision, gm.auto_action) = 'remove')
      WHERE id = ?`,
  );
  for (const id of groupIds) stmt.run(id);
}

/** All groups containing any of `fileIds`. */
function groupsOfFiles(db: Database, fileIds: number[]): number[] {
  const rows = chunked(fileIds, 500, (chunk) =>
    db
      .query(`SELECT DISTINCT group_id AS id FROM group_members WHERE file_id IN (${placeholders(chunk.length)})`)
      .all(...chunk) as { id: number }[],
  );
  return [...new Set(rows.map((r) => r.id))];
}

function memberIds(db: Database, groupId: number): number[] {
  return (db.query(`SELECT file_id AS id FROM group_members WHERE group_id = ?`).all(groupId) as { id: number }[]).map(
    (r) => r.id,
  );
}

export function setDecision(db: Database, fileId: number, decision: Decision | null): Group[] {
  const affected = db.transaction(() => {
    const r = db.query(`UPDATE files SET decision = ? WHERE id = ?`).run(decision, fileId);
    if (r.changes === 0) throw new HttpError(404, "file not found");
    const gids = groupsOfFiles(db, [fileId]);
    recomputeReclaim(db, gids);
    return gids;
  })();
  return getGroups(db, affected);
}

export function keepOnly(db: Database, groupId: number, fileId: number): Group {
  db.transaction(() => {
    const ids = memberIds(db, groupId);
    if (!ids.length) throw new HttpError(404, "group not found");
    if (!ids.includes(fileId)) throw new HttpError(400, "file is not a member of this group");
    const upd = db.prepare(`UPDATE files SET decision = ? WHERE id = ?`);
    for (const id of ids) upd.run(id === fileId ? "keep" : "remove", id);
    recomputeReclaim(db, groupsOfFiles(db, ids));
  })();
  return getGroup(db, groupId);
}

export function resetGroup(db: Database, groupId: number): Group {
  db.transaction(() => {
    const ids = memberIds(db, groupId);
    if (!ids.length) throw new HttpError(404, "group not found");
    const upd = db.prepare(`UPDATE files SET decision = NULL WHERE id = ?`);
    for (const id of ids) upd.run(id);
    recomputeReclaim(db, groupsOfFiles(db, ids));
  })();
  return getGroup(db, groupId);
}

export function setGroupStatus(db: Database, groupId: number, status: GroupStatus): Group {
  const r = db.query(`UPDATE groups SET status = ? WHERE id = ?`).run(status, groupId);
  if (r.changes === 0) throw new HttpError(404, "group not found");
  return getGroup(db, groupId);
}

/** Group ids (of the selection) the engine would refuse because no member is kept. */
export function allRemoveGroups(db: Database, sel: { groupIds?: number[]; kind?: GroupKind | "all" }): number[] {
  const having = `GROUP BY gm.group_id HAVING SUM(CASE WHEN COALESCE(f.decision, gm.auto_action) = 'keep' THEN 1 ELSE 0 END) = 0`;
  if (sel.groupIds?.length) {
    return chunked(sel.groupIds, 500, (chunk) =>
      db
        .query(
          `SELECT gm.group_id AS id FROM group_members gm JOIN files f ON f.id = gm.file_id
            WHERE gm.group_id IN (${placeholders(chunk.length)}) ${having}`,
        )
        .all(...chunk) as { id: number }[],
    ).map((r) => r.id);
  }
  const kindSql = sel.kind && sel.kind !== "all" ? `AND g.kind = ?` : "";
  const params = sel.kind && sel.kind !== "all" ? [sel.kind] : [];
  return (
    db
      .query(
        `SELECT gm.group_id AS id FROM group_members gm JOIN files f ON f.id = gm.file_id
           JOIN groups g ON g.id = gm.group_id
          WHERE g.status = 'pending' ${kindSql} ${having}`,
      )
      .all(...params) as { id: number }[]
  ).map((r) => r.id);
}
