import { useQuery } from "@tanstack/react-query";
import { Activity, Clock, Layers, RotateCcw, Save, ScanSearch, SlidersHorizontal, X } from "lucide-react";
import { useState } from "react";
import { EngineBanner, RootsCard } from "../components/common";
import { PathList, TagInput } from "../components/FolderPicker";
import { LogFeed, SCAN_STAGES, StageDetail, StageStepper } from "../components/JobLive";
import { Slider, useSettingsDraft } from "../components/SettingsDraft";
import { Badge, Button, Card, EmptyState, Field, PageHeader, Skeleton, Switch } from "../components/ui";
import { api } from "../lib/api";
import { ago, bytes, elapsed, jobLabel, num } from "../lib/format";
import { useNow } from "../lib/hooks";
import { startJob } from "../lib/jobs";
import { isActive, latestLive, useLive } from "../lib/live";
import { toast } from "../lib/toast";
import type { Job } from "../lib/types";
import { STATUS_TONE } from "./Dashboard";

type Rec = Record<string, unknown>;

function ScanSummary({ job }: { job: Job }) {
  const s = (job.summary ?? {}) as Rec;
  const g = (s.groups ?? {}) as Rec;
  const n = (v: unknown) => Number(v ?? 0);
  if (job.type === "regroup") {
    return (
      <div className="grid grid-cols-3 gap-2">
        {(["exact", "similar", "burst"] as const).map((k) => (
          <div key={k} className="rounded-md border border-line bg-panel-2/60 px-3 py-2">
            <div className="text-[11px] text-muted capitalize">{k} groups</div>
            <div className="mt-0.5 text-[15px] font-semibold text-fg tabular">{num(n(g[k]))}</div>
          </div>
        ))}
      </div>
    );
  }
  const cells: [string, string][] = [
    ["Files", num(n(s.files))],
    ["New", num(n(s.new))],
    ["Changed", num(n(s.changed))],
    ["Removed", num(n(s.removed))],
    ["Images", num(n(s.images))],
    ["Videos", num(n(s.videos))],
    ["Indexed size", bytes(n(s.bytes))],
    ["Errors", num(n(s.errors))],
    ["Exact groups", num(n(g.exact))],
    ["Similar groups", num(n(g.similar))],
    ["Burst groups", num(n(g.burst))],
    ["Reclaimable", bytes(n(s.reclaim_bytes))],
  ];
  return (
    <div className="grid grid-cols-4 gap-2">
      {cells.map(([k, v]) => (
        <div key={k} className="rounded-md border border-line bg-panel-2/60 px-3 py-2">
          <div className="truncate text-[11px] text-muted">{k}</div>
          <div className="mt-0.5 truncate text-[14px] font-semibold text-fg tabular">{v}</div>
        </div>
      ))}
    </div>
  );
}

export function ScanPage() {
  const settings = useSettingsDraft();
  const live = useLive();
  const now = useNow(1000);
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: api.jobs });
  const [noSimilar, setNoSimilar] = useState(false);
  const lj = latestLive(live, ["scan", "regroup"]);
  const lastJob = lj?.job ?? jobs.data?.find((j) => j.type === "scan" || j.type === "regroup") ?? null;
  const running = isActive(lj?.job);
  const d = settings.draft;
  const stage = lj?.currentStage ? lj.stages[lj.currentStage] : null;
  const stageDef = SCAN_STAGES.find((x) => x.key === lj?.currentStage);

  const saveFirst = async () => {
    if (!settings.dirty) return true;
    const r = await settings.save();
    if (r) toast.success("Scan options saved");
    return !!r;
  };

  return (
    <>
      <EngineBanner compact />
      <PageHeader
        description="Scanning walks every library folder, hashes files to find byte-identical copies, then decodes media to match similar pictures and videos. Re-scans only process new or changed files."
        actions={
          <>
            <Button
              icon={Layers}
              disabled={running}
              title="Rebuild groups from existing analysis with the thresholds below (seconds, no disk scan)"
              onClick={async () => (await saveFirst()) && startJob("regroup", () => api.regroup())}
            >
              Regroup only
            </Button>
            <Button variant="primary" icon={ScanSearch} disabled={running} onClick={async () => (await saveFirst()) && startJob("scan", () => api.scan({ noSimilar }))}>
              {running ? "Scan running…" : "Start scan"}
            </Button>
          </>
        }
      />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <RootsCard />
          <Card
            title="Scan & matching options"
            icon={SlidersHorizontal}
            subtitle="Saved to settings; used by scans and regroups"
            actions={
              settings.dirty ? (
                <>
                  <Button size="sm" variant="ghost" icon={RotateCcw} onClick={settings.revert}>
                    Revert
                  </Button>
                  <Button size="sm" variant="primary" icon={Save} loading={settings.saving} onClick={async () => (await settings.save()) && toast.success("Scan options saved")}>
                    Save
                  </Button>
                </>
              ) : (
                <span className="text-[11px] text-faint">Saved</span>
              )
            }
          >
            {!d ? (
              <div className="space-y-3">
                <Skeleton className="h-10" />
                <Skeleton className="h-10" />
                <Skeleton className="h-24" />
              </div>
            ) : (
              <div className="space-y-5">
                <div className="grid gap-5 lg:grid-cols-2">
                  <Field
                    label="Image similarity threshold"
                    hint="Maximum perceptual-hash distance (64-bit pHash) between two pictures. 0–4 near-identical only · 6–10 recommended (resized, recompressed, re-saved) · 12+ also catches crops and edits, with more false matches."
                  >
                    <Slider value={d.imageThreshold} min={0} max={20} onChange={(v) => settings.set("imageThreshold", v)} left="strict" right="loose" />
                  </Field>
                  <Field label="Video similarity threshold" hint="Maximum distance across 5 sampled frame hashes. 8–12 matches re-encodes and resolution changes; higher values also match trimmed copies.">
                    <Slider value={d.videoThreshold} min={0} max={24} onChange={(v) => settings.set("videoThreshold", v)} left="strict" right="loose" />
                  </Field>
                </div>
                <div className="grid gap-4 lg:grid-cols-2">
                  <Switch checked={d.sniff} onChange={(v) => settings.set("sniff", v)} label="Detect media by content" description="Also find media without or with the wrong extension using magic bytes. Slower on folders with many non-media files." />
                  <Switch checked={noSimilar} onChange={setNoSimilar} label="Exact duplicates only" description="Skip perceptual analysis for this scan (much faster on first runs). Not saved." />
                </div>
                <Field label="Exclude patterns" hint="Glob patterns matched against full paths, e.g. **/node_modules/** or **/*.tmp. Press Enter to add.">
                  <TagInput value={d.excludes} onChange={(v) => settings.set("excludes", v)} placeholder="**/cache/**" />
                </Field>
                <div className="grid gap-5 lg:grid-cols-2">
                  <Field label="Preferred folders to keep" hint="When copies are equal, the file inside these folders becomes the keeper.">
                    <PathList value={d.preferPaths} onChange={(v) => settings.set("preferPaths", v)} emptyText="No preferred folders" pickerTitle="Preferred folder (keep copies here)" />
                  </Field>
                  <Field label="Folders to remove from first" hint="Copies inside these folders (Downloads, exports, backups…) are removed before others.">
                    <PathList value={d.avoidPaths} onChange={(v) => settings.set("avoidPaths", v)} emptyText="No folders" pickerTitle="Folder to remove copies from first" />
                  </Field>
                </div>
              </div>
            )}
          </Card>
        </div>

        <div className={running ? "order-first min-w-0 xl:order-none" : "min-w-0"}>
          <Card
            title={lj ? `${jobLabel(lj.job)} progress` : "Scan progress"}
            icon={Activity}
            className="xl:sticky xl:top-0"
            subtitle={
              lastJob
                ? lastJob.status === "running"
                  ? `running for ${elapsed(now - (lastJob.started_at ?? now))}`
                  : `${lastJob.status} · ${ago(lastJob.finished_at ?? lastJob.created_at)}`
                : "No scan has run yet"
            }
            actions={
              lastJob ? (
                <>
                  <Badge tone={STATUS_TONE[lastJob.status]} className="capitalize">
                    {lastJob.status}
                  </Badge>
                  {isActive(lastJob) && (
                    <Button size="sm" variant="danger" icon={X} onClick={() => api.cancelJob(lastJob.id).catch((e) => toast.error("Cancel failed", e.message))}>
                      Cancel
                    </Button>
                  )}
                </>
              ) : undefined
            }
          >
            <div className="space-y-4">
              <StageStepper live={lj ?? (lastJob?.type === "scan" && lastJob.status === "done" ? fakeDone() : null)} stages={SCAN_STAGES} />
              {running && stage && <StageDetail info={stage} unit={stageDef?.unit} running />}
              {lj?.job.status === "queued" && <div className="rounded-md border border-line bg-panel-2/60 px-3 py-2.5 text-xs text-muted">Queued — starts when the current job finishes.</div>}
              {lastJob?.status === "failed" && lastJob.error && <div className="rounded-md border border-remove/30 bg-remove/8 px-3 py-2 text-xs text-remove">{lastJob.error}</div>}
              {lastJob?.summary && !running ? (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-fg-2">
                    <Clock className="size-3.5 text-muted" /> {lastJob.type === "regroup" ? "Last regroup" : "Last scan"} result
                  </div>
                  <ScanSummary job={lastJob} />
                </div>
              ) : null}
              {!lastJob && <EmptyState icon={ScanSearch} title="Nothing scanned yet" body="Add folders on the left and start a scan. Progress for every stage streams here live." />}
              <div>
                <div className="mb-1.5 text-xs font-medium text-fg-2">Log</div>
                <LogFeed lines={lj?.log ?? []} className="h-60" empty={lj ? "No log output yet" : "Live log appears when a scan runs"} />
              </div>
            </div>
          </Card>
        </div>
      </div>
    </>
  );
}

/** Stepper state for a completed scan loaded from history (no live events). */
function fakeDone() {
  const stages = Object.fromEntries(SCAN_STAGES.map((s) => [s.key, { stage: s.key, label: s.label, started_at: 0, done: null, total: null, bytes: null, bytes_total: null, current: null, rate: null }]));
  return {
    job: { id: "history", type: "scan", status: "done", args: null, created_at: 0, started_at: 0, finished_at: 0, last_event: null, summary: null, error: null } as Job,
    stages,
    stageOrder: SCAN_STAGES.map((s) => s.key),
    currentStage: "thumbs",
    log: [],
    items: [],
    itemCount: 0,
    hydrated: true,
    updatedAt: 0,
  };
}
