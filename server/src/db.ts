import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { config } from "./config.ts";
import { HttpError } from "./http.ts";

let db: Database | null = null;
let lastFailure = 0;

/**
 * Open the engine-created database lazily. Returns null while it does not exist yet
 * (engine never ran `ofs init`), so the server keeps working without it.
 */
export function getDb(): Database | null {
  if (db) return db;
  if (!existsSync(config.dbPath)) return null;
  // avoid hammering a broken file on every request
  if (Date.now() - lastFailure < 2000) return null;
  try {
    const d = new Database(config.dbPath, { readwrite: true, create: false, strict: true });
    d.exec("PRAGMA busy_timeout=5000");
    const hasSchema = d.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='files'").get();
    if (!hasSchema) {
      d.close();
      lastFailure = Date.now();
      return null;
    }
    db = d;
    return d;
  } catch (err) {
    lastFailure = Date.now();
    console.warn(`[db] cannot open ${config.dbPath}: ${(err as Error).message}`);
    return null;
  }
}

export function requireDb(): Database {
  const d = getDb();
  if (!d) {
    throw new HttpError(
      503,
      "Database not initialized yet. Build the engine (bun run build:engine) and restart the server, or run bun run seed:fake for demo data.",
    );
  }
  return d;
}

export function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
}

export function isBusyError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? "";
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

export function placeholders(n: number): string {
  return new Array(n).fill("?").join(",");
}

/** Run `fn` over `ids` in chunks small enough for SQLite's parameter limit. */
export function chunked<T>(ids: number[], size: number, fn: (chunk: number[]) => T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += size) out.push(...fn(ids.slice(i, i + size)));
  return out;
}
