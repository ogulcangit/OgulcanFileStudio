import type { Doctor } from "./types";

export type Check = { key: string; label: string; ok: boolean | null; detail?: string };

/** Depth-first search for the first key matching one of `names` (case-insensitive). */
function findKey(obj: unknown, names: string[], depth = 0): unknown {
  if (!obj || typeof obj !== "object" || depth > 4) return undefined;
  const lower = names.map((n) => n.toLowerCase());
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (lower.includes(k.toLowerCase())) return v;
  }
  for (const v of Object.values(obj as Record<string, unknown>)) {
    if (v && typeof v === "object") {
      const r = findKey(v, names, depth + 1);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

function truthy(v: unknown): boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v > 0;
  if (typeof v === "string") return !/^(false|no|missing|none|0)$/i.test(v) && v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["found", "available", "ok", "supported", "enabled", "present"]) {
      if (typeof o[k] === "boolean") return o[k] as boolean;
    }
    return "path" in o || "version" in o ? true : null;
  }
  return null;
}

function detail(v: unknown): string | undefined {
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const parts = [o.version ? `v${o.version}` : null, typeof o.path === "string" ? o.path : null].filter(Boolean);
    return parts.length ? parts.join(" · ") : undefined;
  }
  return typeof v === "string" ? v : undefined;
}

function check(d: Doctor | undefined, key: string, label: string, names: string[]): Check {
  const v = d ? findKey(d, names) : undefined;
  return { key, label, ok: truthy(v), detail: detail(v) };
}

export function doctorChecks(d: Doctor | undefined): Check[] {
  return [
    check(d, "ffmpeg", "FFmpeg", ["ffmpeg"]),
    check(d, "nvenc", "NVENC", ["nvenc", "hevc_nvenc"]),
    check(d, "libvmaf", "libvmaf", ["libvmaf", "vmaf"]),
    check(d, "x265", "x265", ["libx265", "x265"]),
    check(d, "svtav1", "SVT-AV1", ["libsvtav1", "svtav1", "svt_av1", "svt-av1"]),
  ];
}

export function extraChecks(d: Doctor | undefined): Check[] {
  return [
    check(d, "ffprobe", "FFprobe", ["ffprobe"]),
    check(d, "qsv", "Intel QSV", ["qsv", "hevc_qsv"]),
    check(d, "amf", "AMD AMF", ["amf", "hevc_amf"]),
    check(d, "av1_nvenc", "AV1 NVENC", ["av1_nvenc"]),
    check(d, "x264", "x264", ["libx264", "x264"]),
  ];
}

export function hwAvailable(d: Doctor | undefined, hw: string): boolean | null {
  if (hw === "auto" || hw === "cpu") return true;
  return truthy(d ? findKey(d, [hw, `hevc_${hw}`]) : undefined);
}
