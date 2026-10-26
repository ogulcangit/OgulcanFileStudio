import { useQuery } from "@tanstack/react-query";
import { Archive, Cpu, Database, Recycle, RotateCcw, Save, ScanSearch, Shrink, Trash, Wrench } from "lucide-react";
import { DoctorBadges, EngineBanner } from "../components/common";
import { PathList, TagInput } from "../components/FolderPicker";
import { Slider, useSettingsDraft } from "../components/SettingsDraft";
import { Badge, Button, Card, Field, PageHeader, Segmented, Select, Skeleton, Switch, TextInput } from "../components/ui";
import { api } from "../lib/api";
import { doctorChecks, extraChecks } from "../lib/doctor";
import { toast } from "../lib/toast";
import type { Hw, RemoveMode, VideoCodec } from "../lib/types";

function KV({ k, v, mono = true }: { k: string; v: React.ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[140px_minmax(0,1fr)] gap-3 py-1.5 text-xs">
      <span className="text-muted">{k}</span>
      <span className={`min-w-0 break-all text-fg-2 ${mono ? "font-mono text-[11px]" : ""}`}>{v}</span>
    </div>
  );
}

export function SettingsPage() {
  const s = useSettingsDraft();
  const health = useQuery({ queryKey: ["health"], queryFn: api.health });
  const doctor = useQuery({ queryKey: ["doctor"], queryFn: () => api.doctor(false), staleTime: 60_000 });
  const d = s.draft;

  const save = async () => {
    const r = await s.save();
    if (r) toast.success("Settings saved");
  };

  return (
    <>
      <EngineBanner />
      <PageHeader
        description={`Stored in ${health.data?.dataDir ?? "data"}\\settings.json and passed to the engine on every run.`}
        actions={
          <>
            <Button variant="ghost" icon={RotateCcw} disabled={!s.dirty} onClick={s.revert}>
              Revert
            </Button>
            <Button variant="primary" icon={Save} disabled={!s.dirty} loading={s.saving} onClick={save}>
              Save settings
            </Button>
          </>
        }
      />
      {!d ? (
        <div className="grid gap-5 xl:grid-cols-2">
          <Skeleton className="h-80" />
          <Skeleton className="h-80" />
        </div>
      ) : (
        <div className="grid gap-5 xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-5">
            <Card title="Duplicate detection" icon={ScanSearch}>
              <div className="space-y-5">
                <div className="grid gap-5 lg:grid-cols-2">
                  <Field label="Image threshold" hint="pHash distance; default 8">
                    <Slider value={d.imageThreshold} min={0} max={20} onChange={(v) => s.set("imageThreshold", v)} left="strict" right="loose" />
                  </Field>
                  <Field label="Video threshold" hint="frame-hash distance; default 10">
                    <Slider value={d.videoThreshold} min={0} max={24} onChange={(v) => s.set("videoThreshold", v)} left="strict" right="loose" />
                  </Field>
                </div>
                <Switch checked={d.sniff} onChange={(v) => s.set("sniff", v)} label="Detect media by content (magic bytes)" description="Finds media without or with a wrong extension." />
                <Field label="Exclude patterns">
                  <TagInput value={d.excludes} onChange={(v) => s.set("excludes", v)} placeholder="**/cache/**" />
                </Field>
              </div>
            </Card>
            <Card title="Keeper preference" icon={Archive}>
              <div className="space-y-5">
                <Field label="Preferred folders" hint="Copies here are kept when files are otherwise equal.">
                  <PathList value={d.preferPaths} onChange={(v) => s.set("preferPaths", v)} emptyText="No preferred folders" />
                </Field>
                <Field label="Remove from first" hint="Copies here are removed before others.">
                  <PathList value={d.avoidPaths} onChange={(v) => s.set("avoidPaths", v)} emptyText="No folders" />
                </Field>
              </div>
            </Card>
          </div>

          <div className="flex min-w-0 flex-col gap-5">
            <Card title="Removal & performance" icon={Cpu}>
              <div className="space-y-5">
                <Field label="Default removal mode" hint="Preselected on the Duplicates page. Quarantine keeps files restorable.">
                  <Segmented
                    value={d.removeMode}
                    onChange={(v) => s.set("removeMode", v as RemoveMode)}
                    options={[
                      { value: "quarantine", label: "Quarantine", icon: Archive },
                      { value: "recycle", label: "Recycle Bin", icon: Recycle },
                      { value: "delete", label: "Delete", icon: Trash, tone: "danger" },
                    ]}
                  />
                </Field>
                <div className="grid gap-5 lg:grid-cols-2">
                  <Field label="CPU threads" hint="0 = all logical CPUs">
                    <TextInput type="number" min={0} max={1024} value={d.threads} onChange={(e) => s.set("threads", Math.max(0, Math.min(1024, Math.round(Number(e.target.value) || 0))))} className="w-28" />
                  </Field>
                  <Field label="Parallel video encodes" hint="Default 2; raise for strong GPUs">
                    <TextInput type="number" min={1} max={32} value={d.videoJobs} onChange={(e) => s.set("videoJobs", Math.max(1, Math.min(32, Math.round(Number(e.target.value) || 1))))} className="w-28" />
                  </Field>
                </div>
              </div>
            </Card>
            <Card title="Compression defaults" icon={Shrink}>
              <div className="grid gap-5 lg:grid-cols-2">
                <Field label="Video codec">
                  <Segmented
                    value={d.videoCodec}
                    onChange={(v) => s.set("videoCodec", v as VideoCodec)}
                    options={[
                      { value: "hevc", label: "HEVC" },
                      { value: "av1", label: "AV1" },
                    ]}
                  />
                </Field>
                <Field label="Hardware encoder">
                  <Select value={d.hw} onChange={(e) => s.set("hw", e.target.value as Hw)}>
                    <option value="auto">Auto (best available)</option>
                    <option value="nvenc">NVIDIA NVENC</option>
                    <option value="qsv">Intel Quick Sync</option>
                    <option value="amf">AMD AMF</option>
                    <option value="cpu">CPU only</option>
                  </Select>
                </Field>
              </div>
            </Card>
            <Card title="Tools (ofs doctor)" icon={Wrench}>
              <DoctorBadges />
              <div className="mt-4 divide-y divide-line border-t border-line">
                {[...doctorChecks(doctor.data), ...extraChecks(doctor.data)].map((c) => (
                  <div key={c.key} className="flex items-center gap-3 py-1.5 text-xs">
                    <span className="w-28 text-muted">{c.label}</span>
                    <Badge tone={c.ok === true ? "keep" : c.ok === false ? "remove" : "faint"}>{c.ok === true ? "available" : c.ok === false ? "missing" : "unknown"}</Badge>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-faint" title={c.detail}>
                      {c.detail}
                    </span>
                  </div>
                ))}
              </div>
              {doctor.data && (
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs text-muted hover:text-fg-2">Raw doctor output</summary>
                  <pre className="mt-2 max-h-72 overflow-auto rounded-md border border-line bg-black/40 p-3 font-mono text-[11px] text-fg-2">{JSON.stringify(doctor.data, null, 2)}</pre>
                </details>
              )}
            </Card>
            <Card title="Paths" icon={Database}>
              {health.data ? (
                <div className="divide-y divide-line">
                  <KV k="Engine" v={<>{health.data.engine.path} <Badge tone={health.data.engine.found ? "keep" : "warn"} className="ml-1 align-middle">{health.data.engine.found ? "found" : "missing"}</Badge></>} />
                  <KV k="Database" v={<>{health.data.db.path} <Badge tone={health.data.db.ready ? "keep" : "warn"} className="ml-1 align-middle">{health.data.db.ready ? "ready" : "not created"}</Badge></>} />
                  <KV k="Thumbnails" v={health.data.thumbsDir} />
                  <KV k="Data directory" v={health.data.dataDir} />
                  <KV k="Server" v={`http://127.0.0.1 · v${health.data.version}`} />
                </div>
              ) : (
                <Skeleton className="h-28" />
              )}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
