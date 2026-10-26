import { existsSync, statSync } from "node:fs";
import type { Server } from "bun";
import { config, getSettings, mergeSettings, saveSettings, VERSION } from "./config.ts";
import { getDb, requireDb } from "./db.ts";
import { engineFound, getDoctor } from "./engine.ts";
import { sseResponse } from "./events.ts";
import { listDir, listDrives } from "./fslist.ts";
import {
  allRemoveGroups,
  getGroup,
  keepOnly,
  listGroups,
  resetGroup,
  setDecision,
  setGroupStatus,
  type GroupQuery,
} from "./groups.ts";
import { cleanPath, enumParam, HttpError, intParam, json, parseId, parseIdList, readJson } from "./http.ts";
import { activeJobs, cancelJob, createJob, getJob, isValidJobId, listJobs, runningJob } from "./jobs.ts";
import {
  addRoot,
  deleteRoot,
  getStats,
  invalidateStats,
  ISSUE_SQL,
  listCompressResults,
  listIssues,
  listQuarantine,
  listRoots,
} from "./library.ts";
import { serveMedia, serveThumb } from "./media.ts";
import type { CompressOptions, Decision, GroupKind, GroupStatus, JobType, RemoveMode } from "./types.ts";

export type Ctx = { req: Request; url: URL; params: Record<string, string>; server: Server<unknown> };
type Handler = (ctx: Ctx) => unknown | Promise<unknown>;
type Route = { method: string; re: RegExp; keys: string[]; handler: Handler };

const routes: Route[] = [];

function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const re = new RegExp(
    "^" +
      path.replace(/\/:([a-zA-Z]+)/g, (_, k: string) => {
        keys.push(k);
        return "/([^/]+)";
      }) +
      "/?$",
  );
  routes.push({ method, re, keys, handler });
}

export function matchRoute(method: string, pathname: string): { route: Route; params: Record<string, string> } | "405" | null {
  let pathMatched = false;
  for (const r of routes) {
    const m = r.re.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== method && !(method === "HEAD" && r.method === "GET")) continue;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
    return { route: r, params };
  }
  return pathMatched ? "405" : null;
}

const KINDS = ["exact", "similar", "burst"] as const;
const REMOVE_MODES: RemoveMode[] = ["quarantine", "recycle", "delete"];

function job(type: JobType, argv: string[], body: unknown, extra: Record<string, unknown> = {}) {
  const j = createJob(type, argv, body);
  return { jobId: j.id, ...extra };
}

function strArray(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, `${what} must be an array of paths`);
  return v.map((p) => cleanPath(p, what));
}

function requireDir(p: string) {
  try {
    if (statSync(p).isDirectory()) return;
  } catch {
    /* fallthrough */
  }
  throw new HttpError(400, `folder not found: ${p}`);
}

function flagList(flag: string, values: string[]): string[] {
  return values.flatMap((v) => [flag, v]);
}

// ---------------------------------------------------------------- system

route("GET", "/api/health", () => ({
  ok: true,
  version: VERSION,
  engine: { path: config.engineBin, found: engineFound() },
  db: { path: config.dbPath, exists: existsSync(config.dbPath), ready: !!getDb() },
  dataDir: config.dataDir,
  thumbsDir: config.thumbsDir,
  platform: process.platform,
  runningJob: runningJob()?.id ?? null,
}));

route("GET", "/api/doctor", async ({ url }) => getDoctor(url.searchParams.get("refresh") === "1"));

route("GET", "/api/settings", () => getSettings());

route("PUT", "/api/settings", async ({ req }) => {
  const body = await readJson(req);
  const next = mergeSettings(getSettings(), body, true);
  for (const k of ["preferPaths", "avoidPaths"] as const) next[k] = next[k].map((p) => cleanPath(p, k));
  return saveSettings(next);
});

// ---------------------------------------------------------------- roots & fs

route("GET", "/api/roots", () => {
  const db = getDb();
  return db ? listRoots(db) : [];
});

route("POST", "/api/roots", async ({ req }) => {
  const body = await readJson<{ path?: unknown }>(req);
  const path = cleanPath(body.path);
  requireDir(path);
  const { root, created } = addRoot(requireDb(), path);
  invalidateStats();
  return json(root, created ? 201 : 200);
});

route("DELETE", "/api/roots/:id", ({ params }) => {
  const id = parseId(params.id);
  const running = runningJob();
  if (running) throw new HttpError(409, `a ${running.type} job is running; remove the folder after it finishes`);
  deleteRoot(requireDb(), id);
  invalidateStats();
  return { ok: true };
});

route("GET", "/api/fs/list", async ({ url }) => {
  const p = url.searchParams.get("path");
  return p ? listDir(p) : listDrives();
});

// ---------------------------------------------------------------- scan / regroup

route("POST", "/api/scan", async ({ req }) => {
  const body = await readJson<{ roots?: unknown; only?: unknown; noSimilar?: unknown }>(req);
  const roots = strArray(body.roots, "roots");
  const only = strArray(body.only, "only");
  roots.forEach(requireDir);
  const s = getSettings();
  const argv = [
    "scan",
    ...flagList("--root", roots),
    ...flagList("--only", only),
    "--image-threshold", String(s.imageThreshold),
    "--video-threshold", String(s.videoThreshold),
    ...flagList("--prefer", s.preferPaths),
    ...flagList("--avoid", s.avoidPaths),
    ...(s.sniff ? ["--sniff"] : []),
    ...flagList("--exclude", s.excludes),
    ...(body.noSimilar === true ? ["--no-similar"] : []),
  ];
  return job("scan", argv, body);
});

route("POST", "/api/regroup", async ({ req }) => {
  const body = await readJson<{ imageThreshold?: unknown; videoThreshold?: unknown }>(req);
  const s = mergeSettings(getSettings(), { imageThreshold: body.imageThreshold, videoThreshold: body.videoThreshold }, true);
  const argv = [
    "regroup",
    "--image-threshold", String(s.imageThreshold),
    "--video-threshold", String(s.videoThreshold),
    ...flagList("--prefer", s.preferPaths),
    ...flagList("--avoid", s.avoidPaths),
  ];
  return job("regroup", argv, body);
});

// ---------------------------------------------------------------- jobs & events

route("GET", "/api/jobs", () => listJobs(50));

route("GET", "/api/jobs/:id", ({ params }) => {
  if (!isValidJobId(params.id!)) throw new HttpError(400, "invalid job id");
  const j = getJob(params.id!);
  if (!j) throw new HttpError(404, "job not found");
  return j;
});

route("POST", "/api/jobs/:id/cancel", ({ params }) => {
  if (!isValidJobId(params.id!)) throw new HttpError(400, "invalid job id");
  return cancelJob(params.id!);
});

route("GET", "/api/events", ({ req, server }) => {
  server.timeout(req, 0);
  return sseResponse(
    req,
    activeJobs().map((j) => ["job", j] as [string, unknown]),
  );
});

route("GET", "/api/stats", () => getStats());

// ---------------------------------------------------------------- groups & decisions

route("GET", "/api/groups", ({ url }) => {
  const q: GroupQuery = {
    kind: enumParam(url, "kind", [...KINDS, "all"] as const, "all"),
    media: enumParam(url, "media", ["image", "video", "all"] as const, "all"),
    status: enumParam(url, "status", ["pending", "applied", "ignored", "all"] as const, "all"),
    sort: enumParam(url, "sort", ["reclaim", "size", "count", "confidence"] as const, "reclaim"),
    order: enumParam(url, "order", ["asc", "desc"] as const, "desc"),
    page: intParam(url, "page", 1, 1, 1_000_000),
    pageSize: intParam(url, "pageSize", 24, 1, 200),
    q: (url.searchParams.get("q") ?? "").trim().slice(0, 500),
  };
  const db = getDb();
  if (!db) {
    const zero = { count: 0, reclaim: 0, bytes: 0 };
    return { total: 0, page: q.page, pageSize: q.pageSize, items: [], counts: { exact: zero, similar: zero, burst: zero, all: zero } };
  }
  return listGroups(db, q);
});

route("GET", "/api/groups/:id", ({ params }) => getGroup(requireDb(), parseId(params.id)));

route("POST", "/api/groups/:id/status", async ({ req, params }) => {
  const id = parseId(params.id);
  const body = await readJson<{ status?: unknown }>(req);
  if (body.status !== "pending" && body.status !== "ignored") {
    throw new HttpError(400, "status must be 'pending' or 'ignored' (the engine sets 'applied')");
  }
  const g = setGroupStatus(requireDb(), id, body.status as GroupStatus);
  invalidateStats();
  return g;
});

route("POST", "/api/groups/:id/keep-only", async ({ req, params }) => {
  const id = parseId(params.id);
  const body = await readJson<{ fileId?: unknown }>(req);
  if (typeof body.fileId !== "number" || !Number.isSafeInteger(body.fileId)) throw new HttpError(400, "fileId must be an integer");
  const g = keepOnly(requireDb(), id, body.fileId);
  invalidateStats();
  return g;
});

route("POST", "/api/groups/:id/reset", ({ params }) => {
  const g = resetGroup(requireDb(), parseId(params.id));
  invalidateStats();
  return g;
});

route("POST", "/api/files/:id/decision", async ({ req, params }) => {
  const id = parseId(params.id);
  const body = await readJson<{ decision?: unknown }>(req);
  if (!("decision" in body)) throw new HttpError(400, "decision is required ('keep', 'remove' or null)");
  const d = body.decision;
  if (d !== null && d !== "keep" && d !== "remove") throw new HttpError(400, "decision must be 'keep', 'remove' or null");
  const groups = setDecision(requireDb(), id, d as Decision | null);
  invalidateStats();
  return groups;
});

route("POST", "/api/apply", async ({ req }) => {
  const body = await readJson<{ mode?: unknown; groupIds?: unknown; kind?: unknown; dryRun?: unknown }>(req);
  const mode = (body.mode ?? getSettings().removeMode) as RemoveMode;
  if (!REMOVE_MODES.includes(mode)) throw new HttpError(400, "mode must be quarantine, recycle or delete");
  const argv = ["apply", "--mode", mode];
  let groupIds: number[] | undefined;
  let kind: GroupKind | "all" | undefined;
  if (body.groupIds !== undefined && body.groupIds !== null) {
    groupIds = parseIdList(body.groupIds, "groupIds");
    if (!groupIds.length) throw new HttpError(400, "groupIds is empty");
    argv.push("--groups", groupIds.join(","));
  } else {
    kind = (body.kind ?? "all") as GroupKind | "all";
    if (![...KINDS, "all"].includes(kind)) throw new HttpError(400, "kind must be exact, similar, burst or all");
    argv.push("--kind", kind);
  }
  if (body.dryRun === true) argv.push("--dry-run");
  const db = getDb();
  const refused = db ? allRemoveGroups(db, { groupIds, kind }) : [];
  const extra: Record<string, unknown> = {};
  if (refused.length) {
    extra.warning = `${refused.length} group(s) have every member marked remove and will be skipped by the engine.`;
    extra.refusedGroups = refused.slice(0, 1000);
  }
  return job("apply", argv, body, extra);
});

// ---------------------------------------------------------------- media

route("GET", "/api/thumb/:id", ({ req, params }) => serveThumb(req, parseId(params.id, "file id")));
route("GET", "/api/media/:id", ({ req, params }) => serveMedia(req, parseId(params.id, "file id")));

// ---------------------------------------------------------------- issues

route("GET", "/api/issues", ({ url }) => {
  const type = enumParam(url, "type", Object.keys(ISSUE_SQL) as (keyof typeof ISSUE_SQL)[], "error");
  const page = intParam(url, "page", 1, 1, 1_000_000);
  const pageSize = intParam(url, "pageSize", 60, 1, 500);
  const db = getDb();
  if (!db) return { total: 0, page, pageSize, items: [], counts: { error: 0, empty: 0, tiny: 0, blurry: 0, any: 0 } };
  return listIssues(db, type, page, pageSize);
});

// ---------------------------------------------------------------- compress

function compressArgv(body: Partial<CompressOptions>, dryRun: boolean): string[] {
  const s = getSettings();
  const presets = ["lossless", "near", "safe", "max"];
  const preset = body.preset ?? "safe";
  if (!presets.includes(preset)) throw new HttpError(400, `preset must be one of ${presets.join(", ")}`);
  const images = body.images ?? true;
  const videos = body.videos ?? true;
  if (typeof images !== "boolean" || typeof videos !== "boolean") throw new HttpError(400, "images/videos must be booleans");
  if (!images && !videos) throw new HttpError(400, "enable images and/or videos");
  const videoCodec = body.videoCodec ?? s.videoCodec;
  if (videoCodec !== "hevc" && videoCodec !== "av1") throw new HttpError(400, "videoCodec must be hevc or av1");
  const hw = body.hw ?? s.hw;
  if (!["auto", "nvenc", "qsv", "amf", "cpu"].includes(hw)) throw new HttpError(400, "hw must be auto, nvenc, qsv, amf or cpu");
  const mode = body.mode ?? "replace";
  if (mode !== "replace" && mode !== "mirror") throw new HttpError(400, "mode must be replace or mirror");
  const backup = body.backup ?? "quarantine";
  if (backup !== "quarantine" && backup !== "none") throw new HttpError(400, "backup must be quarantine or none");
  const minSaving = body.minSaving ?? 10;
  if (typeof minSaving !== "number" || !Number.isFinite(minSaving) || minSaving < 0 || minSaving > 95) {
    throw new HttpError(400, "minSaving must be a number between 0 and 95");
  }
  const paths = strArray(body.paths, "paths");
  const argv = ["compress"];
  if (paths.length) argv.push(...flagList("--path", paths));
  else argv.push("--from-db");
  argv.push("--preset", preset);
  if (!images) argv.push("--no-images");
  if (!videos) argv.push("--no-videos");
  argv.push("--video-codec", videoCodec, "--hw", hw, "--mode", mode);
  if (mode === "mirror") {
    if (!body.out) throw new HttpError(400, "mirror mode requires an output folder (out)");
    argv.push("--out", cleanPath(body.out, "out"));
  } else {
    argv.push("--backup", backup);
  }
  argv.push("--min-saving", String(minSaving), "--video-jobs", String(s.videoJobs));
  if (body.limit !== undefined && body.limit !== null) {
    if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit <= 0) {
      throw new HttpError(400, "limit must be a positive integer");
    }
    argv.push("--limit", String(body.limit));
  }
  if (body.force === true) argv.push("--force");
  if (dryRun) argv.push("--dry-run");
  return argv;
}

route("POST", "/api/compress/estimate", async ({ req }) => {
  const body = await readJson<Partial<CompressOptions>>(req);
  return job("compress-estimate", compressArgv(body, true), body);
});

route("POST", "/api/compress/run", async ({ req }) => {
  const body = await readJson<Partial<CompressOptions>>(req);
  return job("compress", compressArgv(body, false), body);
});

route("GET", "/api/compress/results", ({ url }) => {
  const opts = {
    status: enumParam(url, "status", ["done", "skipped", "failed", "all"] as const, "all"),
    kind: enumParam(url, "kind", ["image", "video", "all"] as const, "all"),
    page: intParam(url, "page", 1, 1, 1_000_000),
    pageSize: intParam(url, "pageSize", 50, 1, 500),
    q: (url.searchParams.get("q") ?? "").trim().slice(0, 500),
  };
  const db = getDb();
  if (!db) {
    return { total: 0, page: opts.page, pageSize: opts.pageSize, items: [], totals: { done: 0, skipped: 0, failed: 0, src_bytes: 0, new_bytes: 0, saved_bytes: 0 } };
  }
  return listCompressResults(db, opts);
});

// ---------------------------------------------------------------- quarantine

const BATCH_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

route("GET", "/api/quarantine", ({ url }) => {
  const batch = url.searchParams.get("batch");
  if (batch && !BATCH_RE.test(batch)) throw new HttpError(400, "invalid batch id");
  const db = getDb();
  if (!db) return { batches: [] };
  return listQuarantine(db, batch, intParam(url, "page", 1, 1, 1_000_000), intParam(url, "pageSize", 500, 1, 5000));
});

route("POST", "/api/quarantine/restore", async ({ req }) => {
  const body = await readJson<{ batch?: unknown; actionIds?: unknown }>(req);
  if (body.actionIds !== undefined && body.actionIds !== null) {
    const ids = parseIdList(body.actionIds, "actionIds");
    if (!ids.length) throw new HttpError(400, "actionIds is empty");
    return job("restore", ["restore", "--actions", ids.join(",")], body);
  }
  if (typeof body.batch === "string" && BATCH_RE.test(body.batch)) return job("restore", ["restore", "--batch", body.batch], body);
  throw new HttpError(400, "provide batch or actionIds");
});

route("POST", "/api/quarantine/purge", async ({ req }) => {
  const body = await readJson<{ batch?: unknown; all?: unknown }>(req);
  if (body.all === true) return job("purge", ["purge", "--all"], body);
  if (typeof body.batch === "string" && BATCH_RE.test(body.batch)) return job("purge", ["purge", "--batch", body.batch], body);
  throw new HttpError(400, "provide batch or all: true");
});
