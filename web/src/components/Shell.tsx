import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  CircleCheck,
  CircleX,
  Copy,
  LayoutDashboard,
  ListChecks,
  ScanSearch,
  Settings as SettingsIcon,
  Shrink,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { bytes, compact, elapsed, eta, jobLabel, num, rate } from "../lib/format";
import { navigate, useNow, type Route } from "../lib/hooks";
import { getLive, isActive, useLive } from "../lib/live";
import { toast } from "../lib/toast";
import { stageFraction } from "./JobLive";
import { cx, Dot, IconButton, Progress, Spinner } from "./ui";

const NAV: { route: Route; label: string; icon: LucideIcon }[] = [
  { route: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { route: "scan", label: "Scan", icon: ScanSearch },
  { route: "duplicates", label: "Duplicates", icon: Copy },
  { route: "compress", label: "Compress", icon: Shrink },
  { route: "quarantine", label: "Quarantine", icon: Archive },
  { route: "issues", label: "Issues", icon: TriangleAlert },
  { route: "jobs", label: "Jobs", icon: ListChecks },
  { route: "settings", label: "Settings", icon: SettingsIcon },
];

export const PAGE_TITLE: Record<Route, string> = Object.fromEntries(NAV.map((n) => [n.route, n.label])) as Record<Route, string>;

export function Sidebar({ route }: { route: Route }) {
  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats, refetchInterval: 30_000 });
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, refetchInterval: 15_000 });
  const live = useLive();
  const s = stats.data;
  const pendingGroups = s ? s.groups.exact.count + s.groups.similar.count + s.groups.burst.count : 0;
  const badge: Partial<Record<Route, string | null>> = {
    duplicates: pendingGroups ? compact(pendingGroups) : null,
    issues: s?.issues ? compact(s.issues) : null,
    quarantine: s?.quarantine.count ? compact(s.quarantine.count) : null,
  };
  const engineOk = health.data?.engine.found;

  return (
    <aside className="flex w-[212px] shrink-0 flex-col border-r border-line bg-panel">
      <div className="flex h-13 items-center gap-2.5 border-b border-line px-4">
        <img src="/favicon.svg" alt="" className="size-6" />
        <div className="min-w-0 leading-tight">
          <div className="truncate text-[13px] font-semibold tracking-tight text-fg">OgulcanFileStudio</div>
          <div className="text-[10px] tracking-wide text-faint uppercase">Media library tools</div>
        </div>
      </div>
      <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
        {NAV.map((n) => {
          const active = route === n.route;
          return (
            <a
              key={n.route}
              href={n.route === "dashboard" ? "#/" : `#/${n.route}`}
              className={cx(
                "group flex h-8.5 items-center gap-2.5 rounded-md px-2.5 text-[13px] font-medium transition-colors",
                active ? "bg-accent/12 text-fg ring-1 ring-accent/25" : "text-fg-2 hover:bg-hover hover:text-fg",
              )}
              aria-current={active ? "page" : undefined}
            >
              <n.icon className={cx("size-4 shrink-0", active ? "text-accent-2" : "text-muted group-hover:text-fg-2")} />
              <span className="flex-1 truncate">{n.label}</span>
              {badge[n.route] && <span className={cx("rounded px-1.5 py-px text-[10px] font-semibold tabular", active ? "bg-accent/20 text-accent-2" : "bg-elevated text-muted")}>{badge[n.route]}</span>}
            </a>
          );
        })}
      </nav>
      <div className="space-y-1.5 border-t border-line px-4 py-3 text-[11px]">
        <button onClick={() => navigate("settings")} className="flex w-full items-center gap-2 text-left text-muted hover:text-fg-2" title={health.data?.engine.path}>
          <Dot tone={health.isLoading ? "faint" : engineOk ? "keep" : "warn"} />
          {health.isLoading ? "Checking engine…" : engineOk ? "Engine ready" : "Engine not built"}
        </button>
        <div className="flex items-center gap-2 text-muted">
          <Dot tone={live.connected ? "keep" : health.isError ? "remove" : "faint"} />
          {live.connected ? "Live updates" : health.isError ? "Server offline" : "Connecting…"}
        </div>
        <div className="pt-1 text-faint">v{health.data?.version ?? "…"} · 127.0.0.1</div>
      </div>
    </aside>
  );
}

export function TopBar({ route }: { route: Route }) {
  const live = useLive();
  const now = useNow(1000);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const focus = live.focusId ? live.jobs[live.focusId] : null;
  const queued = Object.values(live.jobs).filter((j) => j.job.status === "queued" && j.job.id !== focus?.job.id).length;

  // linger on a finished job for a few seconds, then go idle
  const [hideFinished, setHideFinished] = useState<string | null>(null);
  useEffect(() => {
    if (!focus || isActive(focus.job)) return;
    const t = window.setTimeout(() => setHideFinished(focus.job.id), 8000);
    return () => window.clearTimeout(t);
  }, [focus?.job.id, focus?.job.status]);

  const show = focus && (isActive(focus.job) || hideFinished !== focus.job.id);
  const job = focus?.job;
  const stage = focus?.currentStage ? focus.stages[focus.currentStage] : null;
  const frac = stageFraction(stage);
  const running = job?.status === "running";

  return (
    <header className="flex h-13 shrink-0 items-center gap-4 border-b border-line bg-panel/80 px-5 backdrop-blur">
      <h1 className="w-36 shrink-0 truncate text-[14px] font-semibold tracking-tight text-fg">{PAGE_TITLE[route]}</h1>
      <div className="flex min-w-0 flex-1 justify-end">
        {show && job ? (
          <div className="flex w-full max-w-[680px] min-w-0 animate-fade-in items-center gap-3 rounded-lg border border-line bg-panel-2 px-3 py-1.5">
            <div className="shrink-0">
              {running || job.status === "queued" ? (
                <Spinner className="size-4 text-accent-2" />
              ) : job.status === "done" ? (
                <CircleCheck className="size-4 text-keep" />
              ) : (
                <CircleX className={cx("size-4", job.status === "cancelled" ? "text-muted" : "text-remove")} />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2 text-xs">
                <span className="shrink-0 font-semibold text-fg">{jobLabel(job)}</span>
                <span className="min-w-0 truncate text-muted">
                  {job.status === "queued"
                    ? "queued — waiting for the current job"
                    : running
                      ? (stage?.label ?? focus?.currentStage ?? "starting…")
                      : job.status === "done"
                        ? `finished in ${elapsed((job.finished_at ?? now) - (job.started_at ?? now))}`
                        : job.status === "cancelled"
                          ? "cancelled"
                          : (job.error ?? "failed")}
                </span>
                <span className="ml-auto shrink-0 text-[11px] text-muted tabular">
                  {running && stage?.done !== null && stage?.done !== undefined ? `${num(stage.done)}${stage.total ? ` / ${num(stage.total)}` : ""}` : ""}
                  {running && stage?.rate ? ` · ${rate(stage.rate)}` : ""}
                  {running && stage?.bytes ? ` · ${bytes(stage.bytes)}` : ""}
                  {running && stage?.total ? ` · ${eta(stage.done, stage.total, stage.rate)}` : ""}
                  {queued ? ` · +${queued} queued` : ""}
                </span>
              </div>
              <Progress
                className="mt-1.5"
                height="h-1"
                value={running ? frac : job.status === "queued" ? null : 1}
                tone={job.status === "failed" ? "remove" : job.status === "done" ? "keep" : job.status === "cancelled" ? "warn" : "accent"}
              />
            </div>
            {isActive(job) ? (
              <IconButton
                icon={X}
                label="Cancel job"
                tone="danger"
                disabled={cancelling === job.id}
                onClick={async () => {
                  setCancelling(job.id);
                  try {
                    await api.cancelJob(job.id);
                  } catch (e) {
                    toast.error("Could not cancel", (e as Error).message);
                  } finally {
                    setCancelling(null);
                  }
                }}
              />
            ) : (
              <IconButton icon={X} label="Dismiss" onClick={() => setHideFinished(job.id)} />
            )}
          </div>
        ) : (
          <div className="flex items-center gap-2 text-xs text-faint">
            <Dot tone={getLive().connected ? "keep" : "faint"} /> Idle — no job running
          </div>
        )}
      </div>
    </header>
  );
}
