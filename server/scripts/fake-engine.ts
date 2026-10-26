#!/usr/bin/env bun
/**
 * Development stand-in for the Rust `ofs` engine: prints contract §2 JSON-line events with
 * realistic pacing so the job runner, SSE relay and live UI can be exercised end to end.
 *
 *   OFS_ENGINE=server/scripts/fake-engine.ts bun run start
 *
 * It never touches media files on disk. Against the fake DB (bun run seed:fake) it performs the
 * small DB updates the real engine would (groups -> applied, actions rows, compress_results).
 */
import { Database } from "bun:sqlite";

const argv = process.argv.slice(2);
const GLOBAL_WITH_VALUE = new Set(["--db", "--thumbs", "--ffmpeg", "--ffprobe", "--threads"]);
const opts = new Map<string, string[]>();
const flags = new Set<string>();
let command = "";
const WITH_VALUE = new Set([
  ...GLOBAL_WITH_VALUE, "--root", "--only", "--image-threshold", "--video-threshold", "--prefer", "--avoid", "--exclude",
  "--ids", "--mode", "--groups", "--kind", "--batch", "--actions", "--path", "--preset", "--video-codec", "--hw", "--out",
  "--backup", "--min-saving", "--video-jobs", "--limit",
]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (WITH_VALUE.has(a)) {
    const list = opts.get(a) ?? [];
    list.push(argv[++i] ?? "");
    opts.set(a, list);
  } else if (a.startsWith("--")) flags.add(a);
  else if (!command) command = a;
}
const opt = (k: string) => opts.get(k)?.[0];
const emit = (ev: Record<string, unknown>) => process.stdout.write(JSON.stringify(ev) + "\n");
const sleep = (ms: number) => Bun.sleep(ms);
const started = Date.now();
const dbPath = opt("--db") ?? "data/ofs.db";
let db: Database | null = null;
try {
  db = new Database(dbPath, { readwrite: true, create: false });
  db.exec("PRAGMA busy_timeout=5000");
} catch {
  db = null;
}
process.on("SIGTERM", () => process.exit(130));
process.on("SIGINT", () => process.exit(130));

const SPEED = Number(process.env.FAKE_ENGINE_SPEED ?? "1");
const paths = db ? (db.query(`SELECT path FROM files ORDER BY random() LIMIT 400`).all() as { path: string }[]).map((r) => r.path) : ["D:\\Photos\\IMG_0001.JPG"];
const randPath = () => paths[Math.floor(Math.random() * paths.length)]!;

async function stage(name: string, label: string, total: number | null, ms: number, bytesPer = 0) {
  emit({ type: "stage", stage: name, label });
  const steps = Math.max(1, Math.round((ms / 200) / SPEED));
  const t = total ?? Math.round(1000 + Math.random() * 4000);
  for (let s = 1; s <= steps; s++) {
    await sleep(200);
    const done = Math.round((t * s) / steps);
    emit({
      type: "progress", stage: name, done, total, bytes: bytesPer ? done * bytesPer : null,
      bytes_total: bytesPer && total ? total * bytesPer : null, current: randPath(), rate: Math.round((t / (ms / 1000)) * 10) / 10,
    });
    if (s === Math.round(steps / 2) && Math.random() < 0.6) emit({ type: "log", level: "info", msg: `${label}: ${done.toLocaleString()} done` });
  }
}

const count = (sql: string, ...p: unknown[]) => (db ? ((db.query(sql).get(...(p as never[])) as { n: number } | null)?.n ?? 0) : 0);

async function scan() {
  const files = count(`SELECT COUNT(*) AS n FROM files`) || 2000;
  await stage("walk", "Walking folders", null, 2400);
  emit({ type: "log", level: "info", msg: `found ${files.toLocaleString()} media files in ${count(`SELECT COUNT(*) AS n FROM roots`)} roots` });
  await stage("index", "Indexing changes", files, 1600);
  await stage("partial-hash", "Hashing first/last 64 KiB", Math.round(files * 0.4), 1800, 131072);
  await stage("full-hash", "Full hashing size collisions", Math.round(files * 0.15), 2400, 4_200_000);
  emit({ type: "log", level: "warn", msg: `cannot read ${randPath()}: permission denied` });
  await stage("analyze", "Analyzing media (decode, pHash, sharpness)", Math.round(files * 0.3), 3600);
  await stage("similar", "Matching perceptual hashes", files, 1600);
  await stage("groups", "Building groups & ranking", null, 1000);
  await stage("thumbs", "Generating thumbnails", 420, 1400);
  const g = (k: string) => count(`SELECT COUNT(*) AS n FROM groups WHERE kind = ?`, k);
  emit({
    type: "result", command: "scan", files, new: 12, changed: 3, removed: 1,
    images: count(`SELECT COUNT(*) AS n FROM files WHERE kind='image'`), videos: count(`SELECT COUNT(*) AS n FROM files WHERE kind='video'`),
    bytes: count(`SELECT COALESCE(SUM(size),0) AS n FROM files`), groups: { exact: g("exact"), similar: g("similar"), burst: g("burst") },
    reclaim_bytes: count(`SELECT COALESCE(SUM(reclaim_bytes),0) AS n FROM groups WHERE status='pending'`), errors: count(`SELECT COUNT(*) AS n FROM files WHERE error IS NOT NULL`),
  });
}

async function apply() {
  const mode = opt("--mode") ?? "quarantine";
  const dry = flags.has("--dry-run");
  const groupIds = opt("--groups")?.split(",").map(Number) ?? null;
  const kind = opt("--kind") ?? "all";
  const batch = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  emit({ type: "stage", stage: "apply", label: dry ? "Dry run" : `Removing files (${mode})` });
  if (!db) throw new Error("database not found");
  const where = groupIds ? `g.id IN (${groupIds.map(() => "?").join(",")})` : kind === "all" ? `1=1` : `g.kind = ?`;
  const params = groupIds ?? (kind === "all" ? [] : [kind]);
  const rows = db
    .query(
      `SELECT g.id AS gid, f.path, f.size, COALESCE(f.decision, gm.auto_action) AS eff,
              (SELECT SUM(CASE WHEN COALESCE(f2.decision, gm2.auto_action)='keep' THEN 1 ELSE 0 END) FROM group_members gm2 JOIN files f2 ON f2.id=gm2.file_id WHERE gm2.group_id=g.id) AS keeps
         FROM groups g JOIN group_members gm ON gm.group_id = g.id JOIN files f ON f.id = gm.file_id
        WHERE g.status = 'pending' AND ${where}`,
    )
    .all(...(params as never[])) as { gid: number; path: string; size: number; eff: string; keeps: number }[];
  const refused = new Set(rows.filter((r) => !r.keeps).map((r) => r.gid));
  for (const gid of refused) emit({ type: "log", level: "warn", msg: `group ${gid}: every member is marked remove — skipped` });
  const todo = rows.filter((r) => r.eff === "remove" && !refused.has(r.gid));
  let bytes = 0;
  const ins = db.prepare(`INSERT INTO actions (batch, op, src_path, dst_path, size, group_id, at, state) VALUES (?,?,?,?,?,?,?,?)`);
  for (let i = 0; i < todo.length; i++) {
    const r = todo[i]!;
    await sleep(Math.max(5, 60 / SPEED));
    bytes += r.size;
    const dst = mode === "quarantine" ? `${r.path.slice(0, 2)}\\.ofs-quarantine\\${batch}\\${r.path.slice(3)}` : null;
    const status = dry ? `would-${mode}` : mode === "quarantine" ? "quarantined" : mode === "recycle" ? "recycled" : "deleted";
    emit({ type: "item", command: "apply", path: r.path, status, size: r.size, dst });
    if (i % 5 === 0) emit({ type: "progress", stage: "apply", done: i + 1, total: todo.length, bytes, bytes_total: null, current: r.path, rate: 16 });
    if (!dry) ins.run(batch, mode, r.path, dst, r.size, r.gid, Date.now(), status);
  }
  if (!dry) {
    const touched = [...new Set(todo.map((r) => r.gid))];
    for (const gid of touched) db.query(`UPDATE groups SET status='applied' WHERE id=?`).run(gid);
  }
  emit({ type: "result", command: "apply", batch, removed: todo.length, bytes, skipped: refused.size, failed: 0, mode, dry_run: dry });
}

async function restoreOrPurge(cmd: "restore" | "purge") {
  if (!db) throw new Error("database not found");
  emit({ type: "stage", stage: cmd, label: cmd === "restore" ? "Restoring files" : "Purging quarantine" });
  const batch = opt("--batch");
  const ids = opt("--actions")?.split(",").map(Number);
  const rows = (ids
    ? db.query(`SELECT id, src_path, size FROM actions WHERE state='quarantined' AND id IN (${ids.map(() => "?").join(",")})`).all(...ids)
    : flags.has("--all")
      ? db.query(`SELECT id, src_path, size FROM actions WHERE state='quarantined'`).all()
      : db.query(`SELECT id, src_path, size FROM actions WHERE state='quarantined' AND batch=?`).all(batch ?? "")) as { id: number; src_path: string; size: number }[];
  let bytes = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    await sleep(40 / SPEED);
    bytes += r.size;
    const state = cmd === "restore" ? "restored" : "purged";
    db.query(`UPDATE actions SET state=? WHERE id=?`).run(state, r.id);
    emit({ type: "item", command: cmd, path: r.src_path, status: state, size: r.size });
    emit({ type: "progress", stage: cmd, done: i + 1, total: rows.length, bytes, bytes_total: null, current: r.src_path, rate: 25 });
  }
  emit({ type: "result", command: cmd, count: rows.length, bytes });
}

async function compress() {
  const dry = flags.has("--dry-run");
  const images = !flags.has("--no-images");
  const videos = !flags.has("--no-videos");
  const preset = opt("--preset") ?? "safe";
  const minSaving = Number(opt("--min-saving") ?? 10);
  emit({ type: "stage", stage: "collect", label: "Collecting files" });
  await sleep(600);
  const rows = db
    ? (db.query(`SELECT path, kind, format, size, mtime FROM files WHERE error IS NULL AND size > 0 AND is_raw = 0 ORDER BY random() LIMIT ?`).all(Number(opt("--limit") ?? 60)) as { path: string; kind: string; format: string; size: number; mtime: number }[])
    : [];
  const sel = rows.filter((r) => (r.kind === "image" ? images : videos));
  if (dry) {
    await stage("estimate", "Sampling & estimating", sel.length, 2500);
    const agg = (k: string) => {
      const c = count(`SELECT COUNT(*) AS n FROM files WHERE kind=? AND error IS NULL`, k);
      const b = count(`SELECT COALESCE(SUM(size),0) AS n FROM files WHERE kind=? AND error IS NULL`, k);
      const ratio = { lossless: 0.06, near: 0.22, safe: 0.33, max: 0.45 }[preset] ?? 0.3;
      return { count: c, bytes: b, candidates: Math.round(c * 0.7), est_saved: Math.round(b * ratio * (k === "video" && preset === "lossless" ? 0 : 1)) };
    };
    const im = images ? agg("image") : { count: 0, bytes: 0, candidates: 0, est_saved: 0 };
    const vi = videos && preset !== "lossless" ? agg("video") : { count: 0, bytes: 0, candidates: 0, est_saved: 0 };
    emit({ type: "result", command: "compress", estimate: true, images: im, videos: vi, est_saved: im.est_saved + vi.est_saved });
    return;
  }
  const gate = { lossless: [100, 100], near: [90, 97], safe: [85, 95], max: [78, 92] }[preset] ?? [85, 95];
  let done = 0, skipped = 0, failed = 0, src = 0, out = 0;
  const run = `c-${Date.now().toString(36)}`;
  const up = db?.prepare(
    `INSERT INTO compress_results (path, out_path, kind, status, reason, src_size, src_mtime, new_size, new_mtime, metric, score, setting, elapsed_ms, run_id, at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(path) DO UPDATE SET status=excluded.status, reason=excluded.reason, new_size=excluded.new_size, metric=excluded.metric,
       score=excluded.score, setting=excluded.setting, run_id=excluded.run_id, at=excluded.at`,
  );
  for (const kind of ["image", "video"] as const) {
    const list = sel.filter((r) => r.kind === kind);
    if (!list.length) continue;
    emit({ type: "stage", stage: kind === "image" ? "images" : "videos", label: kind === "image" ? "Compressing images" : "Compressing videos" });
    for (let i = 0; i < list.length; i++) {
      const r = list[i]!;
      await sleep((kind === "image" ? 140 : 420) / SPEED);
      const roll = Math.random();
      const metric = kind === "image" ? "ssimulacra2" : "vmaf";
      const setting = kind === "image" ? (r.format === "png" ? "oxipng -o4 (lossless)" : "jpegli q84") : "hevc_nvenc cq 26 p6";
      let ev: Record<string, unknown>;
      if (roll < 0.68) {
        const ns = Math.round(r.size * (0.4 + Math.random() * 0.4));
        const score = kind === "image" ? gate[0]! + Math.random() * 5 : gate[1]! + Math.random() * 2.5;
        ev = { status: "done", src_size: r.size, new_size: ns, metric, score: Math.round(score * 10) / 10, setting, reason: null };
        done++; src += r.size; out += ns;
      } else if (roll < 0.92) {
        ev = { status: "skipped", src_size: r.size, new_size: null, metric, score: null, setting: null, reason: `saving ${Math.round(Math.random() * minSaving)}% below minimum ${minSaving}%` };
        skipped++;
      } else {
        ev = { status: "failed", src_size: r.size, new_size: null, metric: null, score: null, setting: null, reason: "decoder error: truncated file" };
        failed++;
      }
      emit({ type: "item", command: "compress", kind, path: r.path, ...ev });
      emit({ type: "progress", stage: kind === "image" ? "images" : "videos", done: i + 1, total: list.length, bytes: src, bytes_total: null, current: r.path, rate: kind === "image" ? 7.1 : 2.4 });
      up?.run(r.path, ev.status === "done" ? r.path : null, kind, ev.status as string, (ev.reason as string) ?? null, r.size, r.mtime, (ev.new_size as number) ?? null, ev.status === "done" ? Date.now() : null, (ev.metric as string) ?? null, (ev.score as number) ?? null, (ev.setting as string) ?? null, 300, run, Date.now());
    }
  }
  emit({ type: "result", command: "compress", processed: sel.length, done, skipped, failed, src_bytes: src, new_bytes: out, saved_bytes: src - out });
}

async function main() {
  switch (command) {
    case "init":
      emit({ type: "result", command: "init", schema_version: 1, fake: true });
      break;
    case "doctor":
      emit({
        type: "result", command: "doctor", fake_engine: true,
        ffmpeg: { found: true, path: "ffmpeg", version: "7.1" }, ffprobe: { found: true, path: "ffprobe", version: "7.1" }, libvmaf: true,
        encoders: { libx264: true, libx265: true, libsvtav1: true, hevc_nvenc: true, av1_nvenc: false, hevc_qsv: false, hevc_amf: false },
        hw: { nvenc: true, qsv: false, amf: false }, gpu: "Fake GPU 9000", cpus: navigator.hardwareConcurrency,
      });
      break;
    case "scan":
      await scan();
      break;
    case "regroup":
      await stage("groups", "Rebuilding groups", null, 1800);
      emit({ type: "result", command: "regroup", groups: { exact: count(`SELECT COUNT(*) AS n FROM groups WHERE kind='exact'`), similar: count(`SELECT COUNT(*) AS n FROM groups WHERE kind='similar'`), burst: count(`SELECT COUNT(*) AS n FROM groups WHERE kind='burst'`) } });
      break;
    case "thumbs":
      emit({ type: "stage", stage: "thumbs", label: "Generating thumbnails" });
      await sleep(100);
      emit({ type: "result", command: "thumbs", made: 0, failed: (opt("--ids") ?? "").split(",").filter(Boolean).length });
      break;
    case "apply":
      await apply();
      break;
    case "restore":
    case "purge":
      await restoreOrPurge(command);
      break;
    case "compress":
      await compress();
      break;
    default:
      emit({ type: "error", msg: `unknown command '${command}'` });
      process.exit(1);
  }
  emit({ type: "done", command, elapsed_ms: Date.now() - started });
}

main().catch((err) => {
  emit({ type: "error", msg: String((err as Error)?.message ?? err) });
  process.exit(1);
});
