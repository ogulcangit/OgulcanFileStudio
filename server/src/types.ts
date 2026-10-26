// Types shared by the server modules. They mirror docs/CONTRACT.md §4.

export type GroupKind = "exact" | "similar" | "burst";
export type MediaKind = "image" | "video";
export type GroupStatus = "pending" | "applied" | "ignored";
export type Decision = "keep" | "remove";
export type RemoveMode = "quarantine" | "recycle" | "delete";
export type Hw = "auto" | "nvenc" | "qsv" | "amf" | "cpu";
export type VideoCodec = "hevc" | "av1";
export type Preset = "lossless" | "near" | "safe" | "max";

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
  /** extension: pass --force (recompress files already optimized by ofs) */
  force?: boolean;
};

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type JobType =
  | "scan"
  | "regroup"
  | "apply"
  | "restore"
  | "purge"
  | "compress"
  | "compress-estimate";

export type EngineEvent = { type: string; [key: string]: unknown };

export type Job = {
  id: string;
  type: JobType;
  status: JobStatus;
  /** parsed JSON: { argv: string[], body: unknown } */
  args: unknown;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** parsed JSON of the most recent engine event */
  last_event: EngineEvent | null;
  /** parsed JSON of the engine `result` event */
  summary: EngineEvent | null;
  error: string | null;
};

export type Root = {
  id: number;
  path: string;
  added_at: number;
  last_scan_at: number | null;
  file_count: number;
  total_bytes: number;
};
