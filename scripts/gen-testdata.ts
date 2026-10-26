#!/usr/bin/env bun
/**
 * Generates a realistic test library of photos and videos with known duplicates.
 *
 *   bun scripts/gen-testdata.ts [outDir=testdata] [--force]
 *
 * Writes <outDir>/library/** and <outDir>/expected.json (used by scripts/verify-testdata.ts).
 * Needs ffmpeg with libx264, libx265, libwebp, libjxl, libaom/libsvtav1 (the gyan.dev full build has all).
 */
import { mkdir, rm, writeFile, readFile, copyFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const args = process.argv.slice(2);
const OUT = resolve(args.find((a) => !a.startsWith("--")) ?? "testdata");
const LIB = join(OUT, "library");
const FFMPEG = process.env.FFMPEG ?? "ffmpeg";

const W = 4032, H = 3024; // 12 MP "phone camera"

async function ff(argv: string[]): Promise<void> {
  const p = Bun.spawn([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", ...argv], { stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if ((await p.exited) !== 0) throw new Error(`ffmpeg ${argv.join(" ")}\n${err}`);
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: n }, async () => { for (let t; (t = queue.shift()) !== undefined;) await fn(t); }));
}

const p = (...parts: string[]) => join(LIB, ...parts);
async function ensureDir(f: string) { await mkdir(dirname(f), { recursive: true }); }

// ---------- minimal EXIF (TIFF) writer ----------
type Exif = { make?: string; model?: string; orientation?: number; date?: string; subsec?: string; gps?: boolean; w?: number; h?: number };

function tiff(e: Exif): Uint8Array {
  // little-endian TIFF with IFD0 (+ Exif IFD, + GPS IFD)
  type Ent = { tag: number; type: number; count: number; value: Uint8Array };
  const ascii = (s: string) => new TextEncoder().encode(s + "\0");
  const u16 = (v: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); return b; };
  const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
  const rat = (vals: [number, number][]) => { const b = new Uint8Array(8 * vals.length); const d = new DataView(b.buffer); vals.forEach(([n, q], i) => { d.setUint32(i * 8, n, true); d.setUint32(i * 8 + 4, q, true); }); return b; };
  const ifd0: Ent[] = [];
  if (e.make) ifd0.push({ tag: 0x010f, type: 2, count: e.make.length + 1, value: ascii(e.make) });
  if (e.model) ifd0.push({ tag: 0x0110, type: 2, count: e.model.length + 1, value: ascii(e.model) });
  ifd0.push({ tag: 0x0112, type: 3, count: 1, value: u16(e.orientation ?? 1) });
  const exif: Ent[] = [];
  if (e.date) exif.push({ tag: 0x9003, type: 2, count: 20, value: ascii(e.date) });
  if (e.subsec) exif.push({ tag: 0x9291, type: 2, count: e.subsec.length + 1, value: ascii(e.subsec) });
  if (e.w) exif.push({ tag: 0xa002, type: 4, count: 1, value: u32(e.w) });
  if (e.h) exif.push({ tag: 0xa003, type: 4, count: 1, value: u32(e.h) });
  const gps: Ent[] = e.gps ? [
    { tag: 0x0001, type: 2, count: 2, value: ascii("N") },
    { tag: 0x0002, type: 5, count: 3, value: rat([[41, 1], [0, 1], [2100, 100]]) },
    { tag: 0x0003, type: 2, count: 2, value: ascii("E") },
    { tag: 0x0004, type: 5, count: 3, value: rat([[28, 1], [58, 1], [4500, 100]]) },
  ] : [];
  // layout: header(8) | IFD0 | ExifIFD | GPSIFD | data
  const ifdSize = (n: number) => 2 + n * 12 + 4;
  const n0 = ifd0.length + 1 + (gps.length ? 1 : 0);
  const off0 = 8, offE = off0 + ifdSize(n0), offG = offE + ifdSize(exif.length);
  let dataOff = offG + (gps.length ? ifdSize(gps.length) : 0);
  ifd0.push({ tag: 0x8769, type: 4, count: 1, value: u32(offE) });
  if (gps.length) ifd0.push({ tag: 0x8825, type: 4, count: 1, value: u32(offG) });
  const chunks: Uint8Array[] = [];
  const data: Uint8Array[] = [];
  const writeIfd = (ents: Ent[]) => {
    ents.sort((a, b) => a.tag - b.tag);
    const b = new Uint8Array(ifdSize(ents.length)); const d = new DataView(b.buffer);
    d.setUint16(0, ents.length, true);
    ents.forEach((en, i) => {
      const o = 2 + i * 12;
      d.setUint16(o, en.tag, true); d.setUint16(o + 2, en.type, true); d.setUint32(o + 4, en.count, true);
      if (en.value.length <= 4) b.set(en.value, o + 8);
      else { d.setUint32(o + 8, dataOff, true); data.push(en.value); dataOff += en.value.length + (en.value.length & 1); if (en.value.length & 1) data.push(new Uint8Array(1)); }
    });
    chunks.push(b);
  };
  writeIfd(ifd0); writeIfd(exif); if (gps.length) writeIfd(gps);
  const head = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]);
  const parts = [head, ...chunks, ...data];
  const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0));
  let o = 0; for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}

/** Inserts an EXIF APP1 right after SOI. */
async function addExif(file: string, e: Exif) {
  const jpg = new Uint8Array(await readFile(file));
  const t = tiff(e);
  const app1 = new Uint8Array(4 + 6 + t.length);
  app1.set([0xff, 0xe1, ((t.length + 8) >> 8) & 0xff, (t.length + 8) & 0xff]);
  app1.set(new TextEncoder().encode("Exif\0\0"), 4);
  app1.set(t, 10);
  const out = new Uint8Array(jpg.length + app1.length);
  out.set(jpg.subarray(0, 2)); out.set(app1, 2); out.set(jpg.subarray(2), 2 + app1.length);
  await writeFile(file, out);
}

// ---------- scenes ----------
/** A lavfi filtergraph producing one photo-like frame for scene `i`. */
function scene(i: number, w = W, h = H, shift = 0, seed = 0): string {
  const s = i * 7919 + seed;
  const kinds = [
    `mandelbrot=s=${w / 2}x${h / 2}:maxiter=300:start_x=${(-0.75 + (i % 5) * 0.05).toFixed(3)}:start_y=${(0.1 + (i % 3) * 0.04).toFixed(3)}:start_scale=${(0.6 + (i % 4) * 0.25).toFixed(2)}:outer=normalized_iteration_count,scale=${w}:${h}:flags=lanczos`,
    `gradients=s=${w}x${h}:n=${3 + (i % 5)}:seed=${s}:type=${["linear", "radial", "circular", "spiral"][i % 4]}`,
    `cellauto=s=${w / 8}x${h / 8}:rule=${[18, 22, 26, 30, 45, 60, 73, 90, 105, 110, 126, 150][i % 12]}:full=1:seed=${s},scale=${w}:${h}:flags=bicubic,boxblur=3`,
    `life=s=${w / 8}x${h / 8}:mold=12:ratio=0.12:seed=${s}:life_color=#${((s * 2654435761) >>> 8).toString(16).padStart(6, "0").slice(0, 6)}:death_color=#203040,scale=${w}:${h}:flags=bicubic,boxblur=4`,
  ];
  const base = kinds[i % kinds.length];
  const tint = `hue=h=${(i * 37) % 360}:s=${1 + (i % 3) * 0.2}`;
  const crop = shift ? `,crop=${w - 64}:${h - 48}:${shift}:${Math.round(shift * 0.75)},scale=${w}:${h}` : "";
  return `${base},format=yuv444p,${tint},noise=alls=${6 + (i % 4) * 3}:allf=t+u:all_seed=${s + seed}${crop},format=yuvj420p`;
}

async function photo(file: string, i: number, opt: { w?: number; h?: number; q?: number; shift?: number; seed?: number; extra?: string } = {}) {
  await ensureDir(file);
  const vf = scene(i, opt.w ?? W, opt.h ?? H, opt.shift ?? 0, opt.seed ?? 0) + (opt.extra ? `,${opt.extra}` : "");
  await ff(["-f", "lavfi", "-i", vf, "-frames:v", "1", "-q:v", String(opt.q ?? 2), file]);
}

async function convert(src: string, dst: string, argv: string[]) {
  await ensureDir(dst);
  await ff(["-i", src, ...argv, dst]);
}

const date = (day: number, sec = 0) => {
  const d = new Date(Date.UTC(2019, 5, 1 + day, 10, 30, sec));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
const cam = { make: "Apple", model: "iPhone 12 Pro" };
const id = (n: number) => String(n).padStart(4, "0");

// ---------- main ----------
if (existsSync(OUT) && !args.includes("--force") && existsSync(join(OUT, "expected.json"))) {
  console.log(`${OUT} already exists (use --force to regenerate)`);
  process.exit(0);
}
await rm(OUT, { recursive: true, force: true });
await mkdir(LIB, { recursive: true });
const t0 = Date.now();

// 24 camera originals with EXIF
console.log("photos: camera originals…");
await pool(Array.from({ length: 24 }, (_, k) => k + 1), 6, async (n) => {
  const f = p("Camera", `IMG_${id(n)}.jpg`);
  if (n >= 20 && n <= 22) {
    // burst: same scene, slight shift and new grain, 1 s apart
    await photo(f, 20, { shift: (n - 20) * 24 + 8, seed: n });
    await addExif(f, { ...cam, date: date(20, n - 20), subsec: String((n - 20) * 137).padStart(3, "0"), gps: true, w: W, h: H });
  } else {
    await photo(f, n);
    await addExif(f, { ...cam, date: date(n), gps: n % 2 === 0, w: W, h: H });
  }
});

console.log("photos: duplicates and variants…");
const cp = async (a: string, b: string) => { await ensureDir(b); await copyFile(a, b); };
// B: exact copies
await cp(p("Camera/IMG_0007.jpg"), p("Backup/2019/IMG_0007.jpg"));
await cp(p("Camera/IMG_0008.jpg"), p("Camera/IMG_0008 - Copy.jpg"));
await cp(p("Camera/IMG_0009.jpg"), p("Camera/IMG_0009 (1).jpg"));
await cp(p("Camera/IMG_0009.jpg"), p("Backup/2019/IMG_0009.jpg"));
await cp(p("Camera/IMG_0010.jpg"), p("Camera/IMG_0010 - Kopya.jpg"));
// C: WhatsApp-style recompressions (1600 px, low quality, metadata stripped)
await pool([11, 12, 13, 14], 4, (n) => convert(p(`Camera/IMG_${id(n)}.jpg`), p("WhatsApp Images", `IMG-201906${String(n).padStart(2, "0")}-WA00${n}.jpg`), ["-vf", "scale=1600:-2", "-map_metadata", "-1", "-q:v", "9"]));
// D: same size, more compressed, EXIF kept (re-inserted like an editor would)
await pool([15, 16], 2, async (n) => {
  const f = p("Edited", `IMG_${id(n)}_export.jpg`);
  await convert(p(`Camera/IMG_${id(n)}.jpg`), f, ["-q:v", "7"]);
  await addExif(f, { ...cam, date: date(n), w: W, h: H });
});
// E: format variants of IMG_0017
const o17 = p("Camera/IMG_0017.jpg");
await pool<[string, string[]]>([
  ["Formats/IMG_0017.png", ["-vf", "scale=2016:-2", "-pix_fmt", "rgb24"]],
  ["Formats/IMG_0017.webp", ["-vf", "scale=2016:-2", "-c:v", "libwebp", "-quality", "80"]],
  ["Formats/IMG_0017.avif", ["-vf", "scale=2016:-2", "-c:v", "libaom-av1", "-still-picture", "1", "-crf", "30", "-cpu-used", "8"]],
  ["Formats/IMG_0017.jxl", ["-vf", "scale=2016:-2", "-c:v", "libjxl", "-distance", "1.5", "-effort", "3"]],
  ["Formats/IMG_0017.tif", ["-vf", "scale=1008:-2", "-pix_fmt", "rgb24"]],
  ["Formats/IMG_0017.bmp", ["-vf", "scale=1008:-2", "-pix_fmt", "bgr24"]],
  ["Formats/IMG_0017.gif", ["-vf", "scale=640:-2"]],
], 4, ([f, a]) => convert(o17, p(f), a));
// F: RAW + JPEG pair — TIFF container with EXIF and an embedded full-size JPEG preview (like DNG/CR2/NEF)
{
  const prev = join(OUT, "_preview.jpg");
  await convert(p("Camera/IMG_0018.jpg"), prev, ["-q:v", "1", "-map_metadata", "-1"]);
  const exif = tiff({ ...cam, date: date(18), w: W, h: H });
  const jpg = new Uint8Array(await readFile(prev));
  const pad = new Uint8Array(4096).map((_, k) => (k * 31) & 0xff); // fake "sensor data"
  await writeFile(p("Camera/IMG_0018.dng"), Buffer.concat([exif, pad, jpg]));
  await rm(prev);
}
// G: rotated storage + EXIF orientation 6 (displays upright, like phones do)
{
  const f = p("Rotated/IMG_0019_rot.jpg");
  await convert(p("Camera/IMG_0019.jpg"), f, ["-vf", "transpose=2", "-q:v", "3", "-map_metadata", "-1"]);
  await addExif(f, { ...cam, orientation: 6, date: date(19) });
}
// I: exact copy + WhatsApp copy of the same photo
await cp(p("Camera/IMG_0023.jpg"), p("Backup/2019/IMG_0023.jpg"));
await convert(p("Camera/IMG_0023.jpg"), p("WhatsApp Images/IMG-20190623-WA0023.jpg"), ["-vf", "scale=1280:-2", "-map_metadata", "-1", "-q:v", "10"]);
// J: full-size re-encode without metadata
await convert(p("Camera/IMG_0024.jpg"), p("Downloads/IMG_0024.jpg"), ["-q:v", "2", "-map_metadata", "-1"]);
// issues
await ensureDir(p("Broken/x"));
await writeFile(p("Broken/empty.jpg"), new Uint8Array(0));
{
  const j = new Uint8Array(await readFile(p("Camera/IMG_0001.jpg")));
  await writeFile(p("Broken/broken.jpg"), Buffer.concat([j.subarray(0, 600), new Uint8Array(2000).fill(0x5a)]));
}
await photo(p("Broken/tiny_icon.png"), 3, { w: 24, h: 24 });
await photo(p("Broken/blurry.jpg"), 31, { w: 2016, h: 1512, extra: "gblur=sigma=40" });
await cp(p("Camera/IMG_0002.jpg"), p("Misc/photo_noext"));

// ---------- videos ----------
console.log("videos: originals…");
const vsrc = [
  `mandelbrot=s=1920x1080:r=30:maxiter=200:start_scale=2.5:end_scale=0.4:end_pts=20`,
  `testsrc2=s=1920x1080:r=30`,
  `life=s=480x270:r=30:mold=10:ratio=0.08:seed=7:life_color=#f0c040:death_color=#102030,scale=1920:1080:flags=bicubic,boxblur=2`,
  `cellauto=s=480x270:r=30:rule=110:scroll=1:seed=11,scale=1920:1080:flags=bicubic,boxblur=2,hue=h=200`,
  `gradients=s=1920x1080:r=30:n=6:seed=3:speed=0.03:type=spiral`,
  `mandelbrot=s=1920x1080:r=30:maxiter=150:start_x=-1.25:start_y=0.05:start_scale=0.8:end_scale=0.05:end_pts=12,hue=h=90`,
  `testsrc2=s=1920x1080:r=30,hue=h=120,rotate=a=0.2*t:c=black`,
];
await pool(vsrc.map((s, k) => [s, k + 1] as const), 4, async ([src, n]) => {
  const f = p("Videos", `VID_${id(n)}.mp4`);
  await ensureDir(f);
  await ff(["-f", "lavfi", "-i", `${src},noise=alls=8:allf=t,format=yuv420p`, "-f", "lavfi", "-i", `sine=frequency=${300 + n * 70}:sample_rate=48000`,
    "-t", "8", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "16M", "-maxrate", "20M", "-bufsize", "20M", "-g", "60",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-metadata", `creation_time=2019-06-${String(10 + n).padStart(2, "0")}T12:00:00Z`,
    "-metadata", "make=Apple", "-metadata", "model=iPhone 12 Pro", "-shortest", f]);
});
console.log("videos: duplicates and variants…");
await cp(p("Videos/VID_0002.mp4"), p("Backup/Videos/VID_0002.mp4"));
await convert(p("Videos/VID_0003.mp4"), p("Videos/VID_0003_720p.mp4"), ["-vf", "scale=-2:720", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "2500k", "-c:a", "copy"]);
await convert(p("Videos/VID_0004.mp4"), p("Videos/VID_0004.mkv"), ["-c:v", "libx265", "-preset", "fast", "-crf", "26", "-x265-params", "log-level=error", "-c:a", "copy"]);
await convert(p("Videos/VID_0004.mp4"), p("Videos/VID_0004.mov"), ["-c", "copy"]);
await convert(p("Videos/VID_0005.mp4"), p("WhatsApp Video/VID-20190615-WA0001.mp4"), ["-vf", "scale=-2:480", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-c:a", "aac", "-b:a", "64k", "-map_metadata", "-1"]);
await convert(p("Videos/VID_0005.mp4"), p("Videos/VID_0005.avi"), ["-c:v", "mpeg4", "-q:v", "4", "-c:a", "libmp3lame", "-b:a", "128k"]);
await convert(p("Videos/VID_0006.mp4"), p("Videos/VID_0006_clip.mp4"), ["-t", "4", "-c", "copy"]);
// rotation: one copy tagged with a display matrix, one with physically rotated pixels — same picture on screen
await ensureDir(p("Rotated/x"));
await ff(["-display_rotation", "90", "-i", p("Videos/VID_0007.mp4"), "-c", "copy", p("Rotated/VID_0007_tagged.mp4")]);
await ff(["-i", p("Videos/VID_0007.mp4"), "-vf", "transpose=2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "copy", p("Rotated/VID_0007_rotated.mp4")]);
{
  const v = new Uint8Array(await readFile(p("Videos/VID_0001.mp4")));
  await writeFile(p("Broken/broken.mp4"), Buffer.concat([v.subarray(0, 1200), new Uint8Array(5000).fill(7)]));
}

// ---------- expectations ----------
const expected = {
  note: "Paths are relative to library/. Each set must be exactly one group of that kind; 'keeper' is the expected auto keeper (any of the listed when an array).",
  groups: [
    { kind: "exact", media: "image", keeper: "Camera/IMG_0007.jpg", members: ["Camera/IMG_0007.jpg", "Backup/2019/IMG_0007.jpg"] },
    { kind: "exact", media: "image", keeper: "Camera/IMG_0008.jpg", members: ["Camera/IMG_0008.jpg", "Camera/IMG_0008 - Copy.jpg"] },
    { kind: "exact", media: "image", keeper: "Camera/IMG_0009.jpg", members: ["Camera/IMG_0009.jpg", "Camera/IMG_0009 (1).jpg", "Backup/2019/IMG_0009.jpg"] },
    { kind: "exact", media: "image", keeper: "Camera/IMG_0010.jpg", members: ["Camera/IMG_0010.jpg", "Camera/IMG_0010 - Kopya.jpg"] },
    ...[11, 12, 13, 14].map((n) => ({ kind: "similar", media: "image", keeper: `Camera/IMG_${id(n)}.jpg`, members: [`Camera/IMG_${id(n)}.jpg`, `WhatsApp Images/IMG-201906${String(n).padStart(2, "0")}-WA00${n}.jpg`] })),
    ...[15, 16].map((n) => ({ kind: "similar", media: "image", keeper: `Camera/IMG_${id(n)}.jpg`, members: [`Camera/IMG_${id(n)}.jpg`, `Edited/IMG_${id(n)}_export.jpg`] })),
    { kind: "similar", media: "image", keeper: "Camera/IMG_0017.jpg", members: ["Camera/IMG_0017.jpg", ...["png", "webp", "avif", "jxl", "tif", "bmp", "gif"].map((e) => `Formats/IMG_0017.${e}`)] },
    { kind: "similar", media: "image", keeper: "Camera/IMG_0018.dng", members: ["Camera/IMG_0018.dng", "Camera/IMG_0018.jpg"] },
    { kind: "similar", media: "image", keeper: "Camera/IMG_0019.jpg", members: ["Camera/IMG_0019.jpg", "Rotated/IMG_0019_rot.jpg"] },
    { kind: "burst", media: "image", keeper: ["Camera/IMG_0020.jpg", "Camera/IMG_0021.jpg", "Camera/IMG_0022.jpg"], members: ["Camera/IMG_0020.jpg", "Camera/IMG_0021.jpg", "Camera/IMG_0022.jpg"] },
    { kind: "similar", media: "image", keeper: "Camera/IMG_0023.jpg", members: ["Camera/IMG_0023.jpg", "Backup/2019/IMG_0023.jpg", "WhatsApp Images/IMG-20190623-WA0023.jpg"] },
    { kind: "similar", media: "image", keeper: "Camera/IMG_0024.jpg", members: ["Camera/IMG_0024.jpg", "Downloads/IMG_0024.jpg"] },
    { kind: "exact", media: "video", keeper: "Videos/VID_0002.mp4", members: ["Videos/VID_0002.mp4", "Backup/Videos/VID_0002.mp4"] },
    { kind: "similar", media: "video", keeper: "Videos/VID_0003.mp4", members: ["Videos/VID_0003.mp4", "Videos/VID_0003_720p.mp4"] },
    { kind: "similar", media: "video", keeper: ["Videos/VID_0004.mp4", "Videos/VID_0004.mov"], members: ["Videos/VID_0004.mp4", "Videos/VID_0004.mkv", "Videos/VID_0004.mov"] },
    { kind: "similar", media: "video", keeper: "Videos/VID_0005.mp4", members: ["Videos/VID_0005.mp4", "WhatsApp Video/VID-20190615-WA0001.mp4", "Videos/VID_0005.avi"] },
    { kind: "similar", media: "video", keeper: ["Rotated/VID_0007_tagged.mp4", "Rotated/VID_0007_rotated.mp4"], members: ["Rotated/VID_0007_tagged.mp4", "Rotated/VID_0007_rotated.mp4"] },
  ],
  ungrouped: [
    ...[1, 3, 4, 5, 6].map((n) => `Camera/IMG_${id(n)}.jpg`),
    "Videos/VID_0001.mp4", "Videos/VID_0006.mp4", "Videos/VID_0006_clip.mp4", "Videos/VID_0007.mp4", "Broken/blurry.jpg",
  ],
  issues: { error: ["Broken/broken.jpg", "Broken/broken.mp4"], empty: ["Broken/empty.jpg"], tiny: ["Broken/tiny_icon.png"], blurry: ["Broken/blurry.jpg"] },
  // Misc/photo_noext is a JPEG without extension: only `scan --sniff` finds it, and then it is an exact copy.
  sniff: { file: "Misc/photo_noext", withSniff: { kind: "exact", media: "image", keeper: "Camera/IMG_0002.jpg", members: ["Camera/IMG_0002.jpg", "Misc/photo_noext"] }, withoutSniff: "Camera/IMG_0002.jpg" },
};
await writeFile(join(OUT, "expected.json"), JSON.stringify(expected, null, 2));

let files = 0, bytes = 0;
for await (const f of new Bun.Glob("**/*").scan({ cwd: LIB, onlyFiles: true })) { files++; bytes += (await stat(join(LIB, f))).size; }
console.log(`done: ${files} files, ${(bytes / 1e6).toFixed(1)} MB in ${LIB} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
