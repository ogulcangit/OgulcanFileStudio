import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, ListChecks, X } from "lucide-react";
import { Fragment, useState } from "react";
import { LogFeed } from "../components/JobLive";
import { Badge, Button, Card, cx, EmptyState, PageHeader, Skeleton } from "../components/ui";
import { api } from "../lib/api";
import { ago, dateTime, jobDuration, jobLabel, summaryText } from "../lib/format";
import { useNow } from "../lib/hooks";
import { isActive, useLive } from "../lib/live";
import { errorMessage, toast } from "../lib/toast";
import type { Job } from "../lib/types";
import { STATUS_TONE } from "./Dashboard";

function JobDetails({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["job", id], queryFn: () => api.job(id) });
  if (q.isLoading) return <Skeleton className="m-4 h-32" />;
  const d = q.data;
  if (!d) return <div className="p-4 text-xs text-muted">Not found.</div>;
  const argv = d.args?.argv ?? [];
  const lines = d.log.map((l) => {
    const m = /^\[(\w+)\]\s?(.*)$/.exec(l);
    const level = m ? (m[1] === "stderr" ? "warn" : m[1]!) : "info";
    return { level: ["info", "warn", "error"].includes(level) ? level : "info", msg: m ? m[2]! : l, at: d.started_at ?? d.created_at, stream: m?.[1] === "stderr" ? "stderr" : undefined };
  });
  return (
    <div className="space-y-3 bg-[#0d0e12] px-4 py-3">
      <div>
        <div className="mb-1 text-[11px] font-medium text-muted">Command</div>
        <code className="block overflow-x-auto rounded-md border border-line bg-black/40 px-3 py-2 font-mono text-[11px] whitespace-pre text-fg-2">ofs {argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}</code>
      </div>
      {d.summary && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted">Result</div>
          <pre className="max-h-48 overflow-auto rounded-md border border-line bg-black/40 px-3 py-2 font-mono text-[11px] text-fg-2">{JSON.stringify(d.summary, null, 2)}</pre>
        </div>
      )}
      <div>
        <div className="mb-1 text-[11px] font-medium text-muted">Log {d.log.length ? `(last ${d.log.length} lines)` : ""}</div>
        <LogFeed lines={lines} className="max-h-64" empty="No log kept for this job (older jobs only keep their summary)" />
      </div>
    </div>
  );
}

export function JobsPage() {
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: api.jobs, refetchInterval: 10_000 });
  const live = useLive();
  useNow(1000);
  const [open, setOpen] = useState<string | null>(null);
  // merge live status so durations / statuses tick without refetching
  const list: Job[] = (jobs.data ?? []).map((j) => live.jobs[j.id]?.job ?? j);
  for (const lj of Object.values(live.jobs)) if (!list.some((j) => j.id === lj.job.id) && isActive(lj.job)) list.unshift(lj.job);

  const cancel = async (id: string) => {
    try {
      await api.cancelJob(id);
      toast.info("Cancelling job…");
    } catch (e) {
      toast.error("Could not cancel", errorMessage(e));
    }
  };

  return (
    <>
      <PageHeader description="Every engine run started from this app, newest first. Only one job that writes the database runs at a time; others wait in the queue." />
      <Card bodyClassName="p-0" title="Job history" icon={ListChecks} subtitle={list.length ? `${list.length} most recent` : undefined}>
        {jobs.isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : !list.length ? (
          <EmptyState icon={ListChecks} title="No jobs yet" body="Start a scan from the Scan page." />
        ) : (
          <table className="w-full text-xs">
            <thead className="text-left text-[11px] text-muted">
              <tr className="border-b border-line">
                <th className="w-8 px-4 py-2"></th>
                <th className="px-2 py-2 font-medium">Status</th>
                <th className="px-2 py-2 font-medium">Job</th>
                <th className="px-2 py-2 font-medium">Started</th>
                <th className="px-2 py-2 text-right font-medium">Duration</th>
                <th className="px-2 py-2 font-medium">Summary</th>
                <th className="px-4 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {list.map((j) => {
                const isOpen = open === j.id;
                return (
                  <Fragment key={j.id}>
                    <tr className={cx("cursor-pointer hover:bg-panel-2/60", isOpen && "bg-panel-2/60")} onClick={() => setOpen(isOpen ? null : j.id)}>
                      <td className="px-4 py-2.5 text-muted">{isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</td>
                      <td className="px-2 py-2.5">
                        <Badge tone={STATUS_TONE[j.status]} className="w-[72px] justify-center capitalize">
                          {j.status}
                        </Badge>
                      </td>
                      <td className="px-2 py-2.5">
                        <div className="font-medium text-fg">{jobLabel(j)}</div>
                        <div className="font-mono text-[10px] text-faint">{j.id}</div>
                      </td>
                      <td className="px-2 py-2.5 whitespace-nowrap text-fg-2" title={dateTime(j.started_at ?? j.created_at)}>
                        {ago(j.started_at ?? j.created_at)}
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap text-fg-2 tabular">{jobDuration(j)}</td>
                      <td className="max-w-[460px] px-2 py-2.5">
                        <div className={cx("truncate", j.error ? "text-remove" : "text-fg-2")} title={j.error ?? summaryText(j)}>
                          {j.error ?? (summaryText(j) || "—")}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                        {isActive(j) && (
                          <Button size="xs" variant="danger" icon={X} onClick={() => cancel(j.id)}>
                            Cancel
                          </Button>
                        )}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={7} className="p-0">
                          <JobDetails id={j.id} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
