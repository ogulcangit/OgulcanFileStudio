import { existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Server } from "bun";
import { config, ensureDataDirs, VERSION } from "./config.ts";
import { getDb, isBusyError } from "./db.ts";
import { engineFound, engineInit, ENGINE_MISSING_MSG } from "./engine.ts";
import { errorResponse, HttpError, json } from "./http.ts";
import { markStaleJobs, onJobFinished } from "./jobs.ts";
import { invalidateStats } from "./library.ts";
import { matchRoute } from "./routes.ts";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function hostnameOf(hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0] ?? null;
}

/** Block DNS-rebinding and cross-site requests: this API can delete files. */
function checkOrigin(req: Request): Response | null {
  const host = hostnameOf(req.headers.get("host"));
  if (host && !LOCAL_HOSTS.has(host)) return errorResponse(403, "forbidden host");
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.get("origin");
    if (origin && origin !== "null") {
      try {
        if (!LOCAL_HOSTS.has(new URL(origin).hostname.toLowerCase())) return errorResponse(403, "cross-origin request blocked");
      } catch {
        return errorResponse(403, "bad origin");
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- static UI

const distRoot = resolve(config.webDist);

const NOT_BUILT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>OgulcanFileStudio</title>
<style>body{background:#0c0d10;color:#d7dae0;font:14px/1.6 system-ui,Segoe UI,sans-serif;display:grid;place-items:center;height:100vh;margin:0}
code{background:#1b1e24;padding:2px 6px;border-radius:4px}</style></head>
<body><div><h2>UI not built</h2><p>Run <code>bun run build:web</code> (or <code>bun run dev</code> for the dev server on :5173).</p>
<p>The API is up at <code>/api/health</code>.</p></div></body></html>`;

function serveStatic(pathname: string): Response {
  const index = resolve(distRoot, "index.html");
  if (!existsSync(index)) return new Response(NOT_BUILT_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  let rel: string;
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return errorResponse(400, "bad path");
  }
  if (rel && !rel.includes("\0")) {
    const full = resolve(distRoot, rel);
    if (full.startsWith(distRoot + sep) && existsSync(full) && statSync(full).isFile()) {
      const immutable = rel.startsWith("assets/");
      return new Response(Bun.file(full), {
        headers: { "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache" },
      });
    }
    if (/\.[a-z0-9]{1,6}$/i.test(rel)) return errorResponse(404, "not found");
  }
  return new Response(Bun.file(index), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

// ---------------------------------------------------------------- dispatcher

async function handle(req: Request, server: Server<unknown>): Promise<Response> {
  const blocked = checkOrigin(req);
  if (blocked) return blocked;
  const url = new URL(req.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return errorResponse(405, "method not allowed");
    return serveStatic(pathname);
  }
  const m = matchRoute(req.method, pathname);
  if (m === null) return errorResponse(404, `no route for ${req.method} ${pathname}`);
  if (m === "405") return errorResponse(405, "method not allowed");
  try {
    const out = await m.route.handler({ req, url, params: m.params, server });
    const res = out instanceof Response ? out : json(out);
    if (req.method === "HEAD" && res.body) return new Response(null, { status: res.status, headers: res.headers });
    return res;
  } catch (err) {
    if (err instanceof HttpError) return errorResponse(err.status, err.message);
    if (isBusyError(err)) return errorResponse(503, "database is busy (an engine job holds the lock); try again in a moment");
    console.error(`[api] ${req.method} ${pathname} failed:`, err);
    return errorResponse(500, (err as Error)?.message ?? "internal error");
  }
}

// ---------------------------------------------------------------- startup

async function main() {
  ensureDataDirs();
  console.log(`OgulcanFileStudio server v${VERSION}`);
  console.log(`  data dir : ${config.dataDir}`);
  console.log(`  engine   : ${config.engineBin} ${engineFound() ? "(found)" : "(NOT FOUND)"}`);

  if (engineFound()) {
    const r = await engineInit();
    console.log(`  ofs init : ${r.ok ? "ok" : `FAILED - ${r.message}`}`);
  } else {
    console.log(`  ${ENGINE_MISSING_MSG()}`);
  }
  if (getDb()) markStaleJobs();
  else console.log(`  database : ${config.dbPath} not found yet (run the engine or bun run seed:fake)`);

  onJobFinished(() => invalidateStats());

  let server: Server<unknown>;
  try {
    server = Bun.serve({
      hostname: config.host,
      port: config.port,
      idleTimeout: 120,
      fetch: handle,
      error(err) {
        console.error("[server]", err);
        return errorResponse(500, "internal error");
      },
    });
  } catch (err) {
    console.error(`Cannot listen on ${config.host}:${config.port}: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(`  listening: http://${config.host}:${server.port}`);
  if (!existsSync(resolve(distRoot, "index.html"))) console.log(`  UI not built: run bun run build:web (or bun run dev)`);
}

await main();
