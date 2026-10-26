#!/usr/bin/env bun
/**
 * bun run seed:fake [--force]
 *
 * Creates data/ofs.db with the docs/CONTRACT.md §3 schema and realistic fake data so the
 * server + UI can be developed before the Rust engine exists:
 *   - 6 roots (4 fake drive folders, 2 real folders under data/demo-media/ with generated media)
 *   - ~2,000 files, ~155 duplicate groups (exact / similar / burst, images + videos)
 *   - issues (error / empty / tiny / blurry), quarantine actions, compress results, job history
 *   - generated PNG thumbnails in data/thumbs/ (some members deliberately without thumbs)
 *   - real PNG/BMP images and (if ffmpeg is on PATH) small MP4/MOV/MKV clips in data/demo-media/
 *
 * Refuses to overwrite a database that was not created by this script unless --force is given.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { deflateSync } from "node:zlib";

const REPO = resolve(import.meta.dir, "..", "..");
const FORCE = process.argv.includes("--force");
const DATA = resolve(REPO, process.env.OFS_DATA_DIR ?? "data");
const DB_PATH = join(DATA, "ofs.db");
const THUMBS = join(DATA, "thumbs");
const DEMO = join(DATA, "demo-media"); // real generated media (testdata/ belongs to the engine fixtures)
const NOW = Date.now();
const HOST_PATH: typeof win32 = process.platform === "win32" ? win32 : (posix as typeof win32);
const DAY = 86_400_000;

// ------------------------------------------------------------------ schema (CONTRACT.md §3, verbatim)

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);       -- schema_version, last_scan_at, scan_gen

CREATE TABLE roots (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
  added_at INTEGER NOT NULL, last_scan_at INTEGER,
  file_count INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE, root_id INTEGER, dir TEXT NOT NULL, name TEXT NOT NULL,
  ext TEXT NOT NULL,                 -- lowercase, no dot
  kind TEXT NOT NULL,                -- 'image' | 'video'
  format TEXT NOT NULL,              -- jpeg png gif webp heic avif jxl tiff bmp raw psd jp2 ... | mp4 mov mkv avi wmv ...
  is_raw INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL,          -- bytes, unix ms
  scan_gen INTEGER NOT NULL,
  partial_hash TEXT, full_hash TEXT,                       -- hex
  analyzed INTEGER NOT NULL DEFAULT 0,                     -- analysis version (0 = not yet)
  width INTEGER, height INTEGER,                           -- display orientation applied
  duration REAL, fps REAL, bitrate INTEGER,                -- video (bitrate = bits/s)
  vcodec TEXT, acodec TEXT, pix_fmt TEXT, bit_depth INTEGER, hdr INTEGER,
  taken_at INTEGER,                                        -- unix ms (EXIF DateTimeOriginal / creation_time)
  camera TEXT, has_gps INTEGER, has_exif INTEGER, orientation INTEGER,
  jpeg_quality INTEGER,                                    -- estimated 1..100 from quant tables
  sharpness REAL,                                          -- Laplacian variance at normalized size
  phash TEXT, dhash TEXT, vhash TEXT,                      -- hex; vhash = 5 frame pHashes concatenated
  quality REAL,                                            -- absolute quality score 0..100
  thumb TEXT,                                              -- path relative to thumbs dir
  error TEXT,                                              -- unreadable/corrupt -> Issues
  decision TEXT,                                           -- user override: NULL (auto) | 'keep' | 'remove'
  ofs_optimized INTEGER NOT NULL DEFAULT 0
);
-- indexes on size, full_hash, dir, kind

CREATE TABLE groups (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,               -- 'exact' (byte-identical) | 'similar' (same picture/video, different file) | 'burst' (similar shots, kept by default)
  media TEXT NOT NULL,              -- 'image' | 'video'
  member_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL,
  reclaim_bytes INTEGER NOT NULL,   -- bytes freed by current effective actions
  keeper_id INTEGER NOT NULL,       -- auto-chosen best file
  confidence REAL NOT NULL,         -- 0..1
  status TEXT NOT NULL DEFAULT 'pending'   -- 'pending' | 'applied' | 'ignored'
);
CREATE TABLE group_members (
  group_id INTEGER NOT NULL, file_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,            -- 0 = best
  score REAL NOT NULL,              -- relative score inside group, 0..100 (keeper = 100)
  distance INTEGER NOT NULL DEFAULT 0,   -- perceptual distance to keeper (0 for exact copies)
  exact_of_keeper INTEGER NOT NULL DEFAULT 0,
  auto_action TEXT NOT NULL,        -- 'keep' | 'remove'
  reasons TEXT NOT NULL,            -- JSON array of short human strings
  PRIMARY KEY (group_id, file_id)
);
-- effective action of a member = COALESCE(files.decision, group_members.auto_action)

CREATE TABLE actions (               -- removal log / quarantine index
  id INTEGER PRIMARY KEY, batch TEXT NOT NULL,
  op TEXT NOT NULL,                 -- 'quarantine' | 'recycle' | 'delete' | 'compress-backup'
  src_path TEXT NOT NULL, dst_path TEXT, size INTEGER NOT NULL,
  group_id INTEGER, at INTEGER NOT NULL,
  state TEXT NOT NULL,              -- 'quarantined' | 'recycled' | 'deleted' | 'restored' | 'purged' | 'failed'
  error TEXT
);

CREATE TABLE compress_results (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, out_path TEXT,
  kind TEXT NOT NULL, status TEXT NOT NULL,      -- 'done' | 'skipped' | 'failed'
  reason TEXT, src_size INTEGER NOT NULL, src_mtime INTEGER NOT NULL,
  new_size INTEGER, new_mtime INTEGER,
  metric TEXT, score REAL, setting TEXT, elapsed_ms INTEGER,
  run_id TEXT, at INTEGER NOT NULL
);

CREATE TABLE jobs (                  -- written by the server only
  id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,  -- queued|running|done|failed|cancelled
  args TEXT NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  last_event TEXT, summary TEXT, error TEXT
);
`;

const INDEXES = `
CREATE INDEX idx_files_size ON files(size);
CREATE INDEX idx_files_full_hash ON files(full_hash);
CREATE INDEX idx_files_dir ON files(dir);
CREATE INDEX idx_files_kind ON files(kind);
`;

// ------------------------------------------------------------------ deterministic random

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261025);
const ri = (a: number, b: number) => Math.floor(rnd() * (b - a + 1)) + a;
const rf = (a: number, b: number) => rnd() * (b - a) + a;
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
const chance = (p: number) => rnd() < p;
const hex = (n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(rnd() * 16)]).join("");
const pad = (n: number, w: number) => String(n).padStart(w, "0");
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

// ------------------------------------------------------------------ tiny image encoders + scene renderer

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function encodePng(w: number, h: number, rgb: Uint8Array): Uint8Array {
  const stride = w * 3;
  const raw = new Uint8Array((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (stride + 1);
    raw[o] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const cur = rgb[y * stride + x]!;
      const left = x >= 3 ? rgb[y * stride + x - 3]! : 0;
      raw[o + 1 + x] = (cur - left) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw, { level: 6 }))),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function encodeBmp(w: number, h: number, rgb: Uint8Array): Uint8Array {
  const row = (w * 3 + 3) & ~3;
  const size = 54 + row * h;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  dv.setUint32(2, size, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, w, true);
  dv.setInt32(22, h, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 24, true);
  dv.setUint32(34, row * h, true);
  for (let y = 0; y < h; y++) {
    const dst = 54 + (h - 1 - y) * row;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 3;
      out[dst + x * 3] = rgb[s + 2]!;
      out[dst + x * 3 + 1] = rgb[s + 1]!;
      out[dst + x * 3 + 2] = rgb[s]!;
    }
  }
  return out;
}

type RGB = [number, number, number];
function hsl(h: number, s: number, l: number): RGB {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

/** Procedural "photo": landscape, sea or city skyline. `variant` nudges it (burst frames). */
function renderScene(w: number, h: number, seed: number, variant = 0): Uint8Array {
  const r = mulberry32(seed * 7919 + 13);
  const type = seed % 3;
  const hue = r() * 360;
  const skyTop = hsl(hue, 0.5, 0.16 + r() * 0.12);
  const skyBot = hsl(hue + 25 + r() * 30, 0.55, 0.55 + r() * 0.2);
  const sun = hsl(hue + 40, 0.9, 0.8);
  const far = hsl(hue + 170 + r() * 40, 0.22, 0.32);
  const near = hsl(hue + 190 + r() * 40, 0.28, 0.14);
  const sx = 0.2 + r() * 0.6 + variant * 0.03;
  const sy = 0.22 + r() * 0.2 + variant * 0.01;
  const sr = 0.05 + r() * 0.05;
  const fp = [r() * 6, r() * 6, r() * 6];
  const np = [r() * 6, r() * 6, r() * 6];
  const farR = new Float32Array(w);
  const nearR = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const u = x / w;
    farR[x] = 0.55 + 0.06 * Math.sin(u * 5 + fp[0]!) + 0.03 * Math.sin(u * 13 + fp[1]!) + 0.012 * Math.sin(u * 37 + fp[2]!);
    nearR[x] = 0.72 + 0.05 * Math.sin(u * 4 + np[0]!) + 0.022 * Math.sin(u * 17 + np[1]!) + 0.01 * Math.sin(u * 47 + np[2]!);
  }
  const nb = 26;
  const bh = Array.from({ length: nb }, () => r());
  const lit = Array.from({ length: nb * 64 }, () => r());
  const aspect = w / h;
  const bright = 1 + ((variant % 3) - 1) * 0.05;
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    const t = Math.min(1, v / 0.75);
    for (let x = 0; x < w; x++) {
      const u = x / w;
      let cr = skyTop[0] + (skyBot[0] - skyTop[0]) * t;
      let cg = skyTop[1] + (skyBot[1] - skyTop[1]) * t;
      let cb = skyTop[2] + (skyBot[2] - skyTop[2]) * t;
      const dx = (u - sx) * aspect;
      const dy = v - sy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < sr) [cr, cg, cb] = sun;
      else {
        const g = Math.max(0, 1 - d / (sr * 4));
        cr += sun[0] * g * g * 0.45;
        cg += sun[1] * g * g * 0.45;
        cb += sun[2] * g * g * 0.45;
      }
      if (type === 0) {
        if (v > farR[x]!) {
          const k = 1 - (v - farR[x]!) * 0.6;
          [cr, cg, cb] = [far[0] * k, far[1] * k, far[2] * k];
        }
        if (v > nearR[x]!) [cr, cg, cb] = near;
      } else if (type === 1) {
        if (v > 0.6) {
          const k = (v - 0.6) / 0.4;
          cr = skyBot[0] * 0.55 * (1 - k) + skyTop[0] * 0.7 * k;
          cg = skyBot[1] * 0.55 * (1 - k) + skyTop[1] * 0.7 * k;
          cb = skyBot[2] * 0.65 * (1 - k) + skyTop[2] * 0.9 * k;
          const spread = sr * 1.6 * (1 + k * 3);
          if (Math.abs(u - sx) * aspect < spread && Math.sin(v * 140 + Math.sin(u * 30) * 2) > 0.2) {
            cr = cr * 0.4 + sun[0] * 0.6;
            cg = cg * 0.4 + sun[1] * 0.6;
            cb = cb * 0.4 + sun[2] * 0.6;
          }
        }
      } else {
        const bi = Math.min(nb - 1, Math.floor(u * nb));
        const top = 0.42 + bh[bi]! * 0.3;
        if (v > top) {
          [cr, cg, cb] = [near[0] * 1.3, near[1] * 1.3, near[2] * 1.4];
          const wx = Math.floor(u * nb * 6) % 6;
          const wy = Math.floor(v * 70);
          if (wx >= 1 && wx <= 3 && wy % 2 === 0 && lit[(bi * 64 + wy) % lit.length]! > 0.55) {
            [cr, cg, cb] = [255, 205, 120];
          }
        }
        if (v > 0.92) [cr, cg, cb] = [near[0] * 0.7, near[1] * 0.7, near[2] * 0.7];
      }
      const vig = 1 - 0.55 * ((u - 0.5) ** 2 + (v - 0.5) ** 2);
      const o = (y * w + x) * 3;
      out[o] = Math.max(0, Math.min(255, cr * vig * bright));
      out[o + 1] = Math.max(0, Math.min(255, cg * vig * bright));
      out[o + 2] = Math.max(0, Math.min(255, cb * vig * bright));
    }
  }
  return out;
}

let thumbCount = 0;
const thumbMemo = new Map<string, string>();
/** Write data/thumbs/<xx>/<key>.png once and return its path relative to the thumbs dir. */
function thumb(seed: number, variant: number, aspect: "4:3" | "16:9" | "3:4"): string {
  const key = `s${seed}v${variant}-${aspect.replace(":", "x")}`;
  const memo = thumbMemo.get(key);
  if (memo) return memo;
  const [w, h] = aspect === "16:9" ? [320, 180] : aspect === "3:4" ? [192, 256] : [288, 216];
  const rel = `${pad(seed % 100, 2)}/${key}.png`;
  const full = join(THUMBS, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, encodePng(w, h, renderScene(w, h, seed, variant)));
  thumbMemo.set(key, rel);
  thumbCount++;
  return rel;
}

// ------------------------------------------------------------------ data model

type FileRec = {
  id: number; path: string; root_id: number; dir: string; name: string; ext: string; kind: "image" | "video";
  format: string; is_raw: number; size: number; mtime: number; scan_gen: number;
  partial_hash: string | null; full_hash: string | null; analyzed: number;
  width: number | null; height: number | null; duration: number | null; fps: number | null; bitrate: number | null;
  vcodec: string | null; acodec: string | null; pix_fmt: string | null; bit_depth: number | null; hdr: number | null;
  taken_at: number | null; camera: string | null; has_gps: number | null; has_exif: number | null; orientation: number | null;
  jpeg_quality: number | null; sharpness: number | null; phash: string | null; dhash: string | null; vhash: string | null;
  quality: number | null; thumb: string | null; error: string | null; decision: "keep" | "remove" | null; ofs_optimized: number;
};
type MemberRec = { file: FileRec; rank: number; score: number; distance: number; exact: number; auto: "keep" | "remove"; reasons: string[] };
type GroupRec = { id: number; kind: "exact" | "similar" | "burst"; media: "image" | "video"; members: MemberRec[]; confidence: number; status: "pending" | "applied" | "ignored" };

const files: FileRec[] = [];
const groups: GroupRec[] = [];
const usedPaths = new Set<string>();
let nextFileId = 1;

const FORMAT: Record<string, string> = {
  jpg: "jpeg", jpeg: "jpeg", heic: "heic", png: "png", webp: "webp", gif: "gif", tif: "tiff", tiff: "tiff", bmp: "bmp",
  avif: "avif", jxl: "jxl", cr2: "raw", cr3: "raw", arw: "raw", nef: "raw", dng: "raw", psd: "psd",
  mp4: "mp4", mov: "mov", mkv: "mkv", avi: "avi", wmv: "wmv", m4v: "mp4", "3gp": "3gp", mts: "mts",
};

function uniquePath(p: string, pathMod: typeof win32 = win32): string {
  if (!usedPaths.has(p.toLowerCase())) return p;
  const dir = pathMod.dirname(p);
  const ext = pathMod.extname(p);
  const base = pathMod.basename(p, ext);
  for (let i = 2; ; i++) {
    const c = pathMod.join(dir, `${base}_${i}${ext}`);
    if (!usedPaths.has(c.toLowerCase())) return c;
  }
}

function addFile(p: Partial<FileRec> & { path: string; root_id: number; kind: "image" | "video"; size: number }, pathMod: typeof win32 = win32): FileRec {
  const path = uniquePath(p.path, pathMod);
  usedPaths.add(path.toLowerCase());
  const name = pathMod.basename(path);
  const ext = pathMod.extname(name).slice(1).toLowerCase();
  const f: FileRec = {
    dir: pathMod.dirname(path), name, ext,
    format: FORMAT[ext] ?? ext, is_raw: FORMAT[ext] === "raw" ? 1 : 0,
    mtime: NOW - ri(5, 2400) * DAY, scan_gen: 3, partial_hash: hex(16), full_hash: hex(64), analyzed: 3,
    width: null, height: null, duration: null, fps: null, bitrate: null, vcodec: null, acodec: null, pix_fmt: null,
    bit_depth: null, hdr: null, taken_at: null, camera: null, has_gps: 0, has_exif: 0, orientation: 1,
    jpeg_quality: null, sharpness: null, phash: hex(16), dhash: hex(16), vhash: null, quality: null, thumb: null,
    error: null, decision: null, ofs_optimized: 0,
    ...p,
    id: nextFileId++,
    path,
  } as FileRec;
  f.name = name;
  f.ext = ext;
  f.dir = pathMod.dirname(path);
  if (f.kind === "video" && !p.vhash) f.vhash = hex(80);
  files.push(f);
  return f;
}

function addGroup(kind: GroupRec["kind"], media: GroupRec["media"], members: MemberRec[], confidence: number): GroupRec {
  const g: GroupRec = { id: groups.length + 1, kind, media, members, confidence: round(confidence, 3), status: "pending" };
  groups.push(g);
  return g;
}

function imageQuality(w: number, h: number, jq: number | null, sharp: number, raw = false): number {
  const mp = (w * h) / 1e6;
  let q = 38 + Math.log2(Math.max(0.05, mp)) * 9 + (jq ? (jq - 75) * 0.45 : 6) + Math.log10(Math.max(10, sharp)) * 6;
  if (raw) q += 6;
  return round(Math.max(5, Math.min(99.5, q)), 1);
}
function videoQuality(w: number, h: number, bitrate: number, codec: string): number {
  const px = w * h;
  const bpp = bitrate / (px * 30);
  const eff = codec === "hevc" || codec === "av1" ? 1.6 : 1;
  const q = 40 + Math.log2(px / 307200) * 8 + Math.log2(Math.max(0.005, bpp * eff) * 100) * 5;
  return round(Math.max(5, Math.min(99, q)), 1);
}

// ------------------------------------------------------------------ roots

const realCamera = join(DEMO, "Camera");
const realVideos = join(DEMO, "Videos");
const ROOTS = [
  { id: 1, path: "D:\\Photos" },
  { id: 2, path: "E:\\Backup\\Phone" },
  { id: 3, path: "D:\\Downloads" },
  { id: 4, path: "F:\\Videos" },
  { id: 5, path: realCamera },
  { id: 6, path: realVideos },
];

// ------------------------------------------------------------------ fake photo library

const EVENTS = [
  "2018-08 Iceland", "2019-07 Italy", "2019-12 Christmas", "2020-05 Garden", "2021-03 Berlin",
  "2021-09 Wedding Ayse & Mert", "2022-06 Cappadocia", "2022-11 Birthday", "2023-04 Japan", "2023-08 Bodrum",
  "2024-02 Ski Trip", "2024-06 Lisbon", "2025-01 New Year", "2025-07 Norway", "2026-04 Istanbul",
];
type Cam = { name: string; w: number; h: number; ext: string; bpp: number; style: "iphone" | "samsung" | "canon" | "sony" | "pixel" | "dji" };
const CAMS: Cam[] = [
  { name: "Apple iPhone 13 Pro", w: 4032, h: 3024, ext: "HEIC", bpp: 0.18, style: "iphone" },
  { name: "Apple iPhone 15 Pro", w: 5712, h: 4284, ext: "HEIC", bpp: 0.14, style: "iphone" },
  { name: "Samsung SM-G991B", w: 4000, h: 3000, ext: "jpg", bpp: 0.33, style: "samsung" },
  { name: "Canon EOS R6", w: 5472, h: 3648, ext: "JPG", bpp: 0.42, style: "canon" },
  { name: "Sony ILCE-7M3", w: 6000, h: 4000, ext: "JPG", bpp: 0.4, style: "sony" },
  { name: "Google Pixel 7", w: 4080, h: 3072, ext: "jpg", bpp: 0.3, style: "pixel" },
  { name: "DJI FC3582", w: 4032, h: 3024, ext: "JPG", bpp: 0.36, style: "dji" },
];

let counter = 1000;
function camName(cam: Cam, taken: number): string {
  const d = new Date(taken);
  const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}`;
  const hms = `${pad(d.getUTCHours(), 2)}${pad(d.getUTCMinutes(), 2)}${pad(d.getUTCSeconds(), 2)}`;
  counter += ri(1, 7);
  const n = pad(counter % 10000, 4);
  switch (cam.style) {
    case "iphone": return `IMG_${n}.${cam.ext}`;
    case "samsung": return `${ymd}_${hms}.${cam.ext}`;
    case "pixel": return `PXL_${ymd}_${hms}${pad(ri(0, 999), 3)}.${cam.ext}`;
    case "canon": return `IMG_${n}.${cam.ext}`;
    case "sony": return `DSC0${n}.${cam.ext}`;
    case "dji": return `DJI_${n}.${cam.ext}`;
  }
}

type Pic = { seed: number; cam: Cam; w: number; h: number; taken: number; event: string; year: string; name: string; sharp: number; gps: boolean; portrait: boolean };
let seedCounter = 1;
function newPic(): Pic {
  const cam = pick(CAMS);
  const event = pick(EVENTS);
  const year = event.slice(0, 4);
  const month = Number(event.slice(5, 7));
  const taken = Date.UTC(Number(year), month - 1, ri(1, 27), ri(7, 21), ri(0, 59), ri(0, 59));
  const portrait = chance(0.18);
  return {
    seed: seedCounter++, cam, w: portrait ? cam.h : cam.w, h: portrait ? cam.w : cam.h, taken, event, year,
    name: camName(cam, taken), sharp: rf(160, 900), gps: cam.style !== "canon" && cam.style !== "sony" ? chance(0.8) : false, portrait,
  };
}

function imgSize(w: number, h: number, bpp: number) {
  return Math.round(w * h * bpp * rf(0.85, 1.15));
}
function picAspect(p: { portrait: boolean }) {
  return p.portrait ? ("3:4" as const) : ("4:3" as const);
}

function picFile(p: Pic, root: number, path: string, o: Partial<FileRec> = {}): FileRec {
  const ext = path.split(".").pop()!.toLowerCase();
  const jq = ext === "jpg" || ext === "jpeg" ? ri(88, 96) : null;
  const w = o.width ?? p.w;
  const h = o.height ?? p.h;
  const sharp = o.sharpness ?? p.sharp;
  return addFile({
    path, root_id: root, kind: "image", size: o.size ?? imgSize(w, h, p.cam.bpp), width: w, height: h,
    taken_at: p.taken, camera: p.cam.name, has_exif: 1, has_gps: p.gps ? 1 : 0, jpeg_quality: jq,
    sharpness: round(sharp, 1), mtime: p.taken + ri(0, 3) * DAY, quality: imageQuality(w, h, o.jpeg_quality ?? jq, sharp),
    orientation: p.portrait ? 6 : 1, ...o,
  });
}

const photosDir = (p: Pic) => `D:\\Photos\\${p.year}\\${p.event}`;
const phoneDir = () => `E:\\Backup\\Phone\\DCIM\\Camera`;
const waDir = () => `E:\\Backup\\Phone\\WhatsApp\\Media\\WhatsApp Images`;
const takeoutDir = (p: Pic) => `D:\\Downloads\\Takeout\\Google Photos\\Photos from ${p.year}`;

function waName(taken: number, video = false) {
  const d = new Date(taken + ri(0, 3) * DAY);
  return `${video ? "VID" : "IMG"}-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}-WA${pad(ri(1, 120), 4)}.${video ? "mp4" : "jpg"}`;
}

function withThumb(f: FileRec, seed: number, variant: number, aspect: "4:3" | "16:9" | "3:4", missingChance = 0.08) {
  if (!chance(missingChance)) f.thumb = thumb(seed, variant, aspect);
  return f;
}

// exact image groups
function exactImageGroup() {
  const p = newPic();
  const copies: { path: string; root: number; why: string[] }[] = [];
  const hasOrig = chance(0.85);
  if (hasOrig) copies.push({ path: `${photosDir(p)}\\${p.name}`, root: 1, why: [] });
  const opts = [
    { path: `${phoneDir()}\\${p.name}`, root: 2, why: ["phone backup copy"] },
    { path: `D:\\Downloads\\${p.name.replace(/(\.[^.]+)$/, " (1)$1")}`, root: 3, why: ["in avoided folder D:\\Downloads", 'copy-style name "(1)"'] },
    { path: `${takeoutDir(p)}\\${p.name}`, root: 3, why: ["in avoided folder D:\\Downloads", "Google Takeout export"] },
    { path: `${photosDir(p)}\\Copy of ${p.name}`, root: 1, why: ['copy-style name "Copy of"'] },
  ];
  const n = ri(hasOrig ? 1 : 2, 3);
  const chosen = [...opts].sort(() => rnd() - 0.5).slice(0, n);
  // without the original, prefer the copy outside the avoided folder as keeper
  if (!hasOrig) chosen.sort((a, b) => (a.root === 3 ? 1 : 0) - (b.root === 3 ? 1 : 0));
  copies.push(...chosen);
  const hash = hex(64);
  const th = thumb(p.seed, 0, picAspect(p));
  let base: FileRec | null = null;
  const members: MemberRec[] = copies.map((c, i) => {
    const mtime = p.taken + (i ? ri(30, 900) * DAY : DAY);
    const f: FileRec = base
      ? addFile({ ...base, path: c.path, root_id: c.root, mtime, thumb: null, decision: null })
      : (base = picFile(p, c.root, c.path, { full_hash: hash, partial_hash: hash.slice(0, 16), mtime }));
    if (!chance(0.06)) f.thumb = th;
    const keeper = i === 0;
    return {
      file: f, rank: i, score: keeper ? 100 : round(rf(96, 99.5), 1), distance: 0, exact: keeper ? 0 : 1,
      auto: keeper ? "keep" : "remove",
      reasons: keeper
        ? hasOrig ? ["in preferred folder D:\\Photos", "original file name", "oldest copy"] : ["original file name", "oldest copy"]
        : ["byte-identical copy of keeper", ...c.why, "newer modification time"].slice(0, 3),
    };
  });
  return addGroup("exact", "image", members, 1);
}

// similar image groups
function similarImageGroup() {
  const p = newPic();
  const orig = withThumb(picFile(p, 1, `${photosDir(p)}\\${p.name}`), p.seed, 0, picAspect(p));
  const members: MemberRec[] = [{ file: orig, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["highest resolution", "highest quality score", p.gps ? "original EXIF + GPS" : "original EXIF"] }];
  const variants = ["whatsapp", "resized", "edited", "takeout-small"].sort(() => rnd() - 0.5).slice(0, ri(1, 3));
  const conf = rf(0.78, 0.99);
  for (const v of variants) {
    let f: FileRec;
    let reasons: string[];
    let dist: number;
    let auto: "keep" | "remove" = "remove";
    if (v === "whatsapp") {
      const [w, h] = p.portrait ? [1200, 1600] : [1600, 1200];
      f = picFile(p, 2, `${waDir()}\\${waName(p.taken)}`, { width: w, height: h, jpeg_quality: ri(66, 74), has_exif: 0, has_gps: 0, camera: null, size: imgSize(w, h, 0.12), sharpness: p.sharp * 0.7 });
      reasons = [`lower resolution ${w}×${h} vs ${p.w}×${p.h}`, `recompressed (JPEG q≈${f.jpeg_quality})`, "EXIF metadata stripped"];
      dist = ri(2, 6);
    } else if (v === "resized") {
      const [w, h] = p.portrait ? [1536, 2048] : [2048, 1536];
      f = picFile(p, 1, `${photosDir(p)}\\Web\\${p.name.replace(/\.[^.]+$/, "")}_web.jpg`, { width: w, height: h, jpeg_quality: ri(78, 84), size: imgSize(w, h, 0.2), sharpness: p.sharp * 0.85 });
      reasons = [`lower resolution ${w}×${h} vs ${p.w}×${p.h}`, `recompressed (JPEG q≈${f.jpeg_quality})`];
      dist = ri(1, 4);
    } else if (v === "edited") {
      f = picFile(p, 1, `${photosDir(p)}\\Edited\\${p.name.replace(/\.[^.]+$/, "")}-edit.jpg`, { jpeg_quality: ri(85, 92), size: imgSize(p.w, p.h, 0.3) });
      dist = ri(4, 8);
      reasons = [`edited version (distance ${dist})`, "kept for review"];
      auto = "keep";
    } else {
      const [w, h] = p.portrait ? [1440, 1920] : [1920, 1440];
      f = picFile(p, 3, `${takeoutDir(p)}\\${p.name.replace(/\.[^.]+$/, "")}.jpg`, { width: w, height: h, jpeg_quality: ri(80, 86), size: imgSize(w, h, 0.22), has_gps: 0 });
      reasons = [`lower resolution ${w}×${h} vs ${p.w}×${p.h}`, "in avoided folder D:\\Downloads", "GPS removed"];
      dist = ri(1, 5);
    }
    if (conf < 0.84 && auto === "remove") {
      auto = "keep";
      reasons = ["low confidence — review", ...reasons].slice(0, 3);
    }
    withThumb(f, p.seed, 0, picAspect(p));
    members.push({ file: f, rank: members.length, score: round(Math.min(99, (f.quality! / orig.quality!) * 100), 1), distance: dist, exact: 0, auto, reasons });
  }
  members.sort((a, b) => b.score - a.score || a.rank - b.rank).forEach((m, i) => (m.rank = i));
  return addGroup("similar", "image", members, conf);
}

// burst groups
function burstImageGroup() {
  const p = newPic();
  const n = ri(3, 6);
  const frames: FileRec[] = [];
  for (let i = 0; i < n; i++) {
    const t = p.taken + i * ri(250, 900);
    const sharp = i === 0 ? p.sharp : p.sharp * rf(0.35, 1.05);
    const name = p.cam.style === "iphone" ? `IMG_${pad((counter += 1) % 10000, 4)}.HEIC` : camName(p.cam, t);
    const f = picFile(p, chance(0.7) ? 1 : 2, chance(0.7) ? `${photosDir(p)}\\${name}` : `${phoneDir()}\\${name}`, { taken_at: t, sharpness: sharp, phash: hex(16) });
    withThumb(f, p.seed, i, picAspect(p), 0.05);
    frames.push(f);
  }
  const sorted = [...frames].sort((a, b) => b.quality! - a.quality!);
  const best = sorted[0]!;
  const members: MemberRec[] = sorted.map((f, i) => ({
    file: f, rank: i, score: round((f.quality! / best.quality!) * 100, 1), distance: i === 0 ? 0 : ri(3, 10), exact: 0, auto: "keep",
    reasons: i === 0
      ? ["sharpest frame of burst", "best exposure"]
      : [`burst frame ${((f.taken_at! - frames[0]!.taken_at!) / 1000).toFixed(1)} s from first`, `softer: sharpness ${Math.round(f.sharpness!)} vs ${Math.round(best.sharpness!)}`],
  }));
  return addGroup("burst", "image", members, rf(0.6, 0.93));
}

// videos
type VidPic = { seed: number; w: number; h: number; dur: number; fps: number; codec: string; cam: string; taken: number; name: string; event: string; year: string };
function newVid(): VidPic {
  const src = pick([
    { cam: "Apple iPhone 13 Pro", w: 3840, h: 2160, codec: "hevc", fps: 30 },
    { cam: "Apple iPhone 15 Pro", w: 3840, h: 2160, codec: "hevc", fps: 60 },
    { cam: "DJI FC3582", w: 3840, h: 2160, codec: "h264", fps: 30 },
    { cam: "GoPro HERO11 Black", w: 2704, h: 1520, codec: "hevc", fps: 60 },
    { cam: "Samsung SM-G991B", w: 1920, h: 1080, codec: "h264", fps: 30 },
  ]);
  const event = pick(EVENTS);
  const year = event.slice(0, 4);
  const taken = Date.UTC(Number(year), Number(event.slice(5, 7)) - 1, ri(1, 27), ri(8, 21), ri(0, 59));
  const n = pad((counter += ri(1, 5)) % 10000, 4);
  const name = src.cam.startsWith("Apple") ? `IMG_${n}.MOV` : src.cam.startsWith("DJI") ? `DJI_${n}.MP4` : src.cam.startsWith("GoPro") ? `GX01${n}.MP4` : `VID_${new Date(taken).toISOString().slice(0, 10).replace(/-/g, "")}_${n}.mp4`;
  return { seed: seedCounter++, w: src.w, h: src.h, dur: round(rf(6, 240), 2), fps: src.fps, codec: src.codec, cam: src.cam, taken, name, event, year };
}
function vidFile(v: VidPic, root: number, path: string, o: { w?: number; h?: number; codec?: string; mbps?: number; size?: number; hash?: string } & Partial<FileRec> = {}): FileRec {
  const w = o.w ?? v.w;
  const h = o.h ?? v.h;
  const codec = o.codec ?? v.codec;
  const mbps = o.mbps ?? (w >= 3840 ? (codec === "hevc" ? 45 : 90) : w >= 2700 ? 60 : 16) * rf(0.85, 1.15);
  const bitrate = Math.round(mbps * 1e6);
  const size = o.size ?? Math.round((bitrate * v.dur) / 8);
  const { w: _w, h: _h, codec: _c, mbps: _m, hash, ...rest } = o;
  return addFile({
    path, root_id: root, kind: "video", size, width: w, height: h, duration: v.dur, fps: v.fps, bitrate,
    vcodec: codec, acodec: "aac", pix_fmt: codec === "hevc" && chance(0.3) ? "yuv420p10le" : "yuv420p",
    bit_depth: codec === "hevc" && chance(0.3) ? 10 : 8, hdr: 0, taken_at: v.taken, camera: v.cam, has_exif: 0,
    has_gps: v.cam.startsWith("Apple") || v.cam.startsWith("DJI") ? 1 : 0, mtime: v.taken + DAY,
    quality: videoQuality(w, h, bitrate, codec), full_hash: hash ?? hex(64), ...rest,
  });
}
const vidDir = (v: VidPic) => `F:\\Videos\\${v.year}\\${v.event}`;

function exactVideoGroup() {
  const v = newVid();
  const hash = hex(64);
  const vh = hex(80);
  const th = thumb(v.seed, 0, "16:9");
  const a = vidFile(v, 4, `${vidDir(v)}\\${v.name}`, { hash, vhash: vh, thumb: th });
  const b = addFile({ ...a, path: `${phoneDir()}\\${v.name}`, root_id: 2, mtime: a.mtime + ri(2, 60) * DAY });
  const members: MemberRec[] = [
    { file: a, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["in video library F:\\Videos", "original file name"] },
    { file: b, rank: 1, score: 98.5, distance: 0, exact: 1, auto: "remove", reasons: ["byte-identical copy of keeper", "phone backup copy"] },
  ];
  if (chance(0.3)) {
    const c = addFile({ ...a, path: `D:\\Downloads\\${v.name}`, root_id: 3, mtime: a.mtime + ri(60, 200) * DAY });
    members.push({ file: c, rank: 2, score: 97, distance: 0, exact: 1, auto: "remove", reasons: ["byte-identical copy of keeper", "in avoided folder D:\\Downloads"] });
  }
  return addGroup("exact", "video", members, 1);
}

function similarVideoGroup() {
  const v = newVid();
  const th = thumb(v.seed, 0, "16:9");
  const orig = vidFile(v, 4, `${vidDir(v)}\\${v.name}`, { thumb: th });
  const members: MemberRec[] = [{ file: orig, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["highest resolution", `${v.codec.toUpperCase()} original from camera`, "longest bitrate budget"] }];
  const variants = ["1080p", "whatsapp", "trimmed"].sort(() => rnd() - 0.5).slice(0, ri(1, 2));
  for (const kind of variants) {
    let f: FileRec;
    let reasons: string[];
    if (kind === "1080p") {
      f = vidFile(v, 4, `${vidDir(v)}\\Exports\\${v.name.replace(/\.[^.]+$/, "")}_1080p.mp4`, { w: 1920, h: 1080, codec: "h264", mbps: rf(8, 14), thumb: chance(0.9) ? th : null });
      reasons = [`lower resolution 1920×1080 vs ${v.w}×${v.h}`, "re-encoded H.264 export"];
    } else if (kind === "whatsapp") {
      f = vidFile(v, 2, `E:\\Backup\\Phone\\WhatsApp\\Media\\WhatsApp Video\\${waName(v.taken, true)}`, { w: 848, h: 480, codec: "h264", mbps: rf(1, 2), camera: null, has_gps: 0, thumb: chance(0.9) ? th : null });
      reasons = ["lower resolution 848×480", "messenger recompression (≈1.5 Mbit/s)", "metadata stripped"];
    } else {
      f = vidFile({ ...v, dur: round(v.dur * rf(0.5, 0.9), 2) }, 4, `${vidDir(v)}\\${v.name.replace(/\.[^.]+$/, "")}_trim.mp4`, { codec: "h264", mbps: rf(20, 35), thumb: chance(0.9) ? th : null });
      reasons = ["trimmed copy (shorter duration)", "re-encoded"];
    }
    members.push({ file: f, rank: members.length, score: round(Math.min(99, (f.quality! / orig.quality!) * 100), 1), distance: ri(2, 9), exact: 0, auto: "remove", reasons });
  }
  return addGroup("similar", "video", members, rf(0.82, 0.98));
}

function burstVideoGroup() {
  const v = newVid();
  const members: MemberRec[] = [];
  const n = ri(2, 3);
  for (let i = 0; i < n; i++) {
    const vv = { ...v, dur: round(rf(5, 40), 2), taken: v.taken + i * ri(20, 120) * 1000 };
    const name = v.name.replace(/(\d{4})(\.[^.]+)$/, (_, d: string, e: string) => `${pad((Number(d) + i) % 10000, 4)}${e}`);
    const f = vidFile(vv, 4, `${vidDir(v)}\\${name}`, { thumb: thumb(v.seed, i, "16:9") });
    members.push({ file: f, rank: i, score: i === 0 ? 100 : round(rf(80, 98), 1), distance: ri(4, 12), exact: 0, auto: "keep", reasons: i === 0 ? ["longest take", "best stability"] : [`another take ${i * 40} s later`, "similar framing"] });
  }
  return addGroup("burst", "video", members, rf(0.55, 0.8));
}

// ------------------------------------------------------------------ real media in data/demo-media/ (for /api/media + lightbox)

function writeReal(path: string, data: Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return statSync(path);
}

function realImage(root: number, path: string, seed: number, w: number, h: number, fmt: "png" | "bmp", variant = 0, opts: Partial<FileRec> = {}): FileRec {
  const rgb = renderScene(w, h, seed, variant);
  const st = writeReal(path, fmt === "png" ? encodePng(w, h, rgb) : encodeBmp(w, h, rgb));
  const sharp = opts.sharpness ?? rf(150, 600);
  const rel = thumb(seed, variant, w >= h ? "4:3" : "3:4");
  return addFile(
    {
      path, root_id: root, kind: "image", size: st.size, mtime: Math.floor(st.mtimeMs), width: w, height: h, sharpness: round(sharp, 1),
      quality: imageQuality(w, h, null, sharp), taken_at: NOW - 120 * DAY + seed * 60_000, camera: null, has_exif: 0, thumb: rel, ...opts,
    },
    HOST_PATH,
  );
}

function buildRealImages() {
  const lisbon = join(realCamera, "2024-06 Lisbon");
  // exact groups (copies in Exports / Backup)
  for (let k = 0; k < 4; k++) {
    const seed = 900 + k;
    const name = `IMG_${pad(101 + k, 4)}.png`;
    const a = realImage(5, join(lisbon, name), seed, 1024, 768, "png");
    const bPath = join(realCamera, "Exports", name.replace(".png", " (1).png"));
    mkdirSync(dirname(bPath), { recursive: true });
    copyFileSync(a.path, bPath);
    const b = addFile({ ...a, path: bPath, mtime: Math.floor(statSync(bPath).mtimeMs) }, HOST_PATH);
    const members: MemberRec[] = [
      { file: a, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["original file name", "oldest copy"] },
      { file: b, rank: 1, score: 99, distance: 0, exact: 1, auto: "remove", reasons: ["byte-identical copy of keeper", 'copy-style name "(1)"'] },
    ];
    if (k === 0) {
      const cPath = join(realCamera, "Backup", name);
      mkdirSync(dirname(cPath), { recursive: true });
      copyFileSync(a.path, cPath);
      const c = addFile({ ...a, path: cPath, mtime: Math.floor(statSync(cPath).mtimeMs) }, HOST_PATH);
      members.push({ file: c, rank: 2, score: 98.5, distance: 0, exact: 1, auto: "remove", reasons: ["byte-identical copy of keeper", "backup folder"] });
    }
    addGroup("exact", "image", members, 1);
  }
  // similar groups: full-size PNG vs smaller BMP / PNG
  for (let k = 0; k < 3; k++) {
    const seed = 910 + k;
    const name = `IMG_${pad(201 + k, 4)}`;
    const a = realImage(5, join(lisbon, `${name}.png`), seed, 1024, 768, "png");
    const small = k === 1
      ? realImage(5, join(realCamera, "Small", `${name}_small.png`), seed, 640, 480, "png")
      : realImage(5, join(realCamera, "Small", `${name}_small.bmp`), seed, 512, 384, "bmp");
    addGroup("similar", "image", [
      { file: a, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["highest resolution", "lossless original"] },
      { file: small, rank: 1, score: round((small.quality! / a.quality!) * 100, 1), distance: ri(1, 3), exact: 0, auto: "remove", reasons: [`lower resolution ${small.width}×${small.height} vs 1024×768`, small.ext === "bmp" ? "uncompressed BMP export" : "downscaled copy"] },
    ], 0.95);
  }
  // burst
  const burst: FileRec[] = [];
  for (let i = 0; i < 4; i++) {
    burst.push(realImage(5, join(realCamera, "Burst", `BURST_20240612_1015${pad(10 + i, 2)}_COVER.png`), 920, 1024, 768, "png", i, { sharpness: i === 1 ? 640 : rf(120, 380) }));
  }
  const bs = [...burst].sort((a, b) => b.sharpness! - a.sharpness!);
  addGroup("burst", "image", bs.map((f, i) => ({
    file: f, rank: i, score: round((f.quality! / bs[0]!.quality!) * 100, 1), distance: i ? ri(2, 6) : 0, exact: 0, auto: "keep" as const,
    reasons: i ? [`softer: sharpness ${Math.round(f.sharpness!)} vs ${Math.round(bs[0]!.sharpness!)}`] : ["sharpest frame of burst"],
  })), 0.82);
  // a portrait and some singles
  realImage(5, join(lisbon, "IMG_0301.png"), 930, 768, 1024, "png");
  for (let k = 0; k < 4; k++) realImage(5, join(lisbon, `IMG_${pad(302 + k, 4)}.png`), 931 + k, 1024, 768, "png");
  realImage(5, join(realCamera, "Small", "IMG_0400_tiny.png"), 940, 160, 120, "png");
}

function ffmpegAvailable(): boolean {
  try {
    const r = Bun.spawnSync(["ffmpeg", "-hide_banner", "-version"], { stdout: "ignore", stderr: "ignore" });
    return r.exitCode === 0;
  } catch {
    return false;
  }
}

function ff(args: string[]): boolean {
  const r = Bun.spawnSync(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args], { stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) console.warn(`  ffmpeg failed: ${new TextDecoder().decode(r.stderr).trim().split("\n").pop()}`);
  return r.exitCode === 0;
}

function realVideo(path: string, opts: { w: number; h: number; dur: number; codec: "h264" | "hevc"; src: string; crf: number }): FileRec | null {
  mkdirSync(dirname(path), { recursive: true });
  const venc = opts.codec === "hevc" ? ["-c:v", "libx265", "-tag:v", "hvc1", "-x265-params", "log-level=error"] : ["-c:v", "libx264"];
  const ok = ff([
    "-f", "lavfi", "-i", `${opts.src}=size=${opts.w}x${opts.h}:rate=30`, "-f", "lavfi", "-i", `sine=frequency=440:duration=${opts.dur}`,
    "-t", String(opts.dur), ...venc, "-preset", "veryfast", "-crf", String(opts.crf), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart", path,
  ]);
  if (!ok) return null;
  return registerVideo(path, opts);
}

function registerVideo(path: string, opts: { w: number; h: number; dur: number; codec: string }): FileRec {
  const st = statSync(path);
  const rel = `real/${path.replace(/[^A-Za-z0-9]+/g, "_").slice(-60)}.jpg`;
  const thumbFull = join(THUMBS, rel);
  mkdirSync(dirname(thumbFull), { recursive: true });
  const thumbOk = ff(["-ss", "1", "-i", path, "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "4", thumbFull]);
  if (thumbOk) thumbCount++;
  const bitrate = Math.round((st.size * 8) / opts.dur);
  return addFile(
    {
      path, root_id: 6, kind: "video", size: st.size, mtime: Math.floor(st.mtimeMs), width: opts.w, height: opts.h, duration: opts.dur, fps: 30,
      bitrate, vcodec: opts.codec, acodec: "aac", pix_fmt: "yuv420p", bit_depth: 8, hdr: 0, taken_at: NOW - 30 * DAY,
      quality: videoQuality(opts.w, opts.h, bitrate, opts.codec), thumb: thumbOk ? rel : null,
    },
    HOST_PATH,
  );
}

function buildRealVideos() {
  if (!ffmpegAvailable()) {
    console.log("  ffmpeg not on PATH: skipping real test videos");
    return;
  }
  const d2024 = join(realVideos, "2024");
  const a = realVideo(join(d2024, "clip_A.mp4"), { w: 1280, h: 720, dur: 6, codec: "h264", src: "testsrc2", crf: 26 });
  if (a) {
    const copy = join(realVideos, "Backup", "clip_A.mp4");
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(a.path, copy);
    const b = registerVideo(copy, { w: 1280, h: 720, dur: 6, codec: "h264" });
    b.full_hash = a.full_hash;
    b.partial_hash = a.partial_hash;
    b.vhash = a.vhash;
    addGroup("exact", "video", [
      { file: a, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["original file name", "oldest copy"] },
      { file: b, rank: 1, score: 99, distance: 0, exact: 1, auto: "remove", reasons: ["byte-identical copy of keeper", "backup folder"] },
    ], 1);
  }
  const big = realVideo(join(d2024, "clip_D.mov"), { w: 1280, h: 720, dur: 5, codec: "h264", src: "smptehdbars", crf: 22 });
  const small = realVideo(join(realVideos, "WhatsApp", "VID-20240611-WA0001.mp4"), { w: 640, h: 360, dur: 5, codec: "h264", src: "smptehdbars", crf: 32 });
  if (big && small) {
    small.vhash = big.vhash;
    addGroup("similar", "video", [
      { file: big, rank: 0, score: 100, distance: 0, exact: 0, auto: "keep", reasons: ["highest resolution", "highest bitrate"] },
      { file: small, rank: 1, score: round((small.quality! / big.quality!) * 100, 1), distance: 3, exact: 0, auto: "remove", reasons: ["lower resolution 640×360 vs 1280×720", "messenger recompression"] },
    ], 0.93);
  }
  realVideo(join(d2024, "clip_C_hevc.mkv"), { w: 1280, h: 720, dur: 4, codec: "hevc", src: "mandelbrot", crf: 28 });
}

// ------------------------------------------------------------------ unique files + issues

const ERRORS = [
  "corrupt JPEG data: premature end of data segment",
  "invalid JPEG marker 0xd9 at offset 0",
  "HEIF: unsupported codec variant (hvc1 tiling)",
  "PNG: CRC error in IDAT chunk",
  "ffprobe: moov atom not found",
  "ffprobe: Invalid data found when processing input",
  "decode error: truncated file (expected 4194304 bytes, got 917504)",
  "TIFF: unsupported compression (JBIG)",
  "RAW: unknown camera model",
];

function uniqueFiles(target: number) {
  const roots = [1, 1, 1, 2, 2, 3, 4];
  while (files.length < target) {
    const root = pick(roots);
    if (root === 4 || chance(0.06)) {
      const v = newVid();
      const f = vidFile(v, root === 4 ? 4 : 2, root === 4 ? `${vidDir(v)}\\${v.name}` : `${phoneDir()}\\${v.name}`);
      if (chance(0.25)) f.thumb = thumb(v.seed, 0, "16:9");
      continue;
    }
    const p = newPic();
    let path: string;
    if (root === 1) path = `${photosDir(p)}\\${p.name}`;
    else if (root === 2) path = `${phoneDir()}\\${p.name}`;
    else path = chance(0.5) ? `D:\\Downloads\\${p.name}` : `${takeoutDir(p)}\\${p.name}`;
    const f = picFile(p, root, path);
    if (chance(0.06) && p.cam.style !== "iphone") {
      // RAW sibling
      const raw = p.cam.style === "canon" ? "CR2" : p.cam.style === "sony" ? "ARW" : "DNG";
      picFile(p, root, path.replace(/\.[^.]+$/, `.${raw}`), { size: Math.round(p.w * p.h * rf(1.1, 1.6)), jpeg_quality: null, is_raw: 1, quality: imageQuality(p.w, p.h, null, p.sharp, true) });
    }
    if (chance(0.2)) f.thumb = thumb(p.seed, 0, picAspect(p));
  }
}

function makeIssues() {
  const pool = files.filter((f) => !groupFileIds.has(f.id) && f.root_id <= 4);
  const take = (n: number) => pool.splice(0, n);
  pool.sort(() => rnd() - 0.5);
  for (const f of take(22)) {
    f.error = pick(ERRORS);
    f.analyzed = 0;
    f.width = f.height = null;
    f.quality = f.sharpness = null;
    f.phash = f.dhash = f.vhash = null;
    f.full_hash = null;
    f.thumb = null;
    if (f.kind === "video") f.duration = null;
  }
  for (const f of take(9)) {
    f.size = 0;
    f.width = f.height = null;
    f.quality = f.sharpness = null;
    f.full_hash = f.partial_hash = null;
    f.thumb = null;
  }
  // tiny: icons / stickers in Downloads
  for (let i = 0; i < 14; i++) {
    const s = pick([48, 64, 96, 128, 180, 200]);
    const seed = seedCounter++;
    addFile({
      path: `D:\\Downloads\\icons\\${pick(["icon", "avatar", "emoji", "logo", "favicon"])}_${s}_${i}.png`, root_id: 3, kind: "image",
      size: ri(900, 14_000), width: s, height: s, sharpness: rf(200, 1200), quality: round(rf(10, 25), 1), thumb: thumb(seed, 0, "4:3"),
    });
  }
  for (let i = 0; i < 4; i++) {
    const v = newVid();
    vidFile({ ...v, dur: round(rf(0.3, 0.9), 2) }, 2, `${phoneDir()}\\VID_boomerang_${i}.mp4`, { w: 720, h: 1280, mbps: 6, thumb: thumb(v.seed, 0, "16:9") });
  }
  // blurry
  const imgs = pool.filter((f) => f.kind === "image" && !f.error && f.size > 0);
  for (const f of imgs.slice(0, 30)) {
    f.sharpness = round(rf(12, 95), 1);
    f.quality = round(Math.max(8, (f.quality ?? 50) - 25), 1);
    if (!f.thumb) f.thumb = thumb(ri(5000, 5100), 0, f.width && f.height && f.width < f.height ? "3:4" : "4:3");
  }
}

// ------------------------------------------------------------------ build

let groupFileIds = new Set<number>();

function build() {
  for (let i = 0; i < 48; i++) exactImageGroup();
  for (let i = 0; i < 42; i++) similarImageGroup();
  for (let i = 0; i < 26; i++) burstImageGroup();
  for (let i = 0; i < 12; i++) exactVideoGroup();
  for (let i = 0; i < 14; i++) similarVideoGroup();
  for (let i = 0; i < 4; i++) burstVideoGroup();
  console.log("  rendering real demo images into data/demo-media/ ...");
  buildRealImages();
  console.log("  generating real demo videos into data/demo-media/ ...");
  buildRealVideos();
  groupFileIds = new Set(groups.flatMap((g) => g.members.map((m) => m.file.id)));
  uniqueFiles(1990);
  makeIssues();

  // shuffle group ids so kinds interleave like a real engine run would not matter; keep creation order
  // user decisions
  const pendingOf = (kind: string) => groups.filter((g) => g.kind === kind && g.status === "pending" && g.members[0]!.file.root_id <= 4);
  for (const g of pendingOf("similar").slice(0, 4)) {
    const m = g.members.find((x) => x.auto === "remove");
    if (m) m.file.decision = "keep";
  }
  for (const g of pendingOf("burst").slice(0, 4)) {
    for (const m of g.members.slice(-2)) m.file.decision = "remove";
  }
  const swap = pendingOf("exact").slice(5, 7);
  for (const g of swap) {
    g.members[0]!.file.decision = "remove";
    g.members[1]!.file.decision = "keep";
  }
  const allRemove = pendingOf("exact")[8]!;
  for (const m of allRemove.members) m.file.decision = "remove";
  // ignored / applied
  for (const g of pendingOf("similar").slice(10, 14)) g.status = "ignored";
  for (const g of pendingOf("burst").slice(8, 10)) g.status = "ignored";
  const applied = pendingOf("exact").slice(20, 28);
  for (const g of applied) g.status = "applied";
  return applied;
}

function effective(m: MemberRec) {
  return m.file.decision ?? m.auto;
}

function main() {
  console.log(`seed-fake: ${DB_PATH}`);
  if (existsSync(DB_PATH)) {
    let fake = false;
    try {
      const d = new Database(DB_PATH, { readonly: true });
      fake = !!d.query(`SELECT value FROM meta WHERE key = 'fake_seed'`).get();
      d.close();
    } catch {
      fake = false;
    }
    if (!fake && !FORCE) {
      console.error(`  ${DB_PATH} exists and was not created by seed-fake. Re-run with --force to overwrite it.`);
      process.exit(1);
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        rmSync(DB_PATH + suffix, { force: true });
      } catch (err) {
        console.error(`  cannot remove ${DB_PATH + suffix}: ${(err as Error).message} (stop the server first)`);
        process.exit(1);
      }
    }
    rmSync(THUMBS, { recursive: true, force: true });
  }
  mkdirSync(THUMBS, { recursive: true });
  mkdirSync(join(DATA, "logs"), { recursive: true });
  rmSync(realCamera, { recursive: true, force: true });
  rmSync(realVideos, { recursive: true, force: true });

  const applied = build();

  const db = new Database(DB_PATH, { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(SCHEMA);
  db.exec(INDEXES);

  const lastScan = NOW - 2 * DAY + 3 * 3600_000;
  const insert = db.transaction(() => {
    const meta = db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)`);
    meta.run("schema_version", "1");
    meta.run("last_scan_at", String(lastScan));
    meta.run("scan_gen", "3");
    meta.run("fake_seed", "1");

    const rootStmt = db.prepare(`INSERT INTO roots (id, path, added_at, last_scan_at, file_count, total_bytes) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const r of ROOTS) {
      const fs = files.filter((f) => f.root_id === r.id);
      rootStmt.run(r.id, r.path, NOW - (40 - r.id) * DAY, lastScan, fs.length, fs.reduce((a, f) => a + f.size, 0));
    }

    const cols = Object.keys(files[0]!) as (keyof FileRec)[];
    const fileStmt = db.prepare(`INSERT INTO files (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
    for (const f of files) fileStmt.run(...cols.map((c) => f[c] as never));

    const gStmt = db.prepare(
      `INSERT INTO groups (id, kind, media, member_count, total_bytes, reclaim_bytes, keeper_id, confidence, status) VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    const mStmt = db.prepare(
      `INSERT INTO group_members (group_id, file_id, rank, score, distance, exact_of_keeper, auto_action, reasons) VALUES (?,?,?,?,?,?,?,?)`,
    );
    for (const g of groups) {
      const total = g.members.reduce((a, m) => a + m.file.size, 0);
      const reclaim = g.members.filter((m) => effective(m) === "remove").reduce((a, m) => a + m.file.size, 0);
      const keeper = g.members.find((m) => m.rank === 0)!.file.id;
      gStmt.run(g.id, g.kind, g.media, g.members.length, total, reclaim, keeper, g.confidence, g.status);
      for (const m of g.members) mStmt.run(g.id, m.file.id, m.rank, m.score, m.distance, m.exact, m.auto, JSON.stringify(m.reasons));
    }

    // ---- actions (quarantine log)
    const aStmt = db.prepare(`INSERT INTO actions (batch, op, src_path, dst_path, size, group_id, at, state, error) VALUES (?,?,?,?,?,?,?,?,?)`);
    const qdst = (batch: string, src: string) => {
      const drive = src.slice(0, 2);
      return `${drive}\\.ofs-quarantine\\${batch}\\${src.slice(3)}`;
    };
    const b1 = "20261019-214502";
    const b1at = NOW - 6 * DAY;
    let n = 0;
    for (const g of applied) {
      for (const m of g.members.filter((x) => effective(x) === "remove")) {
        const state = n % 7 === 6 ? "restored" : "quarantined";
        aStmt.run(b1, "quarantine", m.file.path, qdst(b1, m.file.path), m.file.size, g.id, b1at + n * 900, state, null);
        n++;
      }
    }
    const extra = files.filter((f) => !groupFileIds.has(f.id) && f.root_id === 3 && f.size > 0).slice(0, 30);
    extra.slice(0, 18).forEach((f, i) => aStmt.run(b1, "quarantine", f.path.replace("D:\\Downloads", "D:\\Downloads\\Old"), qdst(b1, f.path), f.size, null, b1at + (n + i) * 900, "quarantined", null));
    const b2 = "20261021-093010";
    extra.slice(18, 30).forEach((f, i) => aStmt.run(b2, "recycle", f.path.replace("D:\\Downloads", "D:\\Downloads\\Dupes"), null, f.size, null, NOW - 4 * DAY + i * 500, "recycled", null));
    const b3 = "20261023-180455";
    const b4 = "20261024-110233";
    const imgs = files.filter((f) => !groupFileIds.has(f.id) && f.kind === "image" && f.root_id === 1 && !f.error && f.size > 0);
    imgs.slice(0, 6).forEach((f, i) => aStmt.run(b4, "quarantine", f.path.replace("D:\\Photos", "D:\\Photos\\Duplicates"), qdst(b4, f.path), f.size, null, NOW - DAY + i * 700, i === 5 ? "failed" : "purged", i === 5 ? "access denied (file in use)" : null));

    // ---- compress results
    const cStmt = db.prepare(
      `INSERT INTO compress_results (path, out_path, kind, status, reason, src_size, src_mtime, new_size, new_mtime, metric, score, setting, elapsed_ms, run_id, at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const runs = ["c-20261023-1804", "c-20261024-0912"];
    const cand = files.filter((f) => !groupFileIds.has(f.id) && !f.error && f.size > 0 && !f.is_raw && (f.root_id === 1 || f.root_id === 4));
    const backupStmtRows: [string, number][] = [];
    cand.slice(0, 150).forEach((f, i) => {
      const roll = rnd();
      const at = NOW - (i < 90 ? 2 : 1) * DAY + i * 4000;
      const run = runs[i < 90 ? 0 : 1]!;
      if (roll < 0.66) {
        const img = f.kind === "image";
        const ratio = img ? rf(0.42, 0.82) : rf(0.3, 0.7);
        const src = f.size;
        const nsz = Math.round(src * ratio);
        const metric = img ? "ssimulacra2" : "vmaf";
        const score = img ? round(rf(85.2, 92.5), 1) : round(rf(95.1, 98.2), 2);
        const setting = img
          ? f.format === "png" ? "oxipng -o4 (lossless)" : f.format === "heic" ? `libheif q${ri(58, 70)}` : pick(["jpegli q86", "mozjpeg q84", "jpegli q82", "mozjpeg q80"])
          : pick(["hevc_nvenc cq 26 p6", "hevc_nvenc cq 24 p7", "libx265 crf 23 slow", "libsvtav1 crf 32 p6"]);
        cStmt.run(f.path, f.path, f.kind, "done", null, src, f.mtime, nsz, NOW - DAY, metric, score, setting, img ? ri(180, 2400) : ri(20_000, 600_000), run, at);
        f.size = nsz;
        f.ofs_optimized = 1;
        backupStmtRows.push([f.path, src]);
      } else if (roll < 0.9) {
        const reason = pick([
          `saving ${ri(1, 9)}% below minimum 10%`,
          "already optimized by ofs",
          f.kind === "image" ? `quality gate: ssimulacra2 ${round(rf(78, 84.9), 1)} < 85 at every setting` : `quality gate: VMAF ${round(rf(90, 94.9), 2)} < 95`,
          f.kind === "video" ? "HDR / Dolby Vision video skipped" : "animated image skipped",
        ]);
        cStmt.run(f.path, null, f.kind, "skipped", reason, f.size, f.mtime, null, null, null, null, null, ri(50, 3000), run, at);
      } else {
        cStmt.run(f.path, null, f.kind, "failed", pick(["ffmpeg exited with code 1: Invalid data found when processing input", "decoder error: truncated file", "output larger than input after re-encode"]), f.size, f.mtime, null, null, null, null, null, ri(50, 3000), run, at);
      }
    });
    backupStmtRows.slice(0, 40).forEach(([p, size], i) => aStmt.run(b3, "compress-backup", p, qdst(b3, p), size, null, NOW - 2 * DAY + i * 4000, "quarantined", null));
    // roots totals after compression
    db.exec(`UPDATE roots SET file_count = (SELECT COUNT(*) FROM files WHERE root_id = roots.id), total_bytes = (SELECT COALESCE(SUM(size),0) FROM files WHERE root_id = roots.id)`);

    // ---- job history
    const jStmt = db.prepare(`INSERT INTO jobs (id, type, status, args, created_at, started_at, finished_at, last_event, summary, error) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const imgCount = files.filter((f) => f.kind === "image").length;
    const vidCount = files.length - imgCount;
    const bytes = files.reduce((a, f) => a + f.size, 0);
    const cnt = (k: string) => groups.filter((g) => g.kind === k).length;
    const job = (id: string, type: string, status: string, argv: string[], start: number, durMs: number, summary: unknown, error: string | null = null, lastEvent: unknown = null) =>
      jStmt.run(id, type, status, JSON.stringify({ argv, body: {} }), start - 1500, start, start + durMs, lastEvent ? JSON.stringify(lastEvent) : summary ? JSON.stringify({ type: "done", command: type, elapsed_ms: durMs }) : null, summary ? JSON.stringify(summary) : null, error);
    job("mh0p1a-scan01", "scan", "done", ["scan", "--image-threshold", "8", "--video-threshold", "10"], lastScan - 72 * 60_000, 72 * 60_000 + 14_000, {
      type: "result", command: "scan", files: files.length, new: files.length - 120, changed: 34, removed: 12, images: imgCount, videos: vidCount, bytes,
      groups: { exact: cnt("exact"), similar: cnt("similar"), burst: cnt("burst") }, reclaim_bytes: groups.reduce((a, g) => a + g.members.filter((m) => m.auto === "remove").reduce((s, m) => s + m.file.size, 0), 0), errors: 22,
    });
    job("mh0p9c-scan02", "scan", "cancelled", ["scan", "--only", "F:\\Videos"], lastScan - 5 * DAY, 4 * 60_000, null, "Cancelled by user", { type: "progress", stage: "full-hash", done: 312, total: 1460, bytes: 81_000_000_000, bytes_total: null, current: "F:\\Videos\\2023\\2023-04 Japan\\IMG_4411.MOV", rate: 1.8 });
    job("mh1a2b-regrp1", "regroup", "done", ["regroup", "--image-threshold", "8", "--video-threshold", "10"], lastScan + 3600_000, 9_400, { type: "result", command: "regroup", groups: { exact: cnt("exact"), similar: cnt("similar"), burst: cnt("burst") } });
    job("mh1c3d-apply1", "apply", "done", ["apply", "--mode", "quarantine", "--kind", "exact"], b1at - 5000, 48_000, { type: "result", command: "apply", batch: b1, removed: n, bytes: applied.reduce((a, g) => a + g.members.filter((m) => effective(m) === "remove").reduce((s, m) => s + m.file.size, 0), 0), skipped: 1, failed: 0, mode: "quarantine" });
    job("mh1d4e-apply2", "apply", "failed", ["apply", "--mode", "recycle", "--groups", String(allRemove())], NOW - 3 * DAY, 1_200, null, `Engine exited with code 1: refusing group ${allRemove()}: every member is marked remove`);
    job("mh1e5f-cest01", "compress-estimate", "done", ["compress", "--from-db", "--preset", "safe", "--dry-run"], NOW - 2 * DAY - 3600_000, 41_000, {
      type: "result", command: "compress", estimate: true,
      images: { count: imgCount, bytes: Math.round(bytes * 0.38), candidates: Math.round(imgCount * 0.71), est_saved: Math.round(bytes * 0.38 * 0.31) },
      videos: { count: vidCount, bytes: Math.round(bytes * 0.62), candidates: Math.round(vidCount * 0.55), est_saved: Math.round(bytes * 0.62 * 0.36) },
      est_saved: Math.round(bytes * 0.38 * 0.31 + bytes * 0.62 * 0.36),
    });
    const done = db.query(`SELECT COUNT(*) AS c, COALESCE(SUM(src_size),0) AS s, COALESCE(SUM(new_size),0) AS ns FROM compress_results WHERE status='done'`).get() as { c: number; s: number; ns: number };
    job("mh1f6a-comp01", "compress", "done", ["compress", "--from-db", "--preset", "safe", "--min-saving", "10"], NOW - 2 * DAY, 3 * 3600_000, {
      type: "result", command: "compress", processed: 150, done: done.c, skipped: 150 - done.c - 14, failed: 14, src_bytes: done.s, new_bytes: done.ns, saved_bytes: done.s - done.ns,
    });
  });
  const allRemoveGroup = groups.find((g) => g.members.every((m) => effective(m) === "remove"));
  const allRemove = () => allRemoveGroup?.id ?? 1;
  insert();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();

  // fake doctor cache so the UI badges render without the engine (replaced by the real `ofs doctor`)
  const doctorPath = join(DATA, "doctor.json");
  let writeDoctor = !existsSync(doctorPath);
  if (!writeDoctor) {
    try {
      writeDoctor = JSON.parse(readFileSync(doctorPath, "utf8")).fake === true;
    } catch {
      writeDoctor = true;
    }
  }
  if (writeDoctor) {
    writeFileSync(doctorPath, JSON.stringify({
      command: "doctor", fake: true, cached_at: NOW,
      ffmpeg: { found: true, path: "C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe", version: "7.1" },
      ffprobe: { found: true, path: "C:\\Tools\\ffmpeg\\bin\\ffprobe.exe", version: "7.1" },
      libvmaf: true,
      encoders: { libx264: true, libx265: true, libsvtav1: true, "libaom-av1": false, hevc_nvenc: true, av1_nvenc: true, hevc_qsv: false, av1_qsv: false, hevc_amf: false, av1_amf: false },
      hw: { nvenc: true, qsv: false, amf: false },
      image: { mozjpeg: true, jpegli: true, oxipng: true, libavif: true, libjxl: true, libheif: true, libraw: true },
      gpu: "NVIDIA GeForce RTX 4070", cpus: 16,
    }, null, 2));
  }
  const settingsPath = join(DATA, "settings.json");
  if (!existsSync(settingsPath)) {
    writeFileSync(settingsPath, JSON.stringify({
      preferPaths: ["D:\\Photos"], avoidPaths: ["D:\\Downloads"], imageThreshold: 8, videoThreshold: 10, threads: 0, videoJobs: 2,
      hw: "auto", videoCodec: "hevc", removeMode: "quarantine", sniff: false, excludes: ["**/node_modules/**", "**/.git/**"],
    }, null, 2));
  }

  const byKind = (k: string, m: string) => groups.filter((g) => g.kind === k && g.media === m).length;
  console.log(`  files   : ${files.length} (${files.filter((f) => f.kind === "image").length} images, ${files.filter((f) => f.kind === "video").length} videos)`);
  console.log(`  groups  : ${groups.length} — images exact ${byKind("exact", "image")}, similar ${byKind("similar", "image")}, burst ${byKind("burst", "image")}; videos exact ${byKind("exact", "video")}, similar ${byKind("similar", "video")}, burst ${byKind("burst", "video")}`);
  console.log(`  thumbs  : ${thumbCount} generated in ${THUMBS}`);
  console.log(`  demo    : ${files.filter((f) => f.root_id >= 5).length} real files in ${DEMO}`);
  console.log("done. Start the server with: bun run start");
}

main();
