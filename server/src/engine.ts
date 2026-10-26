import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Subprocess } from "bun";
import { config, ensureDataDirs, getSettings, IS_WINDOWS, REPO_ROOT } from "./config.ts";
import type { EngineEvent } from "./types.ts";

export function engineFound(): boolean {
  return existsSync(config.engineBin);
}

export const ENGINE_MISSING_MSG = () =>
  `Engine binary not found at ${config.engineBin}. Build it with: bun run build:engine`;

/** Global engine flags shared by every command. */
export function globalArgs(): string[] {
  const s = getSettings();
  const args = ["--db", config.dbPath, "--thumbs", config.thumbsDir];
  if (config.ffmpeg) args.push("--ffmpeg", config.ffmpeg);
  if (config.ffprobe) args.push("--ffprobe", config.ffprobe);
  args.push("--threads", String(s.threads));
  return args;
}

export function parseEventLine(line: string): EngineEvent | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  try {
    const v = JSON.parse(t);
    if (v && typeof v === "object" && !Array.isArray(v) && typeof v.type === "string") return v as EngineEvent;
  } catch {
    /* not JSON */
  }
  return null;
}

/** Read a byte stream and call `onLine` for every complete line (handles \r\n and a trailing partial line). */
export async function readLines(stream: ReadableStream<Uint8Array> | null | undefined, onLine: (line: string) => void) {
  if (!stream) return;
  const decoder = new TextDecoder();
  let buf = "";
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line) onLine(line);
      }
      if (buf.length > 4 * 1024 * 1024) {
        onLine(buf);
        buf = "";
      }
    }
  } catch {
    /* stream closed */
  } finally {
    buf += decoder.decode();
    if (buf.trim()) onLine(buf.replace(/\r$/, ""));
  }
}

/** A `.ts`/`.js` engine path (dev stand-in, see server/scripts/fake-engine.ts) is run with bun. */
function engineCommand(): string[] {
  return /\.(ts|js|mjs)$/i.test(config.engineBin) ? [process.execPath, config.engineBin] : [config.engineBin];
}

export function spawnEngine(args: string[]): Subprocess<"ignore", "pipe", "pipe"> {
  return Bun.spawn([...engineCommand(), ...args], {
    cwd: REPO_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    env: { ...process.env, RUST_BACKTRACE: process.env.RUST_BACKTRACE ?? "1" },
  });
}

/** Kill the engine and (on Windows) its child processes such as ffmpeg. */
export function killTree(proc: Subprocess) {
  const pid = proc.pid;
  if (IS_WINDOWS && pid) {
    try {
      Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    } catch {
      /* fall through */
    }
    setTimeout(() => {
      if (proc.exitCode === null && !proc.killed) proc.kill();
    }, 1500);
  } else {
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }, 3000);
  }
}

export type OnceResult = { code: number | null; events: EngineEvent[]; stderr: string[]; timedOut: boolean };

/** Run a short engine command (init, doctor, thumbs) outside of the job queue. */
export async function runEngineOnce(args: string[], timeoutMs: number): Promise<OnceResult> {
  const proc = spawnEngine(args);
  const events: EngineEvent[] = [];
  const stderr: string[] = [];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc);
  }, timeoutMs);
  await Promise.all([
    readLines(proc.stdout, (l) => {
      const ev = parseEventLine(l);
      if (ev) events.push(ev);
    }),
    readLines(proc.stderr, (l) => {
      if (stderr.length < 200) stderr.push(l);
    }),
  ]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, events, stderr, timedOut };
}

// ---------------------------------------------------------------- init

export async function engineInit(): Promise<{ ok: boolean; message: string }> {
  if (!engineFound()) return { ok: false, message: ENGINE_MISSING_MSG() };
  ensureDataDirs();
  try {
    const r = await runEngineOnce(["init", "--db", config.dbPath], 120_000);
    const err = r.events.find((e) => e.type === "error");
    if (r.code === 0 && !err) return { ok: true, message: "database ready" };
    return {
      ok: false,
      message: String(err?.msg ?? (r.timedOut ? "ofs init timed out" : `ofs init exited with ${r.code}: ${r.stderr.slice(-3).join(" | ")}`)),
    };
  } catch (e) {
    return { ok: false, message: `cannot run engine: ${(e as Error).message}` };
  }
}

// ---------------------------------------------------------------- doctor (cached)

type DoctorCache = Record<string, unknown> & { cached_at?: number };
let doctorCache: DoctorCache | null = null;
let doctorRunning: Promise<DoctorCache> | null = null;

function loadDoctorCache(): DoctorCache | null {
  if (doctorCache) return doctorCache;
  if (!existsSync(config.doctorCachePath)) return null;
  try {
    doctorCache = JSON.parse(readFileSync(config.doctorCachePath, "utf8")) as DoctorCache;
    return doctorCache;
  } catch {
    return null;
  }
}

async function runDoctor(): Promise<DoctorCache> {
  const args = ["doctor"];
  if (config.ffmpeg) args.push("--ffmpeg", config.ffmpeg);
  if (config.ffprobe) args.push("--ffprobe", config.ffprobe);
  const r = await runEngineOnce(args, 90_000);
  const result = r.events.filter((e) => e.type === "result").pop();
  const error = r.events.find((e) => e.type === "error");
  if (!result) {
    throw new Error(String(error?.msg ?? (r.timedOut ? "ofs doctor timed out" : `ofs doctor exited with ${r.code}: ${r.stderr.slice(-3).join(" | ")}`)));
  }
  const cache: DoctorCache = { ...result, cached_at: Date.now() };
  delete cache.type;
  doctorCache = cache;
  try {
    ensureDataDirs();
    writeFileSync(`${config.doctorCachePath}.tmp`, JSON.stringify(cache, null, 2));
    renameSync(`${config.doctorCachePath}.tmp`, config.doctorCachePath);
  } catch {
    /* cache is best effort */
  }
  return cache;
}

export async function getDoctor(refresh: boolean): Promise<Record<string, unknown>> {
  const found = engineFound();
  const cached = loadDoctorCache();
  if (found && (refresh || !cached)) {
    try {
      doctorRunning ??= runDoctor().finally(() => {
        doctorRunning = null;
      });
      const fresh = await doctorRunning;
      return { ...fresh, engine_found: true, stale: false };
    } catch (e) {
      return { ...(cached ?? { command: "doctor" }), engine_found: true, stale: !!cached, error: (e as Error).message };
    }
  }
  if (cached) return { ...cached, engine_found: found, stale: !found };
  return { command: "doctor", engine_found: false, cached_at: null, error: ENGINE_MISSING_MSG() };
}
