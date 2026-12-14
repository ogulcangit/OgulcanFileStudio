import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Hw, RemoveMode, Settings, VideoCodec } from "./types.ts";
import { HttpError } from "./http.ts";

export const VERSION = "0.1.0";
export const REPO_ROOT = resolve(import.meta.dir, "..", "..");
export const IS_WINDOWS = process.platform === "win32";

type FileConfig = {
  port?: number;
  dataDir?: string;
  engineBin?: string;
  ffmpeg?: string;
  ffprobe?: string;
};

function loadFileConfig(): FileConfig {
  const file = process.env.OFS_CONFIG
    ? resolve(process.env.OFS_CONFIG)
    : join(REPO_ROOT, "ofs.config.json");
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return parsed as FileConfig;
  } catch (err) {
    console.warn(`[config] ignoring ${file}: ${(err as Error).message}`);
    return {};
  }
}

const fileConfig = loadFileConfig();

/** `--engine <path>` / `--port <n>` command-line overrides (handy for dev launch configs). */
function argValue(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}
if (argValue("--engine")) process.env.OFS_ENGINE = argValue("--engine");
if (argValue("--port")) process.env.OFS_PORT = argValue("--port");
const defaultEngine = join(REPO_ROOT, "engine", "target", "release", IS_WINDOWS ? "ofs.exe" : "ofs");
const envPort = process.env.OFS_PORT ? Number(process.env.OFS_PORT) : undefined;
const dataDir = resolve(REPO_ROOT, process.env.OFS_DATA_DIR ?? fileConfig.dataDir ?? "data");

export const config = {
  host: "127.0.0.1",
  port: envPort && Number.isFinite(envPort) ? envPort : typeof fileConfig.port === "number" ? fileConfig.port : 9540,
  dataDir,
  dbPath: join(dataDir, "ofs.db"),
  thumbsDir: join(dataDir, "thumbs"),
  logsDir: join(dataDir, "logs"),
  settingsPath: join(dataDir, "settings.json"),
  doctorCachePath: join(dataDir, "doctor.json"),
  engineBin: resolve(REPO_ROOT, process.env.OFS_ENGINE ?? fileConfig.engineBin ?? defaultEngine),
  ffmpeg: typeof fileConfig.ffmpeg === "string" && fileConfig.ffmpeg ? fileConfig.ffmpeg : null,
  ffprobe: typeof fileConfig.ffprobe === "string" && fileConfig.ffprobe ? fileConfig.ffprobe : null,
  webDist: join(REPO_ROOT, "web", "dist"),
};

export function ensureDataDirs() {
  for (const dir of [config.dataDir, config.thumbsDir, config.logsDir]) {
    mkdirSync(dir, { recursive: true });
  }
}

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS: Settings = {
  preferPaths: [],
  avoidPaths: [],
  imageThreshold: 8,
  videoThreshold: 10,
  threads: 0,
  videoJobs: 2,
  hw: "auto",
  videoCodec: "hevc",
  removeMode: "quarantine",
  sniff: false,
  excludes: ["**/node_modules/**", "**/.git/**"],
};

const HW: Hw[] = ["auto", "nvenc", "qsv", "amf", "cpu"];
const CODECS: VideoCodec[] = ["hevc", "av1"];
const MODES: RemoveMode[] = ["quarantine", "recycle", "delete"];

function strList(v: unknown, field: string, errors: string[]): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    errors.push(`${field} must be an array of strings`);
    return undefined;
  }
  const out: string[] = [];
  for (const raw of v as string[]) {
    const s = raw.trim();
    if (!s || s.includes("\0") || s.length > 4096) continue;
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > 500) errors.push(`${field}: at most 500 entries`);
  return out;
}

function intIn(v: unknown, field: string, min: number, max: number, errors: string[]): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    errors.push(`${field} must be an integer between ${min} and ${max}`);
    return undefined;
  }
  return v;
}

function oneOf<T extends string>(v: unknown, field: string, allowed: T[], errors: string[]): T | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    errors.push(`${field} must be one of ${allowed.join(", ")}`);
    return undefined;
  }
  return v as T;
}

/** Merge a (partial) settings object onto `base`. Throws HttpError(400) on invalid fields when strict. */
export function mergeSettings(base: Settings, input: unknown, strict: boolean): Settings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    if (strict) throw new HttpError(400, "settings must be a JSON object");
    return { ...base };
  }
  const i = input as Record<string, unknown>;
  const errors: string[] = [];
  const next: Settings = { ...base };
  const set = <K extends keyof Settings>(k: K, v: Settings[K] | undefined) => {
    if (v !== undefined) next[k] = v;
  };
  set("preferPaths", strList(i.preferPaths, "preferPaths", errors));
  set("avoidPaths", strList(i.avoidPaths, "avoidPaths", errors));
  set("excludes", strList(i.excludes, "excludes", errors));
  set("imageThreshold", intIn(i.imageThreshold, "imageThreshold", 0, 64, errors));
  set("videoThreshold", intIn(i.videoThreshold, "videoThreshold", 0, 64, errors));
  set("threads", intIn(i.threads, "threads", 0, 1024, errors));
  set("videoJobs", intIn(i.videoJobs, "videoJobs", 1, 32, errors));
  set("hw", oneOf(i.hw, "hw", HW, errors));
  set("videoCodec", oneOf(i.videoCodec, "videoCodec", CODECS, errors));
  set("removeMode", oneOf(i.removeMode, "removeMode", MODES, errors));
  if (i.sniff !== undefined) {
    if (typeof i.sniff !== "boolean") errors.push("sniff must be a boolean");
    else next.sniff = i.sniff;
  }
  if (errors.length && strict) throw new HttpError(400, errors.join("; "));
  return next;
}

let cachedSettings: Settings | null = null;

export function getSettings(): Settings {
  if (cachedSettings) return cachedSettings;
  let loaded: Settings = { ...DEFAULT_SETTINGS };
  if (existsSync(config.settingsPath)) {
    try {
      loaded = mergeSettings(DEFAULT_SETTINGS, JSON.parse(readFileSync(config.settingsPath, "utf8")), false);
    } catch (err) {
      console.warn(`[settings] could not read ${config.settingsPath}: ${(err as Error).message}`);
    }
  }
  cachedSettings = loaded;
  return loaded;
}

export function saveSettings(next: Settings): Settings {
  ensureDataDirs();
  const tmp = `${config.settingsPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  renameSync(tmp, config.settingsPath);
  cachedSettings = next;
  return next;
}
