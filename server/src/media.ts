import { existsSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { config } from "./config.ts";
import { getDb, requireDb } from "./db.ts";
import { engineFound, globalArgs, runEngineOnce } from "./engine.ts";
import { errorResponse, HttpError } from "./http.ts";

// ---------------------------------------------------------------- content types

const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", jpe: "image/jpeg", jfif: "image/jpeg",
  png: "image/png", apng: "image/apng", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  bmp: "image/bmp", dib: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  heic: "image/heic", heif: "image/heif", hif: "image/heif", jxl: "image/jxl",
  tif: "image/tiff", tiff: "image/tiff", jp2: "image/jp2", j2k: "image/jp2", psd: "image/vnd.adobe.photoshop",
  dng: "image/x-adobe-dng", cr2: "image/x-canon-cr2", cr3: "image/x-canon-cr3", nef: "image/x-nikon-nef",
  arw: "image/x-sony-arw", orf: "image/x-olympus-orf", rw2: "image/x-panasonic-rw2", raf: "image/x-fuji-raf",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", qt: "video/quicktime", webm: "video/webm",
  mkv: "video/x-matroska", avi: "video/x-msvideo", wmv: "video/x-ms-wmv", asf: "video/x-ms-asf",
  "3gp": "video/3gpp", "3g2": "video/3gpp2", mts: "video/mp2t", m2ts: "video/mp2t", ts: "video/mp2t",
  mpg: "video/mpeg", mpeg: "video/mpeg", flv: "video/x-flv", ogv: "video/ogg", vob: "video/mpeg",
};

export function contentTypeFor(ext: string | null | undefined, kind?: string | null): string {
  const e = (ext ?? "").toLowerCase().replace(/^\./, "");
  return TYPES[e] ?? (kind === "video" ? "video/octet-stream" : "application/octet-stream");
}

// ---------------------------------------------------------------- /api/media/:id (Range)

export async function serveMedia(req: Request, id: number): Promise<Response> {
  const db = requireDb();
  const row = db.query(`SELECT path, ext, kind, name FROM files WHERE id = ?`).get(id) as {
    path: string;
    ext: string;
    kind: string;
    name: string;
  } | null;
  if (!row) throw new HttpError(404, "file not found");
  let st;
  try {
    st = await stat(row.path);
  } catch {
    throw new HttpError(404, "file is no longer on disk");
  }
  if (!st.isFile()) throw new HttpError(404, "not a regular file");
  const size = st.size;
  const headers: Record<string, string> = {
    "Content-Type": contentTypeFor(row.ext, row.kind),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=60",
    "Last-Modified": st.mtime.toUTCString(),
    ETag: `W/"${size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    "X-Content-Type-Options": "nosniff",
  };
  const head = req.method === "HEAD";
  const range = req.headers.get("range");
  const file = Bun.file(row.path);

  if (!range) {
    headers["Content-Length"] = String(size);
    return new Response(head ? null : file, { status: 200, headers });
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let start: number;
  let end: number;
  if (!m || (m[1] === "" && m[2] === "")) {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  if (m[1] === "") {
    const suffix = Number(m[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  headers["Content-Length"] = String(end - start + 1);
  return new Response(head ? null : file.slice(start, end + 1), { status: 206, headers });
}

// ---------------------------------------------------------------- /api/thumb/:id

const PLACEHOLDER_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" width="320" height="240">
<rect width="320" height="240" fill="#16181d"/>
<g fill="none" stroke="#3a3f4b" stroke-width="6" stroke-linejoin="round" stroke-linecap="round">
<rect x="112" y="80" width="96" height="80" rx="8"/><circle cx="138" cy="104" r="8"/><path d="M116 152l30-30 22 20 14-12 24 22"/>
</g></svg>`;

const PLACEHOLDER_VIDEO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" width="320" height="240">
<rect width="320" height="240" fill="#16181d"/>
<g fill="none" stroke="#3a3f4b" stroke-width="6" stroke-linejoin="round" stroke-linecap="round">
<rect x="104" y="84" width="84" height="72" rx="8"/><path d="M188 108l28-16v56l-28-16z"/>
</g></svg>`;

function placeholder(kind: string | null, status = 200, maxAge = 120): Response {
  return new Response(kind === "video" ? PLACEHOLDER_VIDEO : PLACEHOLDER_IMAGE, {
    status,
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": `private, max-age=${maxAge}`,
      "X-Thumb": "placeholder",
    },
  });
}

const thumbsRoot = resolve(config.thumbsDir);

function thumbPath(rel: string | null): string | null {
  if (!rel) return null;
  const full = resolve(thumbsRoot, rel);
  if (!full.startsWith(thumbsRoot + sep)) return null;
  return existsSync(full) ? full : null;
}

function serveThumbFile(req: Request, full: string): Response {
  const st = statSync(full);
  const etag = `W/"t${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    "Content-Type": contentTypeFor(extname(full)),
    "Cache-Control": "private, max-age=86400",
    ETag: etag,
  };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : Bun.file(full), { headers });
}

// On-demand generation: concurrent requests within ~50 ms are batched into one `ofs thumbs --ids` call.
const BATCH_WINDOW_MS = 50;
const BATCH_MAX = 64;
const MAX_PARALLEL = 2;
const FAIL_TTL_MS = 10 * 60_000;

type Waiter = { promise: Promise<void>; resolve: () => void };
/** ids waiting for the next flush */
const pending = new Map<number, Waiter>();
/** ids handed to a queued or running `ofs thumbs` batch */
const inflight = new Map<number, Waiter>();
const failedAt = new Map<number, number>();
const batchQueue: number[][] = [];
let flushTimer: Timer | null = null;
let active = 0;

function requestThumb(id: number): Promise<void> {
  const existing = inflight.get(id) ?? pending.get(id);
  if (existing) return existing.promise;
  let resolveFn!: () => void;
  const promise = new Promise<void>((r) => (resolveFn = r));
  pending.set(id, { promise, resolve: resolveFn });
  if (!flushTimer) flushTimer = setTimeout(flush, BATCH_WINDOW_MS);
  return promise;
}

function flush() {
  flushTimer = null;
  const ids = [...pending.keys()];
  for (const id of ids) inflight.set(id, pending.get(id)!);
  pending.clear();
  for (let i = 0; i < ids.length; i += BATCH_MAX) batchQueue.push(ids.slice(i, i + BATCH_MAX));
  drain();
}

function drain() {
  while (active < MAX_PARALLEL && batchQueue.length) {
    const ids = batchQueue.shift()!;
    active++;
    void runBatch(ids).finally(() => {
      active--;
      drain();
    });
  }
}

async function runBatch(ids: number[]) {
  try {
    if (engineFound() && getDb()) {
      await runEngineOnce([...globalArgs(), "thumbs", "--ids", ids.join(",")], 120_000);
    }
  } catch (err) {
    console.warn(`[thumbs] batch failed: ${(err as Error).message}`);
  } finally {
    for (const id of ids) {
      inflight.get(id)?.resolve();
      inflight.delete(id);
    }
  }
}

export async function serveThumb(req: Request, id: number): Promise<Response> {
  const db = getDb();
  if (!db) return placeholder("image", 200, 30);
  const lookup = () => db.query(`SELECT kind, thumb FROM files WHERE id = ?`).get(id) as { kind: string; thumb: string | null } | null;
  let row = lookup();
  if (!row) return placeholder("image", 404, 60);
  let full = thumbPath(row.thumb);
  if (full) return serveThumbFile(req, full);

  const failed = failedAt.get(id);
  if (!engineFound() || (failed && Date.now() - failed < FAIL_TTL_MS)) return placeholder(row.kind, 200, 60);

  await Promise.race([requestThumb(id), Bun.sleep(125_000)]);
  row = lookup();
  full = row ? thumbPath(row.thumb) : null;
  if (full) {
    failedAt.delete(id);
    return serveThumbFile(req, full);
  }
  failedAt.set(id, Date.now());
  if (failedAt.size > 50_000) failedAt.clear();
  return placeholder(row?.kind ?? "image", 200, 300);
}

export function thumbErrorFallback(err: unknown): Response {
  return err instanceof HttpError ? errorResponse(err.status, err.message) : placeholder("image", 200, 30);
}
