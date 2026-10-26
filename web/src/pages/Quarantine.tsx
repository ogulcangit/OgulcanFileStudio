import { useQuery } from "@tanstack/react-query";
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, Flame, Recycle, Trash } from "lucide-react";
import { Fragment, useState } from "react";
import { useConfirm } from "../components/Modal";
import { Badge, Button, Card, Checkbox, cx, EmptyState, PageHeader, Skeleton, type Tone } from "../components/ui";
import { api } from "../lib/api";
import { ago, batchDate, bytes, dateTime, num } from "../lib/format";
import { startJob } from "../lib/jobs";
import { isActive, latestLive, useLive } from "../lib/live";
import type { ActionRow, QuarantineBatch } from "../lib/types";

const STATE_TONE: Record<string, Tone> = {
  quarantined: "warn",
  restored: "keep",
  recycled: "info",
  deleted: "remove",
  purged: "faint",
  failed: "remove",
};

const OP_LABEL: Record<string, string> = { quarantine: "Quarantine", recycle: "Recycle Bin", delete: "Delete", "compress-backup": "Compression backup" };

function BatchItems({ batch, onRestore }: { batch: QuarantineBatch; onRestore: (ids: number[]) => void }) {
  const q = useQuery({ queryKey: ["quarantine", batch.batch], queryFn: () => api.quarantine(batch.batch) });
  const [sel, setSel] = useState<Set<number>>(new Set());
  const items: ActionRow[] = q.data?.items ?? [];
  const restorable = items.filter((i) => i.state === "quarantined");
  const allSel = restorable.length > 0 && restorable.every((i) => sel.has(i.id));
  if (q.isLoading) {
    return (
      <div className="space-y-1.5 p-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-6" />
        ))}
      </div>
    );
  }
  return (
    <div className="bg-[#0d0e12]">
      <div className="flex items-center gap-3 border-b border-line px-4 py-2">
        <Checkbox
          checked={allSel}
          indeterminate={!allSel && sel.size > 0}
          onChange={(v) => setSel(v ? new Set(restorable.map((i) => i.id)) : new Set())}
          label={<span className="text-xs">{sel.size ? `${sel.size} selected` : "Select restorable"}</span>}
        />
        <Button size="xs" variant="keep" icon={ArchiveRestore} disabled={!sel.size} onClick={() => onRestore([...sel])}>
          Restore selected
        </Button>
        <span className="ml-auto text-[11px] text-muted">
          {q.data?.itemsTotal !== undefined && q.data.itemsTotal > items.length ? `showing ${num(items.length)} of ${num(q.data.itemsTotal)}` : `${num(items.length)} items`}
        </span>
      </div>
      <div className="max-h-[420px] overflow-auto">
        <table className="w-full text-[11px]">
          <thead className="sticky top-0 bg-panel-2 text-left text-muted">
            <tr>
              <th className="w-10 px-4 py-1.5"></th>
              <th className="px-2 py-1.5 font-medium">Original path</th>
              <th className="px-2 py-1.5 font-medium">Stored at</th>
              <th className="px-2 py-1.5 text-right font-medium">Size</th>
              <th className="px-4 py-1.5 font-medium">State</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {items.map((i) => (
              <tr key={i.id} className="hover:bg-panel-2/50">
                <td className="px-4 py-1.5">
                  {i.state === "quarantined" && (
                    <input
                      type="checkbox"
                      className="size-3.5 cursor-pointer accent-[#5b8cff]"
                      checked={sel.has(i.id)}
                      onChange={(e) => {
                        const n = new Set(sel);
                        if (e.target.checked) n.add(i.id);
                        else n.delete(i.id);
                        setSel(n);
                      }}
                      aria-label={`Select ${i.src_path}`}
                    />
                  )}
                </td>
                <td className="max-w-[420px] px-2 py-1.5">
                  <div className="truncate-start font-mono text-fg-2" title={i.src_path}>
                    {i.src_path}
                  </div>
                </td>
                <td className="max-w-[360px] px-2 py-1.5">
                  <div className="truncate-start font-mono text-muted" title={i.dst_path ?? ""}>
                    {i.dst_path ?? "—"}
                  </div>
                </td>
                <td className="px-2 py-1.5 text-right whitespace-nowrap text-fg-2 tabular">{bytes(i.size)}</td>
                <td className="px-4 py-1.5">
                  <Badge tone={STATE_TONE[i.state] ?? "neutral"} title={i.error ?? undefined}>
                    {i.state}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function QuarantinePage() {
  const q = useQuery({ queryKey: ["quarantine"], queryFn: () => api.quarantine() });
  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats });
  const live = useLive();
  const busy = isActive(latestLive(live, ["restore", "purge"])?.job);
  const [open, setOpen] = useState<string | null>(null);
  const confirm = useConfirm();
  const batches = q.data?.batches ?? [];

  const purge = (b: QuarantineBatch | null) =>
    confirm.ask(
      {
        title: b ? "Purge this batch?" : "Purge all quarantined files?",
        body: (
          <>
            <p>
              Permanently delete {b ? `${num(b.states.quarantined ?? 0)} quarantined files (${bytes(b.quarantined_bytes ?? 0)}) of batch ${b.batch}` : `all ${num(stats.data?.quarantine.count ?? 0)} quarantined files (${bytes(stats.data?.quarantine.bytes ?? 0)})`}.
            </p>
            <p className="mt-2 font-medium text-remove">Purged files cannot be restored.</p>
          </>
        ),
        confirmLabel: "Purge permanently",
        danger: true,
        typeToConfirm: "PURGE",
      },
      () => startJob("purge", () => api.purge(b ? { batch: b.batch } : { all: true })),
    );

  const restoreBatch = (b: QuarantineBatch) =>
    confirm.ask(
      {
        title: "Restore batch?",
        body: <p>Move {num(b.states.quarantined ?? 0)} files ({bytes(b.quarantined_bytes ?? 0)}) back to their original folders.</p>,
        confirmLabel: "Restore files",
      },
      () => startJob("restore", () => api.restore({ batch: b.batch })),
    );

  const restoreIds = (ids: number[]) =>
    confirm.ask(
      { title: "Restore selected files?", body: <p>Move {num(ids.length)} files back to their original folders.</p>, confirmLabel: "Restore files" },
      () => startJob("restore", () => api.restore({ actionIds: ids })),
    );

  return (
    <>
      <PageHeader
        description={`Removed files are moved into a .ofs-quarantine folder on their own drive and indexed here. ${stats.data ? `${num(stats.data.quarantine.count)} files (${bytes(stats.data.quarantine.bytes)}) can be restored.` : ""}`}
        actions={
          <Button variant="danger" icon={Flame} disabled={!stats.data?.quarantine.count || busy} onClick={() => purge(null)}>
            Purge all
          </Button>
        }
      />
      <Card title="Batches" icon={Archive} bodyClassName="p-0" subtitle={batches.length ? `${batches.length} batches` : undefined}>
        {q.isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : !batches.length ? (
          <EmptyState icon={Archive} title="Quarantine is empty" body="When you apply removals in quarantine mode, or compress with backups, the originals show up here." />
        ) : (
          <table className="w-full text-xs">
            <thead className="text-left text-[11px] text-muted">
              <tr className="border-b border-line">
                <th className="w-8 px-4 py-2"></th>
                <th className="px-2 py-2 font-medium">Batch</th>
                <th className="px-2 py-2 font-medium">Type</th>
                <th className="px-2 py-2 text-right font-medium">Files</th>
                <th className="px-2 py-2 text-right font-medium">Size</th>
                <th className="px-2 py-2 font-medium">States</th>
                <th className="px-4 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {batches.map((b) => {
                const isOpen = open === b.batch;
                const restorable = b.states.quarantined ?? 0;
                const when = batchDate(b.batch) ?? b.at;
                return (
                  <Fragment key={b.batch}>
                    <tr className={cx("cursor-pointer hover:bg-panel-2/60", isOpen && "bg-panel-2/60")} onClick={() => setOpen(isOpen ? null : b.batch)}>
                      <td className="px-4 py-2.5 text-muted">{isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</td>
                      <td className="px-2 py-2.5">
                        <div className="font-medium text-fg">{dateTime(when)}</div>
                        <div className="font-mono text-[10px] text-faint">
                          {b.batch} · {ago(b.at)}
                        </div>
                      </td>
                      <td className="px-2 py-2.5">
                        <div className="flex flex-wrap gap-1">
                          {(b.ops ?? []).map((op) => (
                            <Badge key={op} tone="neutral" icon={op === "recycle" ? Recycle : op === "delete" ? Trash : Archive}>
                              {OP_LABEL[op] ?? op}
                            </Badge>
                          ))}
                        </div>
                      </td>
                      <td className="px-2 py-2.5 text-right text-fg-2 tabular">{num(b.count)}</td>
                      <td className="px-2 py-2.5 text-right text-fg-2 tabular">{bytes(b.bytes)}</td>
                      <td className="px-2 py-2.5">
                        <div className="flex flex-wrap gap-1">
                          {Object.entries(b.states).map(([s, n]) => (
                            <Badge key={s} tone={STATE_TONE[s] ?? "neutral"}>
                              {num(n)} {s}
                            </Badge>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <div className="flex justify-end gap-1.5">
                          <Button size="xs" variant="keep" icon={ArchiveRestore} disabled={!restorable || busy} onClick={() => restoreBatch(b)}>
                            Restore
                          </Button>
                          <Button size="xs" variant="danger" icon={Flame} disabled={!restorable || busy} onClick={() => purge(b)}>
                            Purge
                          </Button>
                        </div>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={7} className="p-0">
                          <BatchItems batch={b} onRestore={restoreIds} />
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
      {confirm.element}
    </>
  );
}
