// API types — mirror docs/CONTRACT.md §4 (plus small server extensions marked "ext").

export type GroupKind = "exact" | "similar" | "burst";
export type MediaKind = "image" | "video";
export type GroupStatus = "pending" | "applied" | "ignored";
export type Decision = "keep" | "remove";
export type RemoveMode = "quarantine" | "recycle" | "delete";
export type Hw = "auto" | "nvenc" | "qsv" | "amf" | "cpu";
export type VideoCodec = "hevc" | "av1";
export type Preset = "lossless" | "near" | "safe" | "max";
export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type JobType = "scan" | "regroup" | "apply" | "restore" | "purge" | "compress" | "compress-estimate";

export type Settings = {
  preferPaths: string[];
  avoidPaths: string[];
  imageThreshold: number;
  videoThreshold: number;
  threads: number;
  videoJobs: number;
  hw: Hw;
  videoCodec: VideoCodec;
  removeMode: RemoveMode;
  sniff: boolean;
  excludes: string[];
};

export type CompressOptions = {
  paths?: string[];
  preset: Preset;
  images: boolean;
  videos: boolean;
  videoCodec?: VideoCodec;
  hw?: string;
  mode: "replace" | "mirror";
  out?: string;
  backup: "quarantine" | "none";
  minSaving: number;
  limit?: number;
  force?: boolean;
};

export type Health = {
  ok: boolean;
  version: string;
  engine: { path: string; found: boolean };
  db: { path: string; exists: boolean; ready: boolean };
  dataDir: string;
  thumbsDir: string;
  platform: string;
  runningJob: string | null;
};

export type Root = {
  id: number;
  path: string;
  added_at: number;
  last_scan_at: number | null;
  file_count: number;
  total_bytes: number;
};

export type FsEntry = { name: string; path: string; isDir: boolean };
export type FsListing = { path: string; parent: string | null; entries: FsEntry[] };

export type FileRow = {
  id: number;
  path: string;
  dir: string;
  name: string;
  ext: string;
  kind: MediaKind;
  format: string;
  size: number;
  mtime: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  fps: number | null;
  bitrate: number | null;
  vcodec: string | null;
  acodec: string | null;
  bit_depth: number | null;
  hdr: number | null;
  taken_at: number | null;
  camera: string | null;
  has_gps: number | null;
  has_exif: number | null;
  jpeg_quality: number | null;
  sharpness: number | null;
  quality: number | null;
  error: string | null;
  decision: Decision | null;
  is_raw?: number;
  pix_fmt?: string | null;
};

export type Member = FileRow & {
  rank: number;
  score: number;
  distance: number;
  exact_of_keeper: number;
  auto_action: Decision;
  reasons: string[];
  effective: Decision;
};

export type Group = {
  id: number;
  kind: GroupKind;
  media: MediaKind;
  member_count: number;
  total_bytes: number;
  reclaim_bytes: number;
  keeper_id: number;
  confidence: number;
  status: GroupStatus;
  members: Member[];
  warning?: string;
};

export type KindCount = { count: number; reclaim: number; bytes: number };
export type GroupPage = {
  total: number;
  page: number;
  pageSize: number;
  items: Group[];
  counts: Record<GroupKind | "all", KindCount>; // ext
};

export type Stats = {
  files: { image: { count: number; bytes: number }; video: { count: number; bytes: number }; total: { count: number; bytes: number } };
  roots: number;
  groups: Record<GroupKind, { count: number; reclaim: number }>;
  issues: number;
  quarantine: { count: number; bytes: number };
  compress: { done: number; skipped: number; failed: number; saved_bytes: number };
  lastScanAt: number | null;
  dbReady?: boolean;
};

export type EngineEvent = { type: string; [k: string]: unknown };

export type Job = {
  id: string;
  type: JobType;
  status: JobStatus;
  args: { argv?: string[]; body?: unknown } | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  last_event: EngineEvent | null;
  summary: EngineEvent | null;
  error: string | null;
};

export type StageInfo = {
  stage: string;
  label: string | null;
  started_at: number;
  done: number | null;
  total: number | null;
  bytes: number | null;
  bytes_total: number | null;
  current: string | null;
  rate: number | null;
};

export type JobDetail = Job & { events: EngineEvent[]; log: string[]; stages: StageInfo[]; queue_position: number | null };

export type IssueType = "error" | "empty" | "tiny" | "blurry";
export type IssuePage = {
  total: number;
  page: number;
  pageSize: number;
  items: FileRow[];
  counts: Record<IssueType | "any", number>;
  thresholds?: { tinyMaxSide: number; tinyVideoSeconds: number; blurrySharpness: number };
};

export type CompressResult = {
  id: number;
  path: string;
  out_path: string | null;
  kind: MediaKind;
  status: "done" | "skipped" | "failed";
  reason: string | null;
  src_size: number;
  src_mtime: number;
  new_size: number | null;
  new_mtime: number | null;
  metric: string | null;
  score: number | null;
  setting: string | null;
  elapsed_ms: number | null;
  run_id: string | null;
  at: number;
};
export type CompressTotals = { done: number; skipped: number; failed: number; src_bytes: number; new_bytes: number; saved_bytes: number };
export type CompressPage = { total: number; page: number; pageSize: number; totals: CompressTotals; items: CompressResult[] };

export type QuarantineBatch = {
  batch: string;
  count: number;
  bytes: number;
  at: number;
  last_at?: number;
  ops?: string[];
  states: Record<string, number>;
  quarantined_bytes?: number;
};
export type ActionRow = {
  id: number;
  batch: string;
  op: string;
  src_path: string;
  dst_path: string | null;
  size: number;
  group_id: number | null;
  at: number;
  state: string;
  error: string | null;
};
export type QuarantineResponse = {
  batches: QuarantineBatch[];
  batch?: string;
  items?: ActionRow[];
  itemsTotal?: number;
};

export type Doctor = Record<string, unknown> & {
  engine_found?: boolean;
  cached_at?: number | null;
  stale?: boolean;
  error?: string;
};
