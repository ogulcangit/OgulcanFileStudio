import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Activity, ArrowRight, Calculator, CircleCheck, CircleMinus, CircleX, Film, FolderOpen, Gauge, Image as ImageIcon, Play, Search, Shrink, X } from "lucide-react";
import { useState } from "react";
import { EngineBanner } from "../components/common";
import { FolderPicker, PathList } from "../components/FolderPicker";
import { COMPRESS_STAGES, StageDetail, StageStepper } from "../components/JobLive";
import { useConfirm } from "../components/Modal";
import { Badge, Button, Card, cx, EmptyState, Field, PageHeader, Pagination, Segmented, Select, Skeleton, Switch, Tabs, TextInput } from "../components/ui";
import { api } from "../lib/api";
import { hwAvailable } from "../lib/doctor";
import { ago, bytes, elapsed, num, pct, summaryText } from "../lib/format";
import { useDebounced, useStored } from "../lib/hooks";
import { startJob } from "../lib/jobs";
import { isActive, latestLive, useLive, type ItemEvent } from "../lib/live";
import type { CompressOptions, CompressResult, Hw, Job, Preset, VideoCodec } from "../lib/types";

const PRESETS: { key: Preset; name: string; loss: string; image: string; video: string; desc: string }[] = [
  { key: "lossless", name: "Lossless", loss: "0 %", image: "bit-exact pixels", video: "videos skipped", desc: "PNG optimisation and JPEG Huffman / progressive re-pack. Pixels never change." },
  { key: "near", name: "Near", loss: "≈ 2 %", image: "SSIMULACRA2 ≥ 90", video: "VMAF ≥ 97", desc: "Indistinguishable at 100 % zoom. Moderate savings." },
  { key: "safe", name: "Safe", loss: "≈ 5 %", image: "SSIMULACRA2 ≥ 85", video: "VMAF ≥ 95", desc: "Recommended. Differences only show up in flip tests." },
  { key: "max", name: "Max", loss: "≤ 10 % floor", image: "SSIMULACRA2 ≥ 78", video: "VMAF ≥ 92", desc: "Largest savings; good for archives and phone viewing." },
];

type Form = {
  source: "db" | "folders";
  paths: string[];
  preset: Preset;
  images: boolean;
  videos: boolean;
  videoCodec: VideoCodec;
  hw: Hw;
  mode: "replace" | "mirror";
  out: string;
  backup: boolean;
  minSaving: number;
  limit: string;
};
const DEFAULT_FORM: Form = { source: "db", paths: [], preset: "safe", images: true, videos: true, videoCodec: "hevc", hw: "auto", mode: "replace", out: "", backup: true, minSaving: 10, limit: "" };

function toOptions(f: Form): CompressOptions {
  const limit = Number(f.limit);
  return {
    paths: f.source === "folders" ? f.paths : undefined,
    preset: f.preset,
    images: f.images,
    videos: f.videos,
    videoCodec: f.videoCodec,
    hw: f.hw,
    mode: f.mode,
    out: f.mode === "mirror" ? f.out : undefined,
    backup: f.backup ? "quarantine" : "none",
    minSaving: f.minSaving,
    limit: f.limit && Number.isInteger(limit) && limit > 0 ? limit : undefined,
  };
}

type Rec = Record<string, number | undefined>;

function EstimateView({ job }: { job: Job }) {
  const s = job.summary as unknown as { images?: Rec; videos?: Rec; est_saved?: number } | null;
  if (!s) return null;
  const rows: [string, typeof ImageIcon, Rec | undefined][] = [
    ["Images", ImageIcon, s.images],
    ["Videos", Film, s.videos],
  ];
  const totalBytes = (s.images?.bytes ?? 0) + (s.videos?.bytes ?? 0);
  return (
    <div>
      <div className="grid grid-cols-2 gap-2.5">
        {rows.map(([label, Icon, r]) => (
          <div key={label} className="rounded-lg border border-line bg-panel-2/60 p-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-fg-2">
              <Icon className="size-3.5 text-muted" /> {label}
            </div>
            <div className="mt-2 text-[18px] font-semibold text-keep tabular">−{bytes(r?.est_saved ?? 0)}</div>
            <div className="mt-1 space-y-0.5 text-[11px] text-muted tabular">
              <div>
                {num(r?.candidates ?? 0)} of {num(r?.count ?? 0)} files are candidates
              </div>
              <div>
                {bytes(r?.bytes ?? 0)} now · {pct(r?.est_saved ?? 0, r?.bytes ?? 0)} smaller
              </div>
            </div>
          </div>
        ))}
      </div>
      <div className="mt-2.5 flex items-baseline justify-between rounded-lg border border-keep/25 bg-keep/6 px-3 py-2">
        <span className="text-xs text-fg-2">Predicted total saving</span>
        <span className="text-[15px] font-semibold text-keep tabular">
          {bytes(s.est_saved ?? 0)} <span className="text-xs font-normal text-muted">({pct(s.est_saved ?? 0, totalBytes, 1)})</span>
        </span>
      </div>
      <div className="mt-1.5 text-[11px] text-faint">Estimated {ago(job.finished_at ?? job.created_at)} from a sample; real results depend on the measured quality gate per file.</div>
    </div>
  );
}

function StatusIcon({ status }: { status: string }) {
  if (status === "done") return <CircleCheck className="size-3.5 text-keep" />;
  if (status === "skipped") return <CircleMinus className="size-3.5 text-muted" />;
  return <CircleX className="size-3.5 text-remove" />;
}

function SizeChange({ src, dst }: { src: number; dst: number | null | undefined }) {
  if (!dst) return <span className="text-muted tabular">{bytes(src)}</span>;
  const saved = 1 - dst / src;
  return (
    <span className="inline-flex items-center gap-1.5 tabular">
      <span className="text-muted">{bytes(src)}</span>
      <ArrowRight className="size-3 text-faint" />
      <span className="text-fg">{bytes(dst)}</span>
      <span className={cx("font-semibold", saved > 0 ? "text-keep" : "text-remove")}>{saved > 0 ? "−" : "+"}{Math.abs(saved * 100).toFixed(0)}%</span>
    </span>
  );
}

function ItemFeed({ items }: { items: ItemEvent[] }) {
  const list = [...items].reverse().slice(0, 200);
  if (!list.length) return <EmptyState icon={Activity} title="No files processed yet" className="py-8" />;
  return (
    <div className="max-h-[360px] overflow-auto rounded-lg border border-line">
      <table className="w-full text-[11px]">
        <thead className="sticky top-0 bg-panel-2 text-left text-muted">
          <tr>
            <th className="w-6 px-2 py-1.5"></th>
            <th className="px-2 py-1.5 font-medium">File</th>
            <th className="px-2 py-1.5 font-medium">Size</th>
            <th className="px-2 py-1.5 font-medium">Score</th>
            <th className="px-2 py-1.5 font-medium">Setting / reason</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {list.map((it, i) => (
            <tr key={`${it.at}-${i}`} className="hover:bg-panel-2/60">
              <td className="px-2 py-1.5">
                <StatusIcon status={String(it.status)} />
              </td>
              <td className="max-w-[240px] px-2 py-1.5">
                <div className="truncate-start font-mono text-fg-2" title={String(it.path)}>
                  {String(it.path)}
                </div>
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                <SizeChange src={Number(it.src_size ?? 0)} dst={it.new_size as number | null} />
              </td>
              <td className="px-2 py-1.5 whitespace-nowrap text-fg-2 tabular">{it.score !== null && it.score !== undefined ? `${it.metric === "vmaf" ? "VMAF" : "SSIM2"} ${Number(it.score).toFixed(1)}` : "—"}</td>
              <td className="max-w-[220px] truncate px-2 py-1.5 text-muted" title={String(it.reason ?? it.setting ?? "")}>
                {String(it.reason ?? it.setting ?? "")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ResultsCard() {
  const [status, setStatus] = useState<"all" | "done" | "skipped" | "failed">("all");
  const [kind, setKind] = useState<"all" | "image" | "video">("all");
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const params = { status, kind, page, pageSize: 50, q };
  const res = useQuery({ queryKey: ["compress-results", params], queryFn: () => api.compressResults(params), placeholderData: keepPreviousData });
  const t = res.data?.totals;
  const items: CompressResult[] = res.data?.items ?? [];
  return (
    <Card
      title="Results"
      icon={Shrink}
      bodyClassName="p-0"
      subtitle={t ? `${num(t.done)} compressed · saved ${bytes(t.saved_bytes)} (${bytes(t.src_bytes)} → ${bytes(t.new_bytes)})` : undefined}
      actions={
        <>
          <Select value={kind} onChange={(e) => (setKind(e.target.value as typeof kind), setPage(1))} aria-label="Media">
            <option value="all">All media</option>
            <option value="image">Images</option>
            <option value="video">Videos</option>
          </Select>
          <TextInput icon={Search} value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} placeholder="Filter paths…" className="w-52" />
        </>
      }
    >
      <div className="px-4 pt-1">
        <Tabs
          value={status}
          onChange={(v) => (setStatus(v), setPage(1))}
          tabs={[
            { value: "all", label: "All", count: t ? num(t.done + t.skipped + t.failed) : undefined },
            { value: "done", label: "Compressed", count: t ? num(t.done) : undefined },
            { value: "skipped", label: "Skipped", count: t ? num(t.skipped) : undefined },
            { value: "failed", label: "Failed", count: t ? num(t.failed) : undefined },
          ]}
        />
      </div>
      {res.isLoading ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-8" />
          ))}
        </div>
      ) : !items.length ? (
        <EmptyState icon={Shrink} title="No results" body="Compression results appear here after a run." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-[11px] text-muted">
              <tr className="border-b border-line">
                <th className="w-8 px-4 py-2"></th>
                <th className="px-2 py-2 font-medium">File</th>
                <th className="px-2 py-2 font-medium">Size</th>
                <th className="px-2 py-2 font-medium">Quality</th>
                <th className="px-2 py-2 font-medium">Setting</th>
                <th className="px-2 py-2 font-medium">Reason</th>
                <th className="px-4 py-2 text-right font-medium">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {items.map((r) => (
                <tr key={r.id} className="hover:bg-panel-2/50">
                  <td className="px-4 py-2">
                    <StatusIcon status={r.status} />
                  </td>
                  <td className="max-w-[340px] px-2 py-2">
                    <div className="flex items-center gap-2">
                      {r.kind === "video" ? <Film className="size-3.5 shrink-0 text-faint" /> : <ImageIcon className="size-3.5 shrink-0 text-faint" />}
                      <span className="truncate-start font-mono text-[11px] text-fg-2" title={r.path}>
                        {r.path}
                      </span>
                    </div>
                  </td>
                  <td className="px-2 py-2 whitespace-nowrap">
                    <SizeChange src={r.src_size} dst={r.status === "done" ? r.new_size : null} />
                  </td>
                  <td className="px-2 py-2 whitespace-nowrap text-fg-2 tabular">{r.score !== null ? `${r.metric === "vmaf" ? "VMAF" : r.metric === "ssimulacra2" ? "SSIM2" : (r.metric ?? "")} ${r.score.toFixed(1)}` : "—"}</td>
                  <td className="px-2 py-2 whitespace-nowrap text-muted">{r.setting ?? "—"}</td>
                  <td className="max-w-[260px] truncate px-2 py-2 text-muted" title={r.reason ?? ""}>
                    {r.reason ?? ""}
                  </td>
                  <td className="px-4 py-2 text-right whitespace-nowrap text-muted tabular" title={r.elapsed_ms ? `took ${elapsed(r.elapsed_ms)}` : undefined}>
                    {ago(r.at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {res.data && res.data.total > 50 && <Pagination className="border-t border-line px-4 py-2.5" page={page} pageSize={50} total={res.data.total} onPage={setPage} />}
    </Card>
  );
}

export function CompressPage() {
  const [form, setForm] = useStored<Form>("compress", DEFAULT_FORM);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const [outPicker, setOutPicker] = useState(false);
  const confirm = useConfirm();
  const doctor = useQuery({ queryKey: ["doctor"], queryFn: () => api.doctor(false), staleTime: 60_000 });
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: api.jobs });
  const live = useLive();
  const lj = latestLive(live, ["compress"]);
  const estLive = latestLive(live, ["compress-estimate"]);
  const estJob = estLive?.job.summary ? estLive.job : (jobs.data?.find((j) => j.type === "compress-estimate" && j.status === "done" && j.summary) ?? null);
  const estimating = isActive(estLive?.job);
  const running = isActive(lj?.job);
  const lastRun = jobs.data?.find((j) => j.type === "compress") ?? null;
  const busy = running || estimating;

  const invalid =
    (!form.images && !form.videos) ? "Enable images and/or videos" :
    form.source === "folders" && !form.paths.length ? "Choose at least one folder" :
    form.mode === "mirror" && !form.out ? "Choose an output folder for mirror mode" : null;

  const start = () => {
    const opts = toOptions(form);
    const destructive = form.mode === "replace" && !form.backup;
    confirm.ask(
      {
        title: "Start compression",
        body: (
          <>
            <p>
              Compress {form.source === "db" ? "every scanned file" : `${form.paths.length} folder(s)`} with the <b className="text-fg">{PRESETS.find((p) => p.key === form.preset)?.name}</b> preset ({[form.images && "images", form.videos && "videos"].filter(Boolean).join(" + ")}).
            </p>
            <p className="mt-2 text-muted">
              {form.mode === "mirror"
                ? `Compressed copies are written to ${form.out}; originals are not modified.`
                : form.backup
                  ? "Originals are replaced; each original is first moved to quarantine so it can be restored."
                  : "Originals are replaced without a backup."}
            </p>
            {destructive && <p className="mt-2 font-medium text-remove">Without a backup the original files are gone once replaced.</p>}
          </>
        ),
        confirmLabel: "Start compression",
        danger: destructive,
        typeToConfirm: destructive ? "REPLACE" : undefined,
      },
      () => startJob("compress", () => api.compressRun(opts)),
    );
  };

  const stage = lj?.currentStage ? lj.stages[lj.currentStage] : null;
  const doneItems = lj?.items ?? [];
  const savedLive = doneItems.reduce((a, it) => a + (it.status === "done" ? Number(it.src_size ?? 0) - Number(it.new_size ?? 0) : 0), 0);

  return (
    <>
      <EngineBanner compact />
      <PageHeader description="Re-encode media against a measured quality floor: every output is compared with its original (SSIMULACRA2 for images, VMAF for videos) and kept only when it passes the preset's gate and saves enough space." />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <Card title="Compression options" icon={Gauge}>
          <div className="space-y-5">
            <Field label="Source">
              <Segmented
                value={form.source}
                onChange={(v) => set("source", v)}
                options={[
                  { value: "db", label: "All scanned files" },
                  { value: "folders", label: "Chosen folders", icon: FolderOpen },
                ]}
              />
              {form.source === "folders" && (
                <div className="mt-2.5">
                  <PathList value={form.paths} onChange={(v) => set("paths", v)} emptyText="No folders chosen" pickerTitle="Folder to compress" />
                </div>
              )}
            </Field>

            <Field label="Preset" hint="The gate is measured per file on full-resolution tiles (images) or the whole clip (videos). Files that cannot reach it keep their original.">
              <div className="grid grid-cols-2 gap-2 2xl:grid-cols-4">
                {PRESETS.map((p) => {
                  const active = form.preset === p.key;
                  return (
                    <button
                      key={p.key}
                      onClick={() => set("preset", p.key)}
                      className={cx(
                        "relative flex flex-col rounded-lg border p-3 text-left transition-colors",
                        active ? "border-accent/70 bg-accent/8 ring-1 ring-accent/40" : "border-line bg-panel-2/60 hover:border-line-strong hover:bg-panel-2",
                      )}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-semibold text-fg">{p.name}</span>
                        {p.key === "safe" && <Badge tone="accent">default</Badge>}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted">max loss {p.loss}</div>
                      <div className="mt-2 space-y-1 text-[11px]">
                        <div className="flex items-center gap-1.5 text-fg-2">
                          <ImageIcon className="size-3 text-faint" /> {p.image}
                        </div>
                        <div className="flex items-center gap-1.5 text-fg-2">
                          <Film className="size-3 text-faint" /> {p.video}
                        </div>
                      </div>
                      <div className="mt-2 text-[11px] leading-snug text-muted">{p.desc}</div>
                    </button>
                  );
                })}
              </div>
            </Field>

            <div className="grid gap-4 lg:grid-cols-2">
              <Field label="Media">
                <div className="flex flex-col gap-2.5">
                  <Switch checked={form.images} onChange={(v) => set("images", v)} label="Images" />
                  <Switch checked={form.videos} onChange={(v) => set("videos", v)} label="Videos" description={form.preset === "lossless" ? "The lossless preset skips videos." : undefined} />
                </div>
              </Field>
              <Field label="Video encoder">
                <div className="flex flex-wrap items-center gap-2">
                  <Segmented
                    value={form.videoCodec}
                    onChange={(v) => set("videoCodec", v)}
                    disabled={!form.videos}
                    options={[
                      { value: "hevc", label: "HEVC" },
                      { value: "av1", label: "AV1" },
                    ]}
                  />
                  <Select value={form.hw} onChange={(e) => set("hw", e.target.value as Hw)} disabled={!form.videos} aria-label="Hardware">
                    {(["auto", "nvenc", "qsv", "amf", "cpu"] as const).map((h) => {
                      const ok = hwAvailable(doctor.data, h);
                      return (
                        <option key={h} value={h}>
                          {h === "auto" ? "Hardware: auto" : h === "cpu" ? "CPU (x265 / SVT-AV1)" : h.toUpperCase()}
                          {ok === false ? " — not detected" : ""}
                        </option>
                      );
                    })}
                  </Select>
                </div>
              </Field>
            </div>

            <Field label="Output">
              <Segmented
                value={form.mode}
                onChange={(v) => set("mode", v)}
                options={[
                  { value: "replace", label: "Replace originals" },
                  { value: "mirror", label: "Mirror to folder" },
                ]}
              />
              <div className="mt-2.5">
                {form.mode === "replace" ? (
                  <Switch checked={form.backup} onChange={(v) => set("backup", v)} label="Back up originals to quarantine" description="Recommended. Originals stay restorable from the Quarantine page until purged." />
                ) : (
                  <div className="flex items-center gap-2">
                    <TextInput value={form.out} onChange={(e) => set("out", e.target.value)} placeholder="Output folder, e.g. E:\Compressed" className="flex-1 font-mono" spellCheck={false} />
                    <Button size="md" icon={FolderOpen} onClick={() => setOutPicker(true)}>
                      Browse
                    </Button>
                  </div>
                )}
              </div>
            </Field>

            <div className="grid gap-4 lg:grid-cols-2">
              <Field label="Minimum saving" hint="Smaller wins are discarded and the original is kept.">
                <div className="flex items-center gap-2">
                  <TextInput type="number" min={0} max={95} value={form.minSaving} onChange={(e) => set("minSaving", Math.max(0, Math.min(95, Number(e.target.value) || 0)))} className="w-24" />
                  <span className="text-xs text-muted">%</span>
                </div>
              </Field>
              <Field label="Limit (optional)" hint="Process at most this many files — handy for a first trial run.">
                <TextInput type="number" min={1} value={form.limit} onChange={(e) => set("limit", e.target.value.replace(/[^0-9]/g, ""))} placeholder="all files" className="w-32" />
              </Field>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
              {invalid && <span className="text-xs text-warn">{invalid}</span>}
              <div className="ml-auto flex gap-2">
                <Button icon={Calculator} disabled={!!invalid || busy} loading={estimating} onClick={() => startJob("compress-estimate", () => api.compressEstimate(toOptions(form)))}>
                  Estimate
                </Button>
                <Button variant="primary" icon={Play} disabled={!!invalid || busy} onClick={start}>
                  {running ? "Compressing…" : "Start compression"}
                </Button>
              </div>
            </div>
          </div>
        </Card>

        <div className="flex min-w-0 flex-col gap-5">
          <Card title="Estimate" icon={Calculator} subtitle="Dry run — nothing is written">
            {estimating ? (
              <div className="space-y-3">
                <StageDetail info={estLive?.currentStage ? estLive.stages[estLive.currentStage] : null} running />
                {!estLive?.currentStage && <Skeleton className="h-24" />}
              </div>
            ) : estJob ? (
              <EstimateView job={estJob} />
            ) : (
              <EmptyState icon={Calculator} title="No estimate yet" body="Run Estimate to predict savings per media type for the selected options." className="py-8" />
            )}
          </Card>

          <Card
            title="Live progress"
            icon={Activity}
            subtitle={
              lj
                ? `${lj.job.status}${lj.itemCount ? ` · ${num(lj.itemCount)} files processed · saved ${bytes(savedLive)}` : ""}`
                : lastRun
                  ? `Last run ${ago(lastRun.finished_at ?? lastRun.created_at)} (${lastRun.status})${summaryText(lastRun) ? ` · ${summaryText(lastRun)}` : ""}`
                  : "Start a run to see files stream in"
            }
            actions={
              running && lj ? (
                <Button size="sm" variant="danger" icon={X} onClick={() => api.cancelJob(lj.job.id)}>
                  Cancel
                </Button>
              ) : undefined
            }
          >
            <div className="space-y-4">
              <StageStepper live={lj} stages={COMPRESS_STAGES} />
              {running && stage && <StageDetail info={stage} unit={stage.stage === "videos" ? "videos" : stage.stage === "images" ? "images" : "files"} running />}
              {lj?.job.error && <div className="rounded-md border border-remove/30 bg-remove/8 px-3 py-2 text-xs text-remove">{lj.job.error}</div>}
              <ItemFeed items={doneItems} />
            </div>
          </Card>
        </div>
      </div>

      <div className="mt-5">
        <ResultsCard />
      </div>

      <FolderPicker open={outPicker} onClose={() => setOutPicker(false)} onPick={(p) => set("out", p)} title="Output folder for compressed copies" />
      {confirm.element}
    </>
  );
}
