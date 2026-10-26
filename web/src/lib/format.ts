import type { FileRow, Job } from "./types";

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export function bytes(n: number | null | undefined, digits?: number): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const neg = n < 0;
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1000 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  const d = digits ?? (i === 0 ? 0 : v >= 100 ? 0 : v >= 10 ? 1 : 2);
  return `${neg ? "-" : ""}${v.toFixed(d)} ${UNITS[i]}`;
}

const nf = new Intl.NumberFormat("en-US");
export function num(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return nf.format(Math.round(n));
}

export function compact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (Math.abs(n) < 10_000) return nf.format(Math.round(n));
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

export function pct(part: number, whole: number, digits = 0): string {
  if (!whole) return "0%";
  return `${((part / whole) * 100).toFixed(digits)}%`;
}

export function duration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

export function elapsed(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const s = ms / 1000;
  if (s < 1) return `${Math.round(ms)} ms`;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const dtf = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const df = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" });
export function dateTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return dtf.format(new Date(ms));
}
export function date(ms: number | null | undefined): string {
  if (!ms) return "—";
  return df.format(new Date(ms));
}

export function ago(ms: number | null | undefined): string {
  if (!ms) return "never";
  const d = Date.now() - ms;
  if (d < 0) return "just now";
  const s = d / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
  return date(ms);
}

export function rate(r: number | null | undefined, unit = "files/s"): string {
  if (r === null || r === undefined || !Number.isFinite(r)) return "";
  return `${r >= 100 ? compact(r) : r.toFixed(r >= 10 ? 0 : 1)} ${unit}`;
}

export function eta(done: number | null | undefined, total: number | null | undefined, ratePerSec: number | null | undefined): string {
  if (!total || done === null || done === undefined || !ratePerSec || ratePerSec <= 0) return "";
  const left = (total - done) / ratePerSec;
  if (!Number.isFinite(left) || left < 0) return "";
  return `~${elapsed(left * 1000)} left`;
}

export function resolution(f: Pick<FileRow, "width" | "height">): string {
  return f.width && f.height ? `${f.width}×${f.height}` : "—";
}

export function megapixels(f: Pick<FileRow, "width" | "height">): string {
  return f.width && f.height ? `${((f.width * f.height) / 1e6).toFixed(1)} MP` : "";
}

export function bitrate(b: number | null | undefined): string {
  if (!b) return "";
  return b >= 1e6 ? `${(b / 1e6).toFixed(b >= 1e7 ? 0 : 1)} Mb/s` : `${Math.round(b / 1e3)} kb/s`;
}

export function codecLabel(c: string | null | undefined): string {
  if (!c) return "";
  const m: Record<string, string> = { h264: "H.264", hevc: "HEVC", h265: "HEVC", av1: "AV1", vp9: "VP9", vp8: "VP8", mpeg4: "MPEG-4", prores: "ProRes", aac: "AAC" };
  return m[c.toLowerCase()] ?? c.toUpperCase();
}

export function formatLabel(f: Pick<FileRow, "format" | "ext">): string {
  const fmt = (f.format || f.ext || "").toLowerCase();
  if (fmt === "raw") return (f.ext || "raw").toUpperCase();
  return fmt.toUpperCase();
}

/** Batch ids look like 20261025-101500 → a Date. */
export function batchDate(batch: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(batch);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

export const JOB_LABEL: Record<string, string> = {
  scan: "Scan",
  regroup: "Regroup",
  apply: "Apply removals",
  restore: "Restore",
  purge: "Purge",
  compress: "Compress",
  "compress-estimate": "Compression estimate",
};

export function jobLabel(j: Pick<Job, "type">) {
  return JOB_LABEL[j.type] ?? j.type;
}

export function jobDuration(j: Job): string {
  if (!j.started_at) return "—";
  return elapsed((j.finished_at ?? Date.now()) - j.started_at);
}

type AnyRec = Record<string, unknown>;
const n = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0));

export function summaryText(j: Job): string {
  const s = j.summary as AnyRec | null;
  if (!s) return "";
  switch (j.type) {
    case "scan": {
      const g = (s.groups ?? {}) as AnyRec;
      const groups = n(g.exact) + n(g.similar) + n(g.burst);
      return `${num(n(s.files))} files · ${num(groups)} groups · ${bytes(n(s.reclaim_bytes))} reclaimable${n(s.errors) ? ` · ${num(n(s.errors))} errors` : ""}`;
    }
    case "regroup": {
      const g = (s.groups ?? {}) as AnyRec;
      return `${num(n(g.exact))} exact · ${num(n(g.similar))} similar · ${num(n(g.burst))} burst`;
    }
    case "apply":
      return `${s.dry_run ? "would remove" : "removed"} ${num(n(s.removed))} files (${bytes(n(s.bytes))})${n(s.skipped) ? ` · ${num(n(s.skipped))} skipped` : ""}${n(s.failed) ? ` · ${num(n(s.failed))} failed` : ""}${s.batch ? ` · batch ${s.batch}` : ""}`;
    case "compress":
      return `${num(n(s.done))} done · ${num(n(s.skipped))} skipped · ${num(n(s.failed))} failed · saved ${bytes(n(s.saved_bytes))}`;
    case "compress-estimate":
      return `estimated saving ${bytes(n(s.est_saved))}`;
    case "restore":
    case "purge":
      return s.count !== undefined ? `${num(n(s.count))} files${s.bytes ? ` (${bytes(n(s.bytes))})` : ""}` : "";
    default:
      return "";
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}
