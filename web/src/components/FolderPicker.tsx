import { useQuery } from "@tanstack/react-query";
import { ArrowUp, ChevronRight, Folder, FolderOpen, FolderPlus, HardDrive, Monitor, Plus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { Modal } from "./Modal";
import { Button, cx, EmptyState, ErrorNote, IconButton, Skeleton, TextInput } from "./ui";

function crumbs(path: string): { label: string; path: string }[] {
  if (!path) return [];
  const isWin = /^[a-zA-Z]:\\/.test(path) || path.startsWith("\\\\");
  const sep = isWin ? "\\" : "/";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const out: { label: string; path: string }[] = [];
  let acc = isWin ? "" : "/";
  parts.forEach((p, i) => {
    if (isWin && i === 0) acc = `${p}\\`;
    else acc = acc.endsWith(sep) ? acc + p : acc + sep + p;
    out.push({ label: p, path: acc });
  });
  return out;
}

export function FolderPicker({
  open,
  onClose,
  onPick,
  title = "Choose a folder",
  confirmLabel = "Select folder",
  initialPath,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (path: string) => void;
  title?: string;
  confirmLabel?: string;
  initialPath?: string | null;
}) {
  const [path, setPath] = useState<string | null>(initialPath ?? null);
  const [selected, setSelected] = useState<string | null>(null);
  const [manual, setManual] = useState("");
  useEffect(() => {
    if (open) {
      setPath(initialPath ?? null);
      setSelected(null);
      setManual(initialPath ?? "");
    }
  }, [open, initialPath]);

  const q = useQuery({ queryKey: ["fs", path ?? ""], queryFn: () => api.fsList(path), enabled: open, staleTime: 10_000, retry: false });
  const listing = q.data;
  const atDrives = !path;
  const target = selected ?? (atDrives ? null : path);
  const bc = useMemo(() => crumbs(path ?? ""), [path]);

  const go = (p: string | null) => {
    setPath(p);
    setSelected(null);
    setManual(p ?? "");
  };
  const up = () => {
    if (!path) return;
    go(listing?.parent ?? null);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-2xl"
      icon={<FolderOpen className="size-4 text-accent-2" />}
      footer={
        <>
          <div className="mr-auto min-w-0 truncate font-mono text-xs text-muted" title={target ?? ""}>
            {target ? target : "Select a drive or folder"}
          </div>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon={FolderPlus}
            disabled={!target}
            onClick={() => {
              if (target) {
                onPick(target);
                onClose();
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex items-center gap-2">
        <IconButton icon={ArrowUp} label="Up one level" disabled={atDrives} onClick={up} />
        <form
          className="flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            const v = manual.trim();
            go(v || null);
          }}
        >
          <TextInput value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Type a path, e.g. D:\Photos — Enter to open" spellCheck={false} className="font-mono" />
        </form>
      </div>

      <nav className="mt-3 flex min-h-6 flex-wrap items-center gap-0.5 text-xs text-muted" aria-label="Breadcrumb">
        <button onClick={() => go(null)} className={cx("flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg", atDrives && "text-fg")}>
          <Monitor className="size-3.5" /> This PC
        </button>
        {bc.map((c, i) => (
          <span key={c.path} className="flex items-center gap-0.5">
            <ChevronRight className="size-3 text-faint" />
            <button onClick={() => go(c.path)} className={cx("max-w-48 truncate rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg", i === bc.length - 1 && "text-fg")}>
              {c.label}
            </button>
          </span>
        ))}
      </nav>

      <div className="mt-2 h-[340px] overflow-auto rounded-lg border border-line bg-panel-2/50">
        {q.isLoading ? (
          <div className="space-y-1.5 p-2">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-7" />
            ))}
          </div>
        ) : q.error ? (
          <div className="p-3">
            <ErrorNote error={q.error} />
          </div>
        ) : !listing?.entries.length ? (
          <EmptyState icon={Folder} title={atDrives ? "No drives found" : "No subfolders"} body={atDrives ? undefined : "You can still select this folder."} />
        ) : (
          <ul className="p-1" role="listbox">
            {listing.entries.map((e) => {
              const isSel = selected === e.path;
              return (
                <li key={e.path}>
                  <button
                    role="option"
                    aria-selected={isSel}
                    onClick={() => setSelected(isSel ? null : e.path)}
                    onDoubleClick={() => go(e.path)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter") go(e.path);
                    }}
                    className={cx(
                      "group flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors",
                      isSel ? "bg-accent/15 text-fg ring-1 ring-accent/40" : "text-fg-2 hover:bg-hover hover:text-fg",
                    )}
                  >
                    {atDrives ? <HardDrive className="size-4 shrink-0 text-muted" /> : <Folder className={cx("size-4 shrink-0", isSel ? "text-accent-2" : "text-[#d4a656]")} />}
                    <span className="min-w-0 flex-1 truncate">{e.name}</span>
                    <span
                      role="button"
                      tabIndex={-1}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        go(e.path);
                      }}
                      className="rounded p-0.5 text-faint opacity-0 transition group-hover:opacity-100 hover:bg-elevated hover:text-fg"
                      title="Open"
                    >
                      <ChevronRight className="size-3.5" />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p className="mt-2 text-[11px] text-faint">Click to select · double-click to open · system and hidden folders are not shown</p>
    </Modal>
  );
}

/** Editable list of folder paths (preferred / avoided folders, compress sources…). */
export function PathList({
  value,
  onChange,
  emptyText = "No folders",
  addLabel = "Add folder",
  pickerTitle,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  emptyText?: string;
  addLabel?: string;
  pickerTitle?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="overflow-hidden rounded-md border border-line bg-panel-2/60">
        {value.length === 0 ? (
          <div className="px-3 py-2.5 text-xs text-faint">{emptyText}</div>
        ) : (
          <ul className="divide-y divide-line">
            {value.map((p) => (
              <li key={p} className="group flex items-center gap-2 px-2.5 py-1.5">
                <Folder className="size-3.5 shrink-0 text-[#d4a656]" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2" title={p}>
                  {p}
                </span>
                <button onClick={() => onChange(value.filter((x) => x !== p))} className="rounded p-0.5 text-faint opacity-60 transition group-hover:opacity-100 hover:bg-hover hover:text-remove" aria-label={`Remove ${p}`}>
                  <X className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Button size="sm" variant="ghost" icon={Plus} className="mt-1.5 -ml-1" onClick={() => setOpen(true)}>
        {addLabel}
      </Button>
      <FolderPicker
        open={open}
        onClose={() => setOpen(false)}
        title={pickerTitle}
        onPick={(p) => {
          if (!value.some((x) => x.toLowerCase() === p.toLowerCase())) onChange([...value, p]);
        }}
      />
    </div>
  );
}

/** Tag-style editor for glob patterns. */
export function TagInput({ value, onChange, placeholder }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState("");
  const add = () => {
    const parts = text
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => !value.includes(s));
    if (parts.length) onChange([...value, ...parts]);
    setText("");
  };
  return (
    <div className="rounded-md border border-line-strong bg-panel-2 p-1.5 focus-within:border-accent/70">
      <div className="flex flex-wrap gap-1">
        {value.map((v) => (
          <span key={v} className="inline-flex h-6 items-center gap-1 rounded border border-line-strong bg-elevated pr-1 pl-2 font-mono text-[11px] text-fg-2">
            {v}
            <button onClick={() => onChange(value.filter((x) => x !== v))} className="rounded p-0.5 text-faint hover:text-remove" aria-label={`Remove ${v}`}>
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add();
            } else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={add}
          placeholder={value.length ? "" : placeholder}
          className="h-6 min-w-40 flex-1 bg-transparent px-1 font-mono text-xs text-fg outline-none placeholder:font-sans placeholder:text-faint"
          spellCheck={false}
        />
      </div>
    </div>
  );
}
