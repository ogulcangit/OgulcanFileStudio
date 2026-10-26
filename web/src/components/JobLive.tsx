import { Check, CircleX, Minus, Terminal } from "lucide-react";
import { useEffect, useRef } from "react";
import { bytes, elapsed, eta, num, rate } from "../lib/format";
import { useNow } from "../lib/hooks";
import type { LiveJob, LogLine } from "../lib/live";
import type { StageInfo } from "../lib/types";
import { cx, EmptyState, Progress, Spinner } from "./ui";

export type StageDef = { key: string; label: string; unit?: string };

export const SCAN_STAGES: StageDef[] = [
  { key: "walk", label: "Walk", unit: "files" },
  { key: "index", label: "Index", unit: "files" },
  { key: "partial-hash", label: "Partial hash", unit: "files" },
  { key: "full-hash", label: "Full hash", unit: "files" },
  { key: "analyze", label: "Analyze", unit: "files" },
  { key: "similar", label: "Similar", unit: "files" },
  { key: "groups", label: "Groups", unit: "groups" },
  { key: "thumbs", label: "Thumbs", unit: "thumbs" },
];

export const COMPRESS_STAGES: StageDef[] = [
  { key: "collect", label: "Collect", unit: "files" },
  { key: "images", label: "Images", unit: "images" },
  { key: "videos", label: "Videos", unit: "videos" },
];

type StepState = "pending" | "active" | "done" | "skipped" | "stopped";

export function stageFraction(s: StageInfo | undefined | null): number | null {
  if (!s) return null;
  if (s.total && s.total > 0 && s.done !== null) return Math.min(1, s.done / s.total);
  if (s.bytes_total && s.bytes_total > 0 && s.bytes !== null) return Math.min(1, s.bytes / s.bytes_total);
  return null;
}

function stepStates(live: LiveJob | null, defs: StageDef[]): StepState[] {
  if (!live) return defs.map(() => "pending");
  const st = live.job.status;
  const seen = defs.map((d) => d.key in live.stages);
  const cur = live.currentStage ? defs.findIndex((d) => d.key === live.currentStage) : -1;
  const maxSeen = seen.lastIndexOf(true);
  return defs.map((_, i) => {
    if (st === "done") return i <= maxSeen || seen[i] ? "done" : "skipped";
    if (st === "queued") return "pending";
    if (i === cur) return st === "running" ? "active" : "stopped";
    if (i < cur || (seen[i] && i < maxSeen)) return "done";
    return "pending";
  });
}

export function StageStepper({ live, stages }: { live: LiveJob | null; stages: StageDef[] }) {
  const states = stepStates(live, stages);
  return (
    <ol className="grid gap-1" style={{ gridTemplateColumns: `repeat(${stages.length}, minmax(0, 1fr))` }}>
      {stages.map((d, i) => {
        const s = states[i]!;
        const info = live?.stages[d.key];
        const frac = stageFraction(info);
        return (
          <li key={d.key} className="relative flex min-w-0 flex-col items-center text-center">
            {i > 0 && (
              <span className={cx("absolute top-3.5 right-1/2 h-px w-[calc(100%+0.25rem)]", s === "pending" || s === "skipped" ? "bg-line-strong" : "bg-accent/60")} aria-hidden />
            )}
            <span
              className={cx(
                "relative z-10 flex size-7 items-center justify-center rounded-full border text-[11px] font-semibold tabular transition-colors",
                s === "done" && "border-accent/60 bg-accent/20 text-accent-2",
                s === "active" && "border-accent bg-accent text-white shadow-[0_0_0_4px_rgba(91,140,255,0.18)]",
                s === "pending" && "border-line-strong bg-panel-2 text-faint",
                s === "skipped" && "border-line bg-panel-2 text-faint",
                s === "stopped" && "border-remove/60 bg-remove/15 text-remove",
              )}
            >
              {s === "done" ? <Check className="size-3.5" /> : s === "active" ? <Spinner className="size-3.5 text-white" /> : s === "skipped" ? <Minus className="size-3.5" /> : s === "stopped" ? <CircleX className="size-3.5" /> : i + 1}
            </span>
            <span className={cx("mt-1.5 w-full truncate text-[11px] font-medium", s === "active" ? "text-fg" : s === "done" ? "text-fg-2" : "text-faint")}>{d.label}</span>
            <span className="h-4 w-full truncate text-[10px] text-muted tabular">
              {s === "active" ? (frac !== null ? `${Math.round(frac * 100)}%` : info?.done ? num(info.done) : "…") : s === "done" && info?.done ? num(info.done) : ""}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function StageDetail({ info, label, unit = "files", running }: { info: StageInfo | null | undefined; label?: string | null; unit?: string; running: boolean }) {
  const now = useNow(1000);
  if (!info) return null;
  const frac = stageFraction(info);
  return (
    <div className="rounded-lg border border-line bg-panel-2/60 p-3.5">
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0 truncate text-[13px] font-medium text-fg">{label ?? info.label ?? info.stage}</div>
        <div className="shrink-0 text-xs text-muted tabular">
          {frac !== null ? `${(frac * 100).toFixed(frac < 0.1 ? 1 : 0)}%` : running ? (info.done === null ? "starting…" : "counting…") : ""}
        </div>
      </div>
      <Progress value={running ? frac : (frac ?? 1)} className="mt-2.5" height="h-2" />
      <div className="mt-2.5 flex flex-wrap gap-x-5 gap-y-1 text-xs text-fg-2 tabular">
        {info.done !== null && (
          <span>
            <span className="text-muted">{unit}:</span> {num(info.done)}
            {info.total ? ` / ${num(info.total)}` : ""}
          </span>
        )}
        {info.bytes ? (
          <span>
            <span className="text-muted">data:</span> {bytes(info.bytes)}
            {info.bytes_total ? ` / ${bytes(info.bytes_total)}` : ""}
          </span>
        ) : null}
        {info.rate ? (
          <span>
            <span className="text-muted">rate:</span> {rate(info.rate, `${unit}/s`)}
          </span>
        ) : null}
        {running && info.total ? <span className="text-muted">{eta(info.done, info.total, info.rate)}</span> : null}
        <span className="text-muted">{elapsed(now - info.started_at)} in stage</span>
      </div>
      {info.current && (
        <div className="mt-2 truncate-start font-mono text-[11px] text-muted" title={info.current}>
          {info.current}
        </div>
      )}
    </div>
  );
}

const LEVEL: Record<string, string> = {
  error: "text-remove",
  warn: "text-warn",
  info: "text-fg-2",
};

export function LogFeed({ lines, className, empty = "No log output yet" }: { lines: LogLine[]; className?: string; empty?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      className={cx("overflow-auto rounded-lg border border-line bg-[#0b0c0f] p-2 font-mono text-[11px] leading-[1.6]", className)}
    >
      {lines.length === 0 ? (
        <EmptyState icon={Terminal} title={empty} className="py-8" />
      ) : (
        lines.map((l, i) => (
          <div key={i} className="flex gap-2.5 px-1 hover:bg-white/[0.02]">
            <span className="shrink-0 text-faint tabular">{new Date(l.at).toLocaleTimeString("en-GB")}</span>
            <span className={cx("w-9 shrink-0 uppercase", LEVEL[l.level] ?? "text-muted")}>{l.stream === "stderr" ? "err" : l.level}</span>
            <span className={cx("min-w-0 break-all whitespace-pre-wrap", l.level === "error" ? "text-remove" : l.level === "warn" ? "text-[#e7c873]" : "text-fg-2")}>{l.msg}</span>
          </div>
        ))
      )}
    </div>
  );
}
