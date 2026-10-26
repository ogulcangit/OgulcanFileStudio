import { useQuery } from "@tanstack/react-query";
import { Archive, ArrowRight, Copy, Film, Image as ImageIcon, Layers, ListChecks, Shrink, Sparkles, TriangleAlert, Wrench, type LucideIcon } from "lucide-react";
import { DoctorBadges, EngineBanner, RootsCard } from "../components/common";
import { Badge, Card, cx, EmptyState, PageHeader, Skeleton } from "../components/ui";
import { api } from "../lib/api";
import { ago, bytes, jobDuration, jobLabel, num, summaryText } from "../lib/format";
import { navigate, type Route } from "../lib/hooks";
import type { JobStatus } from "../lib/types";

function StatCard({
  icon: Icon,
  label,
  value,
  sub,
  accent,
  to,
  loading,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  sub?: string;
  accent?: string;
  to?: Route;
  loading?: boolean;
}) {
  const Comp = to ? "button" : "div";
  return (
    <Comp
      onClick={to ? () => navigate(to) : undefined}
      className={cx(
        "group relative flex min-w-0 flex-col rounded-lg border border-line bg-panel p-4 text-left transition-colors",
        to && "hover:border-line-strong hover:bg-panel-2",
      )}
    >
      <div className="flex items-center gap-2 text-xs font-medium text-muted">
        <span className={cx("flex size-6 items-center justify-center rounded-md bg-elevated", accent)}>
          <Icon className="size-3.5" />
        </span>
        <span className="truncate">{label}</span>
        {to && <ArrowRight className="ml-auto size-3.5 text-faint opacity-0 transition group-hover:opacity-100" />}
      </div>
      {loading ? <Skeleton className="mt-3 h-7 w-24" /> : <div className="mt-3 text-[22px] leading-none font-semibold tracking-tight text-fg tabular">{value}</div>}
      <div className="mt-1.5 truncate text-xs text-muted tabular">{loading ? " " : sub}</div>
    </Comp>
  );
}

export const STATUS_TONE: Record<JobStatus, "keep" | "remove" | "accent" | "faint" | "warn"> = {
  done: "keep",
  failed: "remove",
  running: "accent",
  queued: "faint",
  cancelled: "warn",
};

export function DashboardPage() {
  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats });
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: api.jobs });
  const s = stats.data;
  const L = stats.isLoading;
  const reclaimTotal = s ? s.groups.exact.reclaim + s.groups.similar.reclaim + s.groups.burst.reclaim : 0;

  return (
    <>
      <EngineBanner />
      <PageHeader
        description={
          s?.lastScanAt
            ? `Last scan ${ago(s.lastScanAt)} · ${num(s.files.total.count)} media files (${bytes(s.files.total.bytes)}) in ${s.roots} folders · ${bytes(reclaimTotal)} reclaimable`
            : "Add your photo and video folders, scan them, then review duplicates and compress what is left."
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard loading={L} icon={ImageIcon} label="Images" value={num(s?.files.image.count)} sub={bytes(s?.files.image.bytes)} accent="text-info" />
        <StatCard loading={L} icon={Film} label="Videos" value={num(s?.files.video.count)} sub={bytes(s?.files.video.bytes)} accent="text-similar" />
        <StatCard loading={L} icon={Copy} label="Exact duplicates" value={bytes(s?.groups.exact.reclaim)} sub={`${num(s?.groups.exact.count)} groups reclaimable`} accent="text-exact" to="duplicates" />
        <StatCard loading={L} icon={Layers} label="Similar copies" value={bytes(s?.groups.similar.reclaim)} sub={`${num(s?.groups.similar.count)} groups reclaimable`} accent="text-similar" to="duplicates" />
        <StatCard loading={L} icon={Sparkles} label="Burst shots" value={bytes(s?.groups.burst.reclaim)} sub={`${num(s?.groups.burst.count)} groups · kept by default`} accent="text-burst" to="duplicates" />
        <StatCard loading={L} icon={Archive} label="Quarantine" value={bytes(s?.quarantine.bytes)} sub={`${num(s?.quarantine.count)} files restorable`} accent="text-warn" to="quarantine" />
        <StatCard loading={L} icon={Shrink} label="Compression saved" value={bytes(s?.compress.saved_bytes)} sub={`${num(s?.compress.done)} files compressed`} accent="text-keep" to="compress" />
        <StatCard loading={L} icon={TriangleAlert} label="Issues" value={num(s?.issues)} sub="unreadable, empty, tiny or blurry" accent="text-remove" to="issues" />
      </div>

      <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <RootsCard compact />
        <div className="flex min-w-0 flex-col gap-5">
          <Card title="Tools" icon={Wrench} subtitle="ffmpeg and encoders found by ofs doctor">
            <DoctorBadges />
          </Card>
          <Card
            title="Recent jobs"
            icon={ListChecks}
            bodyClassName="p-0"
            actions={
              <button onClick={() => navigate("jobs")} className="text-xs text-muted hover:text-fg">
                View all
              </button>
            }
          >
            {jobs.isLoading ? (
              <div className="space-y-2 p-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-8" />
                ))}
              </div>
            ) : !jobs.data?.length ? (
              <EmptyState icon={ListChecks} title="No jobs yet" body="Scans, removals and compression runs appear here." />
            ) : (
              <ul className="divide-y divide-line">
                {jobs.data.slice(0, 6).map((j) => (
                  <li key={j.id} className="flex items-center gap-3 px-4 py-2.5">
                    <Badge tone={STATUS_TONE[j.status]} className="w-[70px] justify-center capitalize">
                      {j.status}
                    </Badge>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-fg">{jobLabel(j)}</div>
                      <div className="truncate text-[11px] text-muted">{j.error ?? (summaryText(j) || "—")}</div>
                    </div>
                    <div className="shrink-0 text-right text-[11px] text-muted tabular">
                      <div>{ago(j.created_at)}</div>
                      <div className="text-faint">{jobDuration(j)}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
