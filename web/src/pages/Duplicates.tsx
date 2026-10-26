import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Check,
  Columns2,
  Copy,
  CopyCheck,
  Crown,
  Eye,
  EyeOff,
  Film,
  Image as ImageIcon,
  Layers,
  Maximize2,
  Recycle,
  RotateCcw,
  Search,
  Sparkles,
  Trash,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EngineBanner } from "../components/common";
import { Lightbox } from "../components/Lightbox";
import { useConfirm } from "../components/Modal";
import { Thumb } from "../components/Thumb";
import { Badge, Button, cx, EmptyState, IconButton, Kbd, Pagination, Segmented, Select, Skeleton, Switch, Tabs, TextInput } from "../components/ui";
import { api, type GroupQuery } from "../lib/api";
import { bitrate, bytes, codecLabel, copyText, duration, formatLabel, num, resolution } from "../lib/format";
import { useDebounced, useHotkeys, useStored } from "../lib/hooks";
import { startJob } from "../lib/jobs";
import { isActive, latestLive, useLive } from "../lib/live";
import { errorMessage, toast } from "../lib/toast";
import type { Decision, FileRow, Group, GroupKind, GroupPage, Member, RemoveMode } from "../lib/types";

type Prefs = {
  kind: GroupKind;
  media: "all" | "image" | "video";
  status: "pending" | "ignored" | "applied" | "all";
  sort: "reclaim" | "size" | "count" | "confidence";
  pageSize: number;
  mode: RemoveMode | null;
  dryRun: boolean;
};
const DEFAULT_PREFS: Prefs = { kind: "exact", media: "all", status: "pending", sort: "reclaim", pageSize: 24, mode: null, dryRun: false };

const KIND_META: Record<GroupKind, { label: string; icon: typeof Copy; tone: "exact" | "similar" | "burst"; hint: string }> = {
  exact: { label: "Exact", icon: CopyCheck, tone: "exact", hint: "Byte-identical copies" },
  similar: { label: "Similar", icon: Layers, tone: "similar", hint: "Same picture or video, different file (resized, recompressed, converted)" },
  burst: { label: "Burst", icon: Sparkles, tone: "burst", hint: "Similar shots taken moments apart — kept by default" },
};

const MODE_TEXT: Record<RemoveMode, string> = {
  quarantine: "Files are moved into a .ofs-quarantine folder on the same drive. You can restore them any time from Quarantine.",
  recycle: "Files are sent to the Windows Recycle Bin.",
  delete: "Files are permanently deleted. This cannot be undone.",
};

// ---------------------------------------------------------------- member card

const MemberCard = memo(function MemberCard({
  m,
  index,
  group,
  onDecide,
  onKeepOnly,
  onOpen,
}: {
  m: Member;
  index: number;
  group: Group;
  onDecide: (m: Member, d: Decision | null) => void;
  onKeepOnly: (g: Group, m: Member) => void;
  onOpen: (g: Group, index: number) => void;
}) {
  const isKeeper = m.id === group.keeper_id;
  const remove = m.effective === "remove";
  const locked = group.status === "applied";
  return (
    <div
      className={cx(
        "group/member flex min-w-0 flex-col overflow-hidden rounded-lg border bg-panel-2 transition-colors",
        remove ? "border-remove/35" : "border-keep/30",
        locked && "opacity-70",
      )}
    >
      <button onClick={() => onOpen(group, index)} className="group/thumb relative block aspect-[4/3] w-full" title="Open preview">
        <Thumb file={m} className="absolute inset-0" rounded="rounded-none" />
        {remove && <div className="pointer-events-none absolute inset-0 bg-[repeating-linear-gradient(135deg,rgba(251,113,133,0.07)_0_6px,transparent_6px_14px)]" />}
        <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
          {index < 9 && <span className="flex size-4.5 items-center justify-center rounded bg-black/70 font-mono text-[10px] text-fg-2 ring-1 ring-white/10">{index + 1}</span>}
          {isKeeper && (
            <span className="flex h-4.5 items-center gap-1 rounded bg-warn/90 px-1.5 text-[10px] font-semibold text-black" title="Auto-chosen best file">
              <Crown className="size-3" /> Best
            </span>
          )}
        </div>
        <span
          className={cx(
            "absolute top-1.5 right-1.5 rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wide uppercase ring-1",
            remove ? "bg-remove/90 text-white ring-remove" : "bg-keep/90 text-black ring-keep",
          )}
        >
          {remove ? "Remove" : "Keep"}
        </span>
        <span className="absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-fg-2">{formatLabel(m)}</span>
        <span className="absolute right-1.5 bottom-1.5 flex size-6 items-center justify-center rounded bg-black/60 text-fg-2 opacity-0 transition group-hover/thumb:opacity-100">
          <Maximize2 className="size-3.5" />
        </span>
      </button>

      <div className="flex min-w-0 flex-1 flex-col p-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg" title={m.name}>
            {m.name}
          </span>
          {m.decision !== null && !locked && (
            <button
              onClick={() => onDecide(m, null)}
              title={`Manual choice (automatic: ${m.auto_action}). Click to go back to automatic.`}
              className="flex h-4.5 shrink-0 items-center gap-0.5 rounded border border-accent/30 bg-accent/10 px-1 text-[10px] text-accent-2 hover:bg-accent/20"
            >
              <Undo2 className="size-2.5" /> manual
            </button>
          )}
        </div>
        <button
          className="truncate-start mt-0.5 text-left font-mono text-[10.5px] text-muted hover:text-fg-2"
          title={`${m.dir}\nClick to copy full path`}
          onClick={async () => (await copyText(m.path)) && toast.success("Path copied", m.path)}
        >
          {m.dir}
        </button>
        <div className="mt-2 space-y-0.5 text-[11px] text-fg-2 tabular">
          <div className="flex justify-between gap-2">
            <span>{resolution(m)}</span>
            <span className="font-semibold text-fg">{bytes(m.size)}</span>
          </div>
          <div className="truncate text-muted">
            {m.kind === "video"
              ? [duration(m.duration), codecLabel(m.vcodec), m.bit_depth && m.bit_depth > 8 ? `${m.bit_depth}-bit` : "", m.fps ? `${Math.round(m.fps)} fps` : "", bitrate(m.bitrate)].filter(Boolean).join(" · ")
              : [formatLabel(m), m.jpeg_quality ? `q${m.jpeg_quality}` : "", m.camera ?? (m.has_exif ? "" : "no EXIF")].filter(Boolean).join(" · ")}
          </div>
          <div className="flex items-center gap-2 text-muted">
            <span title="Absolute quality score (0–100)">
              Q <span className="text-fg-2">{m.quality !== null ? m.quality.toFixed(1) : "—"}</span>
            </span>
            <span title="Relative score inside the group (keeper = 100)">
              score <span className="text-fg-2">{m.score.toFixed(0)}</span>
            </span>
            <span title="Rank inside the group">#{m.rank + 1}</span>
            {m.distance > 0 && <span title="Perceptual distance to the keeper">Δ{m.distance}</span>}
          </div>
        </div>
        {m.reasons.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {m.reasons.slice(0, 4).map((r) => (
              <span key={r} className={cx("max-w-full truncate rounded border px-1.5 py-px text-[10px]", remove ? "border-remove/20 bg-remove/6 text-[#f6a5b2]" : "border-line-strong bg-elevated text-fg-2")} title={r}>
                {r}
              </span>
            ))}
          </div>
        )}
        <div className="mt-auto flex items-center gap-1 pt-2.5">
          <div className="grid min-w-0 flex-1 grid-cols-2 rounded-md border border-line bg-panel p-0.5" role="radiogroup" aria-label="Decision">
            <button
              role="radio"
              aria-checked={!remove}
              disabled={locked}
              onClick={() => onDecide(m, "keep")}
              className={cx("flex h-5.5 items-center justify-center gap-1 rounded text-[11px] font-medium transition", !remove ? "bg-keep/18 text-keep" : "text-muted hover:text-fg")}
            >
              <Check className="size-3" /> Keep
            </button>
            <button
              role="radio"
              aria-checked={remove}
              disabled={locked}
              onClick={() => onDecide(m, "remove")}
              className={cx("flex h-5.5 items-center justify-center gap-1 rounded text-[11px] font-medium transition", remove ? "bg-remove/18 text-remove" : "text-muted hover:text-fg")}
            >
              <X className="size-3" /> Remove
            </button>
          </div>
          <IconButton icon={Crown} size="xs" label="Keep only this file (remove the others)" disabled={locked} onClick={() => onKeepOnly(group, m)} />
          <IconButton icon={Copy} size="xs" label="Copy full path" onClick={async () => (await copyText(m.path)) && toast.success("Path copied", m.path)} />
        </div>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------- group card

const GroupCard = memo(function GroupCard({
  group,
  focused,
  onFocus,
  onDecide,
  onKeepOnly,
  onReset,
  onStatus,
  onOpen,
}: {
  group: Group;
  focused: boolean;
  onFocus: () => void;
  onDecide: (m: Member, d: Decision | null) => void;
  onKeepOnly: (g: Group, m: Member) => void;
  onReset: (g: Group) => void;
  onStatus: (g: Group, s: "pending" | "ignored") => void;
  onOpen: (g: Group, index: number, compare?: boolean) => void;
}) {
  const meta = KIND_META[group.kind];
  const hasManual = group.members.some((m) => m.decision !== null);
  const removeCount = group.members.filter((m) => m.effective === "remove").length;
  return (
    <article
      data-group-id={group.id}
      onMouseDown={onFocus}
      className={cx(
        "scroll-mt-28 rounded-xl border bg-panel transition-shadow",
        focused ? "border-accent/50 shadow-[0_0_0_1px_rgba(91,140,255,0.35)]" : "border-line",
        group.status !== "pending" && "opacity-80",
      )}
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5">
        <Badge tone={meta.tone} icon={meta.icon}>
          {meta.label}
        </Badge>
        <span className="flex items-center gap-1.5 text-xs text-fg-2">
          {group.media === "video" ? <Film className="size-3.5 text-muted" /> : <ImageIcon className="size-3.5 text-muted" />}
          {group.member_count} {group.media === "video" ? "videos" : "images"}
        </span>
        <span className="text-xs text-muted tabular">{bytes(group.total_bytes)} total</span>
        <span className="text-xs text-muted tabular" title="Match confidence">
          {Math.round(group.confidence * 100)}% match
        </span>
        {group.status !== "pending" && (
          <Badge tone={group.status === "applied" ? "keep" : "faint"} className="capitalize">
            {group.status}
          </Badge>
        )}
        {hasManual && (
          <Badge tone="accent" title="Contains manual decisions">
            manual
          </Badge>
        )}
        <span className="ml-auto flex items-baseline gap-1.5 text-xs">
          <span className="text-muted">{removeCount ? `remove ${removeCount} ·` : "nothing to remove"}</span>
          <span className={cx("text-[14px] font-semibold tabular", group.reclaim_bytes > 0 ? "text-keep" : "text-faint")}>{bytes(group.reclaim_bytes)}</span>
        </span>
        <div className="flex items-center gap-0.5">
          {group.members.length > 1 && <IconButton icon={Columns2} label="Compare side by side" onClick={() => onOpen(group, 0, true)} />}
          <IconButton icon={RotateCcw} label="Reset decisions to automatic" disabled={!hasManual || group.status === "applied"} onClick={() => onReset(group)} />
          {group.status === "ignored" ? (
            <IconButton icon={Eye} label="Restore group (back to pending)" onClick={() => onStatus(group, "pending")} />
          ) : (
            <IconButton icon={EyeOff} label="Ignore group (not a duplicate)" disabled={group.status === "applied"} onClick={() => onStatus(group, "ignored")} />
          )}
        </div>
      </header>
      {group.warning && (
        <div className="flex items-center gap-2 border-b border-warn/20 bg-warn/8 px-4 py-1.5 text-xs text-warn">
          <TriangleAlert className="size-3.5 shrink-0" /> {group.warning}
        </div>
      )}
      <div className="grid gap-2.5 p-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))" }}>
        {group.members.map((m, i) => (
          <MemberCard key={m.id} m={m} index={i} group={group} onDecide={onDecide} onKeepOnly={onKeepOnly} onOpen={onOpen} />
        ))}
      </div>
    </article>
  );
});

function GroupSkeleton() {
  return (
    <div className="rounded-xl border border-line bg-panel">
      <div className="flex gap-3 border-b border-line px-4 py-3">
        <Skeleton className="h-5 w-16" />
        <Skeleton className="h-5 w-40" />
        <Skeleton className="ml-auto h-5 w-20" />
      </div>
      <div className="grid gap-2.5 p-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))" }}>
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="overflow-hidden rounded-lg border border-line">
            <Skeleton className="aspect-[4/3] rounded-none" />
            <div className="space-y-1.5 p-2.5">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- page

export function DuplicatesPage() {
  const qc = useQueryClient();
  const [prefs, setPrefs] = useStored<Prefs>("duplicates", DEFAULT_PREFS);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const [focusIdx, setFocusIdx] = useState(0);
  const [lightbox, setLightbox] = useState<{ groupId: number; index: number; compare: boolean } | null>(null);
  const confirm = useConfirm();
  const settings = useQuery({ queryKey: ["settings"], queryFn: api.settings, staleTime: 60_000 });
  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats });
  const live = useLive();
  const applyJob = latestLive(live, ["apply"]);
  const applying = isActive(applyJob?.job);
  const mode: RemoveMode = prefs.mode ?? settings.data?.removeMode ?? "quarantine";
  const set = <K extends keyof Prefs>(k: K, v: Prefs[K]) => setPrefs((p) => ({ ...p, [k]: v }));

  const query: GroupQuery = { kind: prefs.kind, media: prefs.media, status: prefs.status, sort: prefs.sort, page, pageSize: prefs.pageSize, q };
  const groups = useQuery({ queryKey: ["groups", query], queryFn: () => api.groups(query), placeholderData: keepPreviousData });
  const data = groups.data;
  const items = useMemo(() => data?.items ?? [], [data]);

  useEffect(() => {
    setPage(1);
  }, [prefs.kind, prefs.media, prefs.status, prefs.sort, prefs.pageSize, q]);
  useEffect(() => {
    setFocusIdx(0);
  }, [page, prefs.kind, prefs.media, prefs.status, q]);

  // ---- cache patching (keep list order stable while the user works)
  const patch = useCallback(
    (updated: Group[]) => {
      const byId = new Map(updated.map((g) => [g.id, g]));
      qc.setQueriesData<GroupPage>({ queryKey: ["groups"] }, (old) => {
        if (!old) return old;
        let changed = false;
        const counts = structuredClone(old.counts);
        const nextItems = old.items.map((g) => {
          const u = byId.get(g.id);
          if (!u) return g;
          changed = true;
          const delta = u.reclaim_bytes - g.reclaim_bytes;
          if (counts[g.kind]) counts[g.kind].reclaim += delta;
          if (counts.all) counts.all.reclaim += delta;
          return u;
        });
        return changed ? { ...old, items: nextItems, counts } : old;
      });
      void qc.invalidateQueries({ queryKey: ["stats"] });
      void qc.invalidateQueries({ queryKey: ["groups"], refetchType: "none" });
    },
    [qc],
  );

  const run = useCallback(
    async (fn: () => Promise<Group | Group[]>) => {
      try {
        const r = await fn();
        patch(Array.isArray(r) ? r : [r]);
      } catch (e) {
        toast.error("Change not saved", errorMessage(e));
      }
    },
    [patch],
  );

  const onDecide = useCallback((m: Member, d: Decision | null) => run(() => api.setDecision(m.id, d)), [run]);
  const onKeepOnly = useCallback((g: Group, m: Member) => run(() => api.keepOnly(g.id, m.id)), [run]);
  const onReset = useCallback((g: Group) => run(() => api.resetGroup(g.id)), [run]);
  const onStatus = useCallback((g: Group, s: "pending" | "ignored") => run(() => api.setGroupStatus(g.id, s)), [run]);
  const onOpen = useCallback((g: Group, index: number, compare = false) => setLightbox({ groupId: g.id, index, compare }), []);

  // ---- keyboard
  const listRef = useRef<HTMLDivElement>(null);
  const focusGroup = (i: number) => {
    const idx = Math.max(0, Math.min(items.length - 1, i));
    setFocusIdx(idx);
    const g = items[idx];
    if (g) listRef.current?.querySelector(`[data-group-id="${g.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  useHotkeys(
    (e) => {
      const g = items[focusIdx];
      if (e.key === "j") focusGroup(focusIdx + 1);
      else if (e.key === "k") focusGroup(focusIdx - 1);
      else if (/^[1-9]$/.test(e.key) && g) {
        const m = g.members[Number(e.key) - 1];
        if (m && g.status !== "applied") void onKeepOnly(g, m);
      } else if (e.key === "i" && g && g.status !== "applied") void onStatus(g, g.status === "ignored" ? "pending" : "ignored");
      else if (e.key === "u" && g) void onReset(g);
      else if (e.key === "o" && g) onOpen(g, 0);
      else if (e.key === "c" && g && g.members.length > 1) onOpen(g, 0, true);
      else if (e.key === "n" && data && page * prefs.pageSize < data.total) setPage(page + 1);
      else if (e.key === "p" && page > 1) setPage(page - 1);
      else return;
      e.preventDefault();
    },
    !lightbox,
  );

  // ---- apply
  const pagePending = items.filter((g) => g.status === "pending" && !g.warning);
  const pageFiles = pagePending.reduce((a, g) => a + g.members.filter((m) => m.effective === "remove").length, 0);
  const pageBytes = pagePending.reduce((a, g) => a + g.reclaim_bytes, 0);
  const kindCount = data?.counts?.[prefs.kind];
  const exactReclaim = stats.data?.groups.exact.reclaim ?? 0;
  const tabFiltered = prefs.media !== "all" || !!q || prefs.status !== "pending";

  const fetchAllIds = async (): Promise<number[]> => {
    const ids: number[] = [];
    for (let p = 1; p <= 500; p++) {
      const r = await api.groups({ ...query, status: "pending", page: p, pageSize: 200 });
      ids.push(...r.items.map((g) => g.id));
      if (p * 200 >= r.total) break;
    }
    return ids;
  };

  const askApply = (what: "page" | "exact" | "tab") => {
    const dry = prefs.dryRun;
    const scope =
      what === "page"
        ? `${num(pageFiles)} files (${bytes(pageBytes)}) from the ${pagePending.length} pending groups on this page`
        : what === "exact"
          ? `every file marked remove in all pending exact groups (${bytes(exactReclaim)})`
          : `every file marked remove in all pending ${KIND_META[prefs.kind].label.toLowerCase()} groups${prefs.media !== "all" || q ? " matching the current filters" : ""}${prefs.status === "pending" && kindCount ? ` (${bytes(kindCount.reclaim)})` : ""}`;
    confirm.ask(
      {
        title: dry ? "Dry run: preview removal" : `Remove files — ${mode === "recycle" ? "Recycle Bin" : mode}`,
        body: (
          <>
            <p>
              {dry ? "Report what would be removed: " : "Remove "}
              {scope}.
            </p>
            {!dry && <p className={cx("mt-2", mode === "delete" ? "font-medium text-remove" : "text-muted")}>{MODE_TEXT[mode]}</p>}
            <p className="mt-2 text-xs text-muted">Groups where every file is marked remove are skipped. Keepers are never touched.</p>
          </>
        ),
        confirmLabel: dry ? "Run dry run" : mode === "delete" ? "Delete permanently" : mode === "recycle" ? "Move to Recycle Bin" : "Move to quarantine",
        danger: !dry && mode === "delete",
        typeToConfirm: !dry && mode === "delete" ? "DELETE" : undefined,
      },
      async () => {
        let body: Parameters<typeof api.apply>[0];
        if (what === "page") body = { mode, groupIds: pagePending.map((g) => g.id), dryRun: dry };
        else if (what === "exact") body = { mode, kind: "exact", dryRun: dry };
        else if (!tabFiltered || (prefs.media === "all" && !q)) body = { mode, kind: prefs.kind, dryRun: dry };
        else {
          const ids = await fetchAllIds();
          if (!ids.length) {
            toast.info("No pending groups match the filters");
            return;
          }
          body = { mode, groupIds: ids, dryRun: dry };
        }
        await startJob("apply", () => api.apply(body));
      },
    );
  };

  const lbGroup = lightbox ? items.find((g) => g.id === lightbox.groupId) : null;
  const total = data?.total ?? 0;
  const meta = KIND_META[prefs.kind];

  return (
    <>
      <EngineBanner compact />
      <Tabs
        value={prefs.kind}
        onChange={(v) => set("kind", v)}
        tabs={(["exact", "similar", "burst"] as const).map((k) => ({
          value: k,
          label: KIND_META[k].label,
          icon: KIND_META[k].icon,
          count: data?.counts ? num(data.counts[k]?.count ?? 0) : "…",
          sub: data?.counts ? bytes(data.counts[k]?.reclaim ?? 0) : undefined,
        }))}
      />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Segmented
          value={prefs.media}
          onChange={(v) => set("media", v)}
          options={[
            { value: "all", label: "All media" },
            { value: "image", label: "Images", icon: ImageIcon },
            { value: "video", label: "Videos", icon: Film },
          ]}
        />
        <Select value={prefs.status} onChange={(e) => set("status", e.target.value as Prefs["status"])} aria-label="Status">
          <option value="pending">Pending</option>
          <option value="ignored">Ignored</option>
          <option value="applied">Applied</option>
          <option value="all">All statuses</option>
        </Select>
        <Select value={prefs.sort} onChange={(e) => set("sort", e.target.value as Prefs["sort"])} aria-label="Sort">
          <option value="reclaim">Sort: reclaimable</option>
          <option value="size">Sort: total size</option>
          <option value="count">Sort: most files</option>
          <option value="confidence">Sort: confidence</option>
        </Select>
        <TextInput icon={Search} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search paths…" className="w-64" spellCheck={false} />
        {search && <IconButton icon={X} label="Clear search" onClick={() => setSearch("")} />}
        <span className="ml-auto hidden truncate text-xs text-muted xl:block">{meta.hint}</span>
      </div>

      {/* bulk bar */}
      <div className="sticky top-0 z-20 -mx-6 mt-3 border-y border-line bg-bg/92 px-6 py-2 backdrop-blur">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted">Removal</span>
          <Segmented
            value={mode}
            onChange={(v) => set("mode", v)}
            options={[
              { value: "quarantine", label: "Quarantine", icon: Archive, title: MODE_TEXT.quarantine },
              { value: "recycle", label: "Recycle Bin", icon: Recycle, title: MODE_TEXT.recycle },
              { value: "delete", label: "Delete", icon: Trash, title: MODE_TEXT.delete, tone: "danger" },
            ]}
          />
          <div className="mx-1 h-5 w-px bg-line" />
          <Switch checked={prefs.dryRun} onChange={(v) => set("dryRun", v)} label={<span className="text-xs text-fg-2">Dry run</span>} />
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" disabled={!pageFiles || applying} onClick={() => askApply("page")} title="Apply decisions of the pending groups on this page">
              Apply this page{pageFiles ? ` · ${bytes(pageBytes)}` : ""}
            </Button>
            {prefs.kind !== "exact" && (
              <Button size="sm" variant="secondary" disabled={!exactReclaim || applying} onClick={() => askApply("exact")}>
                Apply all exact · {bytes(exactReclaim)}
              </Button>
            )}
            <Button size="sm" variant={mode === "delete" && !prefs.dryRun ? "danger" : "primary"} disabled={!total || applying} onClick={() => askApply("tab")}>
              {applying ? "Applying…" : `Apply all ${meta.label.toLowerCase()}${prefs.status === "pending" && kindCount ? ` · ${bytes(kindCount.reclaim)}` : ""}`}
            </Button>
          </div>
        </div>
      </div>

      <div className="mt-2 mb-3 flex items-center gap-3 text-[11px] text-faint">
        <span className="tabular">{groups.isFetching && !groups.isLoading ? "Updating…" : `${num(total)} groups`}</span>
        <span className="ml-auto hidden items-center gap-1.5 lg:flex">
          <Kbd>J</Kbd>/<Kbd>K</Kbd> next/prev group <Kbd>1</Kbd>–<Kbd>9</Kbd> keep only <Kbd>I</Kbd> ignore <Kbd>U</Kbd> reset <Kbd>O</Kbd> preview <Kbd>C</Kbd> compare <Kbd>N</Kbd>/<Kbd>P</Kbd> page
        </span>
      </div>

      <div ref={listRef} className="space-y-3">
        {groups.isLoading ? (
          Array.from({ length: 3 }).map((_, i) => <GroupSkeleton key={i} />)
        ) : groups.error ? (
          <EmptyState icon={TriangleAlert} title="Could not load groups" body={errorMessage(groups.error)} />
        ) : items.length === 0 ? (
          <div className="rounded-xl border border-line bg-panel">
            <EmptyState
              icon={meta.icon}
              title={q || prefs.media !== "all" || prefs.status !== "pending" ? "No groups match these filters" : `No ${meta.label.toLowerCase()} duplicates`}
              body={q || prefs.media !== "all" || prefs.status !== "pending" ? "Try another media type, status or search." : "Run a scan to find duplicates, or check the other tabs."}
            />
          </div>
        ) : (
          items.map((g, i) => (
            <GroupCard
              key={g.id}
              group={g}
              focused={i === focusIdx}
              onFocus={() => setFocusIdx(i)}
              onDecide={onDecide}
              onKeepOnly={onKeepOnly}
              onReset={onReset}
              onStatus={onStatus}
              onOpen={onOpen}
            />
          ))
        )}
      </div>

      <div className="mt-4 flex items-center justify-between gap-3">
        <Pagination page={page} pageSize={prefs.pageSize} total={total} onPage={(p) => {
          setPage(p);
          document.getElementById("main-scroll")?.scrollTo({ top: 0 });
        }} className="flex-1" />
        <Select value={String(prefs.pageSize)} onChange={(e) => set("pageSize", Number(e.target.value))} aria-label="Groups per page" className="ml-auto">
          {[12, 24, 48, 96].map((n) => (
            <option key={n} value={n}>
              {n} per page
            </option>
          ))}
        </Select>
      </div>

      {lightbox && lbGroup && (
        <Lightbox
          files={lbGroup.members}
          index={lightbox.index}
          startCompare={lightbox.compare}
          keeperId={lbGroup.keeper_id}
          onClose={() => setLightbox(null)}
          title={
            <span>
              <span className="font-medium text-fg">{KIND_META[lbGroup.kind].label} group</span> · {lbGroup.member_count} files · {bytes(lbGroup.total_bytes)} · reclaim{" "}
              <span className="text-keep">{bytes(lbGroup.reclaim_bytes)}</span>
            </span>
          }
          renderActions={(f: FileRow | Member) => {
            const m = f as Member;
            const remove = m.effective === "remove";
            if (lbGroup.status === "applied") return null;
            return (
              <div className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" variant={!remove ? "keep" : "ghost"} icon={Check} onClick={() => onDecide(m, "keep")}>
                  Keep
                </Button>
                <Button size="sm" variant={remove ? "danger" : "ghost"} icon={X} onClick={() => onDecide(m, "remove")}>
                  Remove
                </Button>
                <Button size="sm" variant="subtle" icon={Crown} onClick={() => onKeepOnly(lbGroup, m)}>
                  Keep only
                </Button>
              </div>
            );
          }}
        />
      )}
      {confirm.element}
    </>
  );
}
