import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, CircleQuestionMark as CircleHelp, CircleX, Copy, Folder, FolderPlus, HardDrive, RefreshCw, ScanSearch, Terminal, Trash } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";
import { doctorChecks, type Check } from "../lib/doctor";
import { ago, bytes, copyText, num } from "../lib/format";
import { startJob } from "../lib/jobs";
import { isActive, latestLive, useLive } from "../lib/live";
import { errorMessage, toast } from "../lib/toast";
import type { Root } from "../lib/types";
import { FolderPicker } from "./FolderPicker";
import { useConfirm } from "./Modal";
import { Button, Card, cx, EmptyState, IconButton, Skeleton } from "./ui";

export function EngineBanner({ compact = false }: { compact?: boolean }) {
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, refetchInterval: 15_000 });
  const h = health.data;
  if (!h) return null;
  if (h.engine.found && h.db.ready) return null;
  const cmd = "bun run build:engine";
  return (
    <div className={cx("mb-5 flex items-start gap-3 rounded-lg border px-4 py-3", h.engine.found ? "border-info/30 bg-info/6" : "border-warn/30 bg-warn/6")}>
      <Terminal className={cx("mt-0.5 size-4 shrink-0", h.engine.found ? "text-info" : "text-warn")} />
      <div className="min-w-0 flex-1 text-[13px]">
        {!h.engine.found ? (
          <>
            <div className="font-semibold text-fg">Engine not built — run <code className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-xs text-warn">{cmd}</code></div>
            {!compact && (
              <div className="mt-1 text-xs leading-relaxed text-muted">
                Scanning, removal and compression are done by the Rust engine <span className="font-mono">ofs</span>, expected at{" "}
                <span className="font-mono text-fg-2">{h.engine.path}</span>. Jobs fail until it exists; restart the server after building.
                {h.db.ready ? " You are browsing the existing database meanwhile." : ""}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="font-semibold text-fg">No database yet</div>
            <div className="mt-1 text-xs text-muted">Add a folder and run a scan to build the index ({h.db.path}).</div>
          </>
        )}
      </div>
      {!h.engine.found && (
        <Button
          size="sm"
          variant="subtle"
          icon={Copy}
          onClick={async () => {
            if (await copyText(cmd)) toast.success("Command copied", cmd);
          }}
        >
          Copy
        </Button>
      )}
    </div>
  );
}

function CheckBadge({ c }: { c: Check }) {
  const Icon = c.ok === true ? CircleCheck : c.ok === false ? CircleX : CircleHelp;
  return (
    <span
      title={c.detail ?? (c.ok === null ? "unknown — run doctor" : c.ok ? "available" : "not available")}
      className={cx(
        "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium",
        c.ok === true && "border-keep/30 bg-keep/8 text-keep",
        c.ok === false && "border-remove/25 bg-remove/6 text-remove/90",
        c.ok === null && "border-line bg-panel-2 text-muted",
      )}
    >
      <Icon className="size-3.5" />
      {c.label}
    </span>
  );
}

export function DoctorBadges({ showRefresh = true }: { showRefresh?: boolean }) {
  const qc = useQueryClient();
  const doctor = useQuery({ queryKey: ["doctor"], queryFn: () => api.doctor(false), staleTime: 60_000 });
  const [refreshing, setRefreshing] = useState(false);
  const d = doctor.data;
  return (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {doctor.isLoading ? Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-7 w-20" />) : doctorChecks(d).map((c) => <CheckBadge key={c.key} c={c} />)}
      </div>
      <div className="mt-2.5 flex items-center gap-2 text-[11px] text-muted">
        <span className="min-w-0 flex-1 truncate">
          {d?.error && !d.cached_at ? d.error : d?.cached_at ? `Checked ${ago(d.cached_at)}${d.stale ? " (cached)" : ""}${d.fake ? " · demo values" : ""}` : "Not checked yet"}
        </span>
        {showRefresh && (
          <Button
            size="xs"
            variant="ghost"
            icon={RefreshCw}
            loading={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                const fresh = await api.doctor(true);
                qc.setQueryData(["doctor"], fresh);
                if (fresh.error) toast.warn("Doctor check incomplete", String(fresh.error));
                else toast.success("Tools re-checked");
              } catch (e) {
                toast.error("Doctor failed", errorMessage(e));
              } finally {
                setRefreshing(false);
              }
            }}
          >
            Re-check
          </Button>
        )}
      </div>
    </div>
  );
}

export function RootsCard({ className, compact = false }: { className?: string; compact?: boolean }) {
  const qc = useQueryClient();
  const roots = useQuery({ queryKey: ["roots"], queryFn: api.roots });
  const live = useLive();
  const scanJob = latestLive(live, ["scan", "regroup"]);
  const scanning = isActive(scanJob?.job);
  const [picker, setPicker] = useState(false);
  const confirm = useConfirm();

  const add = useMutation({
    mutationFn: (path: string) => api.addRoot(path),
    onSuccess: (r) => {
      toast.success("Folder added", `${r.path} — run a scan to index it.`);
      void qc.invalidateQueries({ queryKey: ["roots"] });
      void qc.invalidateQueries({ queryKey: ["stats"] });
    },
    onError: (e) => toast.error("Could not add folder", errorMessage(e)),
  });

  const remove = (r: Root) =>
    confirm.ask(
      {
        title: "Remove folder from library?",
        body: (
          <>
            <p>
              <span className="font-mono text-fg">{r.path}</span> and its {num(r.file_count)} indexed files will be removed from the database. Groups that lose members are updated.
            </p>
            <p className="mt-2 text-muted">Nothing is deleted on disk.</p>
          </>
        ),
        confirmLabel: "Remove from library",
        danger: true,
      },
      async () => {
        try {
          await api.deleteRoot(r.id);
          toast.success("Folder removed from library", r.path);
          void qc.invalidateQueries();
        } catch (e) {
          toast.error("Could not remove folder", errorMessage(e));
        }
      },
    );

  const list = roots.data ?? [];
  const totalFiles = list.reduce((a, r) => a + r.file_count, 0);
  const totalBytes = list.reduce((a, r) => a + r.total_bytes, 0);

  return (
    <Card
      className={className}
      title="Library folders"
      icon={HardDrive}
      subtitle={list.length ? `${list.length} folders · ${num(totalFiles)} files · ${bytes(totalBytes)}` : undefined}
      bodyClassName="p-0"
      actions={
        <>
          <Button size="sm" variant="secondary" icon={FolderPlus} onClick={() => setPicker(true)} loading={add.isPending}>
            Add folder
          </Button>
          <Button size="sm" variant="primary" icon={ScanSearch} disabled={!list.length || scanning} onClick={() => startJob("scan", () => api.scan({}))}>
            {scanning ? "Scanning…" : "Scan all"}
          </Button>
        </>
      }
    >
      {roots.isLoading ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-9" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          icon={Folder}
          title="No folders in the library"
          body="Add the drives or folders that hold your photos and videos. Scanning only reads files; nothing is changed until you apply decisions."
          action={
            <Button variant="primary" icon={FolderPlus} onClick={() => setPicker(true)}>
              Add folder
            </Button>
          }
        />
      ) : (
        <ul className={cx("divide-y divide-line", compact && "max-h-[320px] overflow-y-auto")}>
          {list.map((r) => (
            <li key={r.id} className="group flex items-center gap-3 px-4 py-2.5 hover:bg-panel-2/60">
              <Folder className="size-4 shrink-0 text-[#d4a656]" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[12px] text-fg" title={r.path}>
                  {r.path}
                </div>
                <div className="mt-0.5 text-[11px] text-muted tabular">
                  {num(r.file_count)} files · {bytes(r.total_bytes)} · {r.last_scan_at ? `scanned ${ago(r.last_scan_at)}` : "not scanned yet"}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5 opacity-70 transition group-hover:opacity-100">
                <Button size="xs" variant="ghost" icon={RefreshCw} disabled={scanning} onClick={() => startJob("scan", () => api.scan({ only: [r.path] }))} title="Rescan only this folder">
                  Rescan
                </Button>
                <IconButton icon={Trash} label="Remove from library (keeps files on disk)" size="xs" tone="danger" onClick={() => remove(r)} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <FolderPicker open={picker} onClose={() => setPicker(false)} onPick={(p) => add.mutate(p)} title="Add a folder to the library" confirmLabel="Add folder" />
      {confirm.element}
    </Card>
  );
}
