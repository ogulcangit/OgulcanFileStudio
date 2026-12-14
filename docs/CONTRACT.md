# OgulcanFileStudio — component contract

Three parts, one SQLite database:

| Part | Tech | Owns |
|------|------|------|
| `engine/` | Rust, binary `ofs` (`engine/target/release/ofs.exe`) | Walking, hashing, media analysis, duplicate grouping, quality ranking, thumbnails, removal (quarantine/recycle/delete), compression. **All heavy work.** Creates and migrates the DB schema. |
| `server/` | Bun + TypeScript (`bun:sqlite`) | Local HTTP API on `http://127.0.0.1:9540`. Reads the DB, writes only small user decisions (`files.decision`, `groups.status`, `jobs`), spawns `ofs` for every heavy operation, relays its JSON-line events over SSE, serves thumbnails/media and the built UI. |
| `web/` | React 19 + Tailwind CSS v4 + Vite | The UI. Talks only to the server API. |

Data directory (default `<repo>/data/`, gitignored): `ofs.db`, `thumbs/`, `settings.json`, `logs/`.

---

## 1. Engine CLI (`ofs`)

Every command prints **JSON lines on stdout** (one event per line, see §2) and exits `0` on success, `1` on fatal error (after printing a `{"type":"error"}` event), `130` when interrupted.

Global options (before or after the subcommand):

| Option | Default | Meaning |
|--------|---------|---------|
| `--db <path>` | `data/ofs.db` | SQLite database |
| `--thumbs <dir>` | `<db dir>/thumbs` | Thumbnail cache |
| `--ffmpeg <path>` / `--ffprobe <path>` | `ffmpeg` / `ffprobe` on PATH | |
| `--threads <n>` | all logical CPUs | CPU worker threads (0 = auto) |

Subcommands:

```
ofs init                                   create/migrate schema, print {"type":"result","command":"init",...}
ofs doctor                                 tool check (ffmpeg, encoders, libvmaf) -> result event
ofs scan [--root <dir>]...                 add roots (if given) then rescan ALL roots in DB
         [--only <dir>]...                 rescan only these roots
         [--image-threshold 8] [--video-threshold 10]
         [--prefer <dir>]... [--avoid <dir>]...
         [--sniff]                         also detect media without/with wrong extension by magic bytes
         [--exclude <glob>]...
         [--no-similar]                    exact duplicates only (skip perceptual analysis)
ofs regroup [--image-threshold N] [--video-threshold N] [--prefer <dir>]... [--avoid <dir>]...
                                           rebuild groups from existing analysis (seconds, no disk scan)
ofs thumbs [--ids 1,2,3]                   make missing thumbnails (default: all group members)
ofs apply --mode quarantine|recycle|delete
          [--groups 1,2,3 | --kind exact|similar|burst|all]  [--dry-run]
                                           remove every group member whose effective action is "remove"
ofs restore (--batch <id> | --actions 1,2,3)   move quarantined files back
ofs purge   (--batch <id> | --all)             permanently delete quarantined files
ofs compress [--path <dir|file>]...        compress these paths (walked recursively)
             [--from-db]                   or: every non-missing file in the DB (default if no --path)
             --preset lossless|near|safe|max   (default safe)
             [--no-images] [--no-videos]
             [--video-codec hevc|av1]      (default hevc)
             [--hw auto|nvenc|qsv|amf|cpu] (default auto)
             [--mode replace|mirror] [--out <dir>]   (mirror requires --out)
             [--backup quarantine|none]    replace mode: keep originals in quarantine (default quarantine)
             [--min-saving 10]             percent; smaller wins are discarded, original kept
             [--video-jobs 2] [--limit N] [--force] [--dry-run]
                                           --dry-run = fast estimate only, nothing is written
ofs probe <file>                           analyze one file, print {"type":"result","command":"probe","file":{...}}
```

Presets (the quality floor is enforced per file by measurement, not by encoder settings):

| Preset | Max loss | Image gate (SSIMULACRA2 on full-res tiles) | Video gate (VMAF) |
|--------|----------|-------------------------------------------|-------------------|
| `lossless` | 0 % | bit-exact pixels only (PNG optimize, JPEG Huffman/progressive re-pack) | videos skipped |
| `near` | ≈2 % | ≥ 90 | ≥ 97 |
| `safe` (default) | ≈5 % | ≥ 85 | ≥ 95 |
| `max` | ≤10 % (hard floor) | ≥ 78 | ≥ 92 |

## 2. Engine events (stdout JSON lines)

```jsonc
{"type":"stage","stage":"walk","label":"Walking folders"}
{"type":"progress","stage":"walk","done":12345,"total":null,"bytes":987654321,"bytes_total":null,"current":"D:\\Photos\\a.jpg","rate":4100.5}
{"type":"log","level":"info","msg":"..."}                 // level: info | warn | error
{"type":"item","command":"compress","kind":"image","path":"D:\\a.jpg","status":"done","src_size":5242880,"new_size":2097152,"metric":"ssimulacra2","score":88.2,"setting":"mozjpeg q84","reason":null}
{"type":"item","command":"apply","path":"D:\\b.jpg","status":"quarantined","size":123,"dst":"D:\\.ofs-quarantine\\20261025-101500\\Photos\\b.jpg"}
{"type":"result","command":"scan", ...summary...}
{"type":"error","msg":"..."}
{"type":"done","command":"scan","elapsed_ms":81234}
```

Stages: scan → `walk`, `index`, `partial-hash`, `full-hash`, `analyze`, `similar`, `groups`, `thumbs`. compress → `collect`, `images`, `videos` (or `estimate`). apply/restore/purge → `apply` / `restore` / `purge`. `total` may be `null` while unknown. Progress events are throttled (≈5/s per stage).

Result summaries:

* scan: `{"files":n,"new":n,"changed":n,"removed":n,"images":n,"videos":n,"bytes":n,"groups":{"exact":n,"similar":n,"burst":n},"reclaim_bytes":n,"errors":n}`
* compress: `{"processed":n,"done":n,"skipped":n,"failed":n,"src_bytes":n,"new_bytes":n,"saved_bytes":n}`
* compress `--dry-run`: `{"estimate":true,"images":{"count":n,"bytes":n,"candidates":n,"est_saved":n},"videos":{...same...},"est_saved":n}`
* apply: `{"batch":"20261025-101500","removed":n,"bytes":n,"skipped":n,"failed":n,"mode":"quarantine"}`

## 3. Database schema (SQLite, WAL, created by `ofs init`)

```sql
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
```

Server write rules: use `PRAGMA busy_timeout=5000`; only touch `files.decision`, `groups.status`, `groups.reclaim_bytes` (recompute after decision changes), and `jobs`. Never run two engine jobs that write the DB at the same time — the server keeps one job queue (thumbs-on-demand may run alongside).

## 4. Server HTTP API (`http://127.0.0.1:9540`, JSON unless noted)

| Method & path | Body / query | Response |
|---|---|---|
| `GET /api/health` | | `{ok:true, version, engine:{path, found}}` |
| `GET /api/doctor` | `?refresh=1` | engine `doctor` result (cached) |
| `GET /api/settings` / `PUT /api/settings` | Settings | Settings |
| `GET /api/roots` | | `Root[]` |
| `POST /api/roots` | `{path}` | `Root` (adds without scanning) |
| `DELETE /api/roots/:id` | | `{ok}` (removes root + its file rows; never touches disk) |
| `GET /api/fs/list` | `?path=` (omit → drives) | `{path, parent, entries:[{name,path,isDir}]}` (directories only + media count hint optional) |
| `POST /api/scan` | `{roots?: string[], only?: string[]}` | `{jobId}` |
| `POST /api/regroup` | `{}` | `{jobId}` |
| `GET /api/jobs` | | `Job[]` (newest first, 50) |
| `GET /api/jobs/:id` | | `Job` incl. recent events |
| `POST /api/jobs/:id/cancel` | | `{ok}` |
| `GET /api/events` | SSE | `event: engine` data `{jobId, ...engineEvent}`; `event: job` data `Job` |
| `GET /api/stats` | | Stats (below) |
| `GET /api/groups` | `?kind=exact|similar|burst|all&media=image|video|all&status=pending|applied|ignored|all&sort=reclaim|size|count|confidence&page=1&pageSize=24&q=` | `{total, page, pageSize, items: Group[]}` with members inline |
| `GET /api/groups/:id` | | `Group` |
| `POST /api/groups/:id/status` | `{status}` | `Group` |
| `POST /api/groups/:id/keep-only` | `{fileId}` | `Group` (that file keep, others remove) |
| `POST /api/groups/:id/reset` | | `Group` (clear decisions → auto) |
| `POST /api/files/:id/decision` | `{decision: 'keep'|'remove'|null}` | `Group[]` affected |
| `POST /api/apply` | `{mode, groupIds?: number[], kind?: 'exact'|'similar'|'burst'|'all', dryRun?: boolean}` | `{jobId}` |
| `GET /api/thumb/:fileId` | | `image/jpeg` (generates on demand via `ofs thumbs --ids`) |
| `GET /api/media/:fileId` | Range supported | original bytes (for preview/playback) |
| `GET /api/issues` | `?type=error|tiny|blurry|empty&page=&pageSize=` | `{total, items: FileRow[]}` |
| `POST /api/compress/estimate` | CompressOptions | `{jobId}` (engine `--dry-run`) |
| `POST /api/compress/run` | CompressOptions | `{jobId}` |
| `GET /api/compress/results` | `?status=done|skipped|failed|all&kind=&page=&pageSize=` | `{total, totals:{done,skipped,failed,src_bytes,new_bytes,saved_bytes}, items}` |
| `GET /api/quarantine` | | `{batches:[{batch, count, bytes, at, states}], items?}` (`?batch=` for items) |
| `POST /api/quarantine/restore` | `{batch?: string, actionIds?: number[]}` | `{jobId}` |
| `POST /api/quarantine/purge` | `{batch?: string, all?: boolean}` | `{jobId}` |

Types:

```ts
type Settings = {
  preferPaths: string[]; avoidPaths: string[];   // keeper preference / removal preference
  imageThreshold: number; videoThreshold: number; // perceptual distance (default 8 / 10)
  threads: number; videoJobs: number;             // 0 = auto / default 2
  hw: 'auto'|'nvenc'|'qsv'|'amf'|'cpu'; videoCodec: 'hevc'|'av1';
  removeMode: 'quarantine'|'recycle'|'delete';    // default quarantine
  sniff: boolean; excludes: string[];
};
type CompressOptions = {
  paths?: string[]; preset: 'lossless'|'near'|'safe'|'max';
  images: boolean; videos: boolean; videoCodec?: 'hevc'|'av1'; hw?: string;
  mode: 'replace'|'mirror'; out?: string; backup: 'quarantine'|'none'; minSaving: number; limit?: number;
};
type FileRow = { id, path, dir, name, ext, kind, format, size, mtime, width, height, duration, fps, bitrate,
  vcodec, acodec, bit_depth, hdr, taken_at, camera, has_gps, has_exif, jpeg_quality, sharpness, quality, error, decision };
type Member = FileRow & { rank, score, distance, exact_of_keeper, auto_action, reasons: string[], effective: 'keep'|'remove' };
type Group = { id, kind, media, member_count, total_bytes, reclaim_bytes, keeper_id, confidence, status, members: Member[] };
type Stats = { files:{ image:{count,bytes}, video:{count,bytes}, total:{count,bytes} }, roots:number,
  groups:{ exact:{count,reclaim}, similar:{count,reclaim}, burst:{count,reclaim} },
  issues:number, quarantine:{count,bytes}, compress:{done,skipped,failed,saved_bytes}, lastScanAt:number|null };
type Job = { id, type, status, args, created_at, started_at, finished_at, last_event, summary, error };
```
