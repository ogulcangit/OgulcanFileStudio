import { useQuery } from "@tanstack/react-query";
import { CircleX, Copy, Eye, FileX, Focus, Minimize2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Lightbox } from "../components/Lightbox";
import { Thumb } from "../components/Thumb";
import { Card, EmptyState, IconButton, PageHeader, Pagination, Skeleton, Tabs } from "../components/ui";
import { api } from "../lib/api";
import { bytes, copyText, date, duration, formatLabel, num, resolution } from "../lib/format";
import { useStored } from "../lib/hooks";
import { toast } from "../lib/toast";
import type { FileRow, IssueType } from "../lib/types";

const TABS: { value: IssueType; label: string; icon: typeof CircleX; desc: string }[] = [
  { value: "error", label: "Unreadable", icon: CircleX, desc: "Files the engine could not decode — often truncated copies or unsupported variants." },
  { value: "empty", label: "Empty", icon: FileX, desc: "Zero-byte files, usually left behind by failed copies or downloads." },
  { value: "tiny", label: "Tiny", icon: Minimize2, desc: "Images whose longest side is under 256 px (icons, avatars, thumbnails) and videos shorter than 1 s." },
  { value: "blurry", label: "Blurry", icon: Focus, desc: "Images with very low sharpness (Laplacian variance) — out of focus or motion blurred." },
];

function detail(type: IssueType, f: FileRow) {
  switch (type) {
    case "error":
      return <span className="text-remove">{f.error}</span>;
    case "empty":
      return <span className="text-muted">0 bytes · modified {date(f.mtime)}</span>;
    case "tiny":
      return <span className="text-fg-2">{f.kind === "video" ? `${duration(f.duration)} long · ${resolution(f)}` : `${resolution(f)} px`}</span>;
    case "blurry":
      return (
        <span className="text-fg-2">
          sharpness <span className="text-warn tabular">{f.sharpness?.toFixed(0)}</span> · {resolution(f)}
        </span>
      );
  }
}

export function IssuesPage() {
  const [prefs, setPrefs] = useStored<{ type: IssueType }>("issues", { type: "error" });
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState<number | null>(null);
  const pageSize = 60;
  const res = useQuery({ queryKey: ["issues", prefs.type, page], queryFn: () => api.issues(prefs.type, page, pageSize),
    // keep the previous page while paging, but never show another category's rows
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === prefs.type ? prev : undefined),
  });
  const items = res.data?.items ?? [];
  const tab = TABS.find((t) => t.value === prefs.type)!;
  const counts = res.data?.counts;

  return (
    <>
      <PageHeader description="Files that need attention. Nothing here is changed automatically — review them in their folders." />
      <Tabs
        value={prefs.type}
        onChange={(v) => {
          setPrefs({ type: v });
          setPage(1);
        }}
        tabs={TABS.map((t) => ({ value: t.value, label: t.label, icon: t.icon, count: counts ? num(counts[t.value]) : undefined }))}
      />
      <p className="mt-3 mb-4 text-xs text-muted">{tab.desc}</p>

      <Card bodyClassName="p-0">
        {res.isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </div>
        ) : !items.length ? (
          <EmptyState icon={tab.icon} title={`No ${tab.label.toLowerCase()} files`} body="Nice — nothing to review in this category." />
        ) : (
          <ul className="divide-y divide-line">
            {items.map((f, i) => (
              <li key={f.id} className="group flex items-center gap-3 px-4 py-2 hover:bg-panel-2/50">
                <button onClick={() => setPreview(i)} className="group/thumb relative h-11 w-15 shrink-0" title="Preview">
                  <Thumb file={f} className="absolute inset-0" rounded="rounded" showVideoBadge={false} fit="cover" />
                </button>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="truncate text-[13px] text-fg" title={f.name}>
                      {f.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-faint">{formatLabel(f)}</span>
                  </div>
                  <div className="truncate-start font-mono text-[11px] text-muted" title={f.path}>
                    {f.dir}
                  </div>
                </div>
                <div className="hidden w-[38%] min-w-0 truncate text-xs lg:block">{detail(prefs.type, f)}</div>
                <div className="w-20 shrink-0 text-right text-xs text-fg-2 tabular">{bytes(f.size)}</div>
                <div className="flex shrink-0 opacity-60 transition group-hover:opacity-100">
                  <IconButton icon={Eye} label="Preview" size="xs" onClick={() => setPreview(i)} />
                  <IconButton icon={Copy} label="Copy path" size="xs" onClick={async () => (await copyText(f.path)) && toast.success("Path copied", f.path)} />
                </div>
              </li>
            ))}
          </ul>
        )}
        {res.data && res.data.total > pageSize && <Pagination className="border-t border-line px-4 py-2.5" page={page} pageSize={pageSize} total={res.data.total} onPage={setPage} />}
      </Card>
      {res.error && (
        <div className="mt-3">
          <EmptyState icon={TriangleAlert} title="Could not load issues" body={String((res.error as Error).message)} />
        </div>
      )}
      {preview !== null && items[preview] && <Lightbox files={items} index={preview} onClose={() => setPreview(null)} title={`${tab.label} files`} />}
    </>
  );
}
