import { ChevronLeft, ChevronRight, Columns2, Copy, Crown, Info, Square, X, ZoomIn } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { mediaUrl, thumbUrl } from "../lib/api";
import { bitrate, bytes, codecLabel, copyText, dateTime, duration, formatLabel, resolution } from "../lib/format";
import { toast } from "../lib/toast";
import type { FileRow, Member } from "../lib/types";
import { Thumb } from "./Thumb";
import { Badge, cx, IconButton, Kbd, Segmented } from "./ui";

const BROWSER_IMAGES = new Set(["jpg", "jpeg", "jpe", "jfif", "png", "apng", "gif", "webp", "avif", "bmp", "ico", "svg"]);

export function canShowImage(f: Pick<FileRow, "ext" | "format">) {
  return BROWSER_IMAGES.has((f.ext || "").toLowerCase()) && f.format !== "raw";
}

export function canPlayVideo(f: Pick<FileRow, "ext" | "vcodec">) {
  const ext = (f.ext || "").toLowerCase();
  if (ext === "mp4" || ext === "m4v" || ext === "webm") return true;
  if (ext === "mov") return !f.vcodec || /^(h264|avc1?)$/i.test(f.vcodec);
  return false;
}

function isMember(f: FileRow | Member): f is Member {
  return "rank" in f;
}

function MediaView({ file }: { file: FileRow }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    setFailed(false);
    setLoaded(false);
    setZoom(false);
  }, [file.id]);

  const fallbackNote = (why: string) => (
    <div className="absolute top-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/10 bg-black/70 px-3 py-1 text-[11px] text-fg-2 backdrop-blur">
      <Info className="size-3.5 text-info" /> {why}
    </div>
  );

  if (file.kind === "video") {
    if (!failed && canPlayVideo(file)) {
      return (
        <video
          key={file.id}
          src={mediaUrl(file.id)}
          poster={thumbUrl(file.id)}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
          className="size-full bg-black object-contain"
        />
      );
    }
    return (
      <div className="relative flex size-full items-center justify-center">
        {fallbackNote(failed ? "Playback failed or file is offline — showing thumbnail" : `${formatLabel(file)}${file.vcodec ? ` / ${codecLabel(file.vcodec)}` : ""} cannot play in the browser — showing thumbnail`)}
        <img src={thumbUrl(file.id)} alt={file.name} className="size-full object-contain" />
      </div>
    );
  }

  const full = canShowImage(file) && !failed;
  return (
    <div className={cx("relative size-full", zoom ? "overflow-auto" : "flex items-center justify-center overflow-hidden")}>
      {!full && fallbackNote(failed ? "Original not reachable — showing thumbnail" : `${formatLabel(file)} is not supported by the browser — showing thumbnail`)}
      {(!full || !loaded) && (
        <img src={thumbUrl(file.id)} alt="" className={cx("size-full object-contain", full && "absolute inset-0 blur-[2px]")} />
      )}
      {full && (
        <img
          src={mediaUrl(file.id)}
          alt={file.name}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          onClick={() => setZoom((z) => !z)}
          className={cx(
            "relative transition-opacity duration-200",
            loaded ? "opacity-100" : "opacity-0",
            zoom ? "max-w-none cursor-zoom-out" : "max-h-full max-w-full cursor-zoom-in object-contain",
          )}
        />
      )}
      {full && loaded && !zoom && (
        <div className="pointer-events-none absolute right-3 bottom-3 flex items-center gap-1 rounded bg-black/60 px-2 py-1 text-[10px] text-fg-2">
          <ZoomIn className="size-3" /> click for 100%
        </div>
      )}
    </div>
  );
}

function InfoBlock({ file, keeperId, actions }: { file: FileRow | Member; keeperId?: number; actions?: ReactNode }) {
  const m = isMember(file) ? file : null;
  const isKeeper = keeperId === file.id;
  return (
    <div className="border-t border-white/8 bg-[#0d0e12]/95 px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {isKeeper && <Crown className="size-4 shrink-0 text-warn" />}
            <span className="truncate text-[13px] font-semibold text-fg" title={file.name}>
              {file.name}
            </span>
            {m && (
              <Badge tone={m.effective === "keep" ? "keep" : "remove"}>
                {m.effective === "keep" ? "Keep" : "Remove"}
                {file.decision ? " · manual" : ""}
              </Badge>
            )}
          </div>
          <button
            onClick={async () => (await copyText(file.path)) && toast.success("Path copied", file.path)}
            className="group mt-0.5 flex max-w-full items-center gap-1.5 text-left font-mono text-[11px] text-muted hover:text-fg-2"
            title="Copy path"
          >
            <span className="truncate-start">{file.path}</span>
            <Copy className="size-3 shrink-0 opacity-0 group-hover:opacity-100" />
          </button>
        </div>
        {actions}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-fg-2 tabular">
        <span>{resolution(file)}</span>
        <span>{bytes(file.size)}</span>
        <span>{formatLabel(file)}</span>
        {file.kind === "video" && (
          <>
            <span>{duration(file.duration)}</span>
            {file.vcodec && <span>{codecLabel(file.vcodec)}</span>}
            {file.fps ? <span>{Math.round(file.fps)} fps</span> : null}
            {file.bitrate ? <span>{bitrate(file.bitrate)}</span> : null}
          </>
        )}
        {file.jpeg_quality ? <span>JPEG q{file.jpeg_quality}</span> : null}
        {file.quality !== null && <span>quality {file.quality?.toFixed(1)}</span>}
        {m && <span>score {m.score.toFixed(1)}</span>}
        {m && m.distance > 0 && <span>distance {m.distance}</span>}
        {file.camera && <span>{file.camera}</span>}
        {file.taken_at ? <span>{dateTime(file.taken_at)}</span> : null}
      </div>
      {m && m.reasons.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {m.reasons.map((r) => (
            <span key={r} className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-fg-2">
              {r}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Pane({ file, label, active, onActivate, keeperId, actions }: { file: FileRow | Member; label?: string; active?: boolean; onActivate?: () => void; keeperId?: number; actions?: ReactNode }) {
  return (
    <div onMouseDown={onActivate} className={cx("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border", active ? "border-accent/50" : "border-white/8")}>
      {label && (
        <span className={cx("absolute top-2 left-2 z-10 flex size-6 items-center justify-center rounded text-xs font-bold", active ? "bg-accent text-white" : "bg-black/70 text-fg-2")}>{label}</span>
      )}
      <div className="checker relative min-h-0 flex-1">
        <div className="absolute inset-0 flex items-center justify-center">
          <MediaView file={file} />
        </div>
      </div>
      <InfoBlock file={file} keeperId={keeperId} actions={actions} />
    </div>
  );
}

export function Lightbox({
  files,
  index,
  onClose,
  startCompare = false,
  keeperId,
  title,
  renderActions,
}: {
  files: (FileRow | Member)[];
  index: number;
  onClose: () => void;
  startCompare?: boolean;
  keeperId?: number;
  title?: ReactNode;
  renderActions?: (f: FileRow | Member) => ReactNode;
}) {
  const [a, setA] = useState(Math.min(index, files.length - 1));
  const [b, setB] = useState(() => (index === 0 ? Math.min(1, files.length - 1) : 0));
  const [compare, setCompare] = useState(startCompare && files.length > 1);
  const [active, setActive] = useState<"a" | "b">("a");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      const n = files.length;
      const step = (d: number) => {
        if (compare && active === "b") setB((x) => (x + d + n) % n);
        else setA((x) => (x + d + n) % n);
      };
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      } else if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "c" && n > 1) setCompare((c) => !c);
      else if (e.key === "Tab" && compare) {
        e.preventDefault();
        setActive((x) => (x === "a" ? "b" : "a"));
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [files.length, compare, active, onClose]);

  const fa = files[a];
  const fb = files[b];
  if (!fa) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex animate-fade-in flex-col bg-black/92 backdrop-blur-sm" role="dialog" aria-modal="true">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-white/8 px-4">
        <div className="min-w-0 flex-1 truncate text-[13px] text-fg-2">{title}</div>
        <div className="hidden items-center gap-2 text-[11px] text-faint lg:flex">
          <Kbd>←</Kbd>
          <Kbd>→</Kbd> browse
          {files.length > 1 && (
            <>
              <Kbd>C</Kbd> compare
            </>
          )}
          {compare && (
            <>
              <Kbd>Tab</Kbd> switch pane
            </>
          )}
          <Kbd>Esc</Kbd> close
        </div>
        {files.length > 1 && (
          <Segmented
            value={compare ? "compare" : "single"}
            onChange={(v) => setCompare(v === "compare")}
            options={[
              { value: "single", label: "Single", icon: Square },
              { value: "compare", label: "Compare", icon: Columns2 },
            ]}
          />
        )}
        <IconButton icon={X} label="Close (Esc)" onClick={onClose} size="md" />
      </header>

      <div className="relative flex min-h-0 flex-1 gap-3 p-3">
        {!compare && files.length > 1 && (
          <>
            <button onClick={() => setA((x) => (x - 1 + files.length) % files.length)} className="absolute top-1/2 left-5 z-20 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/60 text-fg-2 ring-1 ring-white/10 transition hover:bg-black/80 hover:text-white" aria-label="Previous">
              <ChevronLeft className="size-5" />
            </button>
            <button onClick={() => setA((x) => (x + 1) % files.length)} className="absolute top-1/2 right-5 z-20 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/60 text-fg-2 ring-1 ring-white/10 transition hover:bg-black/80 hover:text-white" aria-label="Next">
              <ChevronRight className="size-5" />
            </button>
          </>
        )}
        <Pane file={fa} label={compare ? "A" : undefined} active={compare && active === "a"} onActivate={() => setActive("a")} keeperId={keeperId} actions={renderActions?.(fa)} />
        {compare && fb && <Pane file={fb} label="B" active={active === "b"} onActivate={() => setActive("b")} keeperId={keeperId} actions={renderActions?.(fb)} />}
      </div>

      {files.length > 1 && (
        <div className="flex shrink-0 justify-center gap-2 overflow-x-auto border-t border-white/8 px-4 py-2.5">
          {files.map((f, i) => {
            const isA = i === a;
            const isB = compare && i === b;
            const m = isMember(f) ? f : null;
            return (
              <button
                key={f.id}
                onClick={() => (compare && active === "b" ? setB(i) : setA(i))}
                className={cx(
                  "group/thumb relative h-14 w-20 shrink-0 overflow-hidden rounded-md ring-2 transition",
                  isA ? "ring-accent" : isB ? "ring-similar" : "opacity-60 ring-transparent hover:opacity-100",
                )}
                title={f.name}
              >
                <Thumb file={f} className="size-full" rounded="rounded-md" showVideoBadge={false} fit="cover" />
                {m && <span className={cx("absolute bottom-0.5 left-0.5 size-2 rounded-full ring-1 ring-black/60", m.effective === "keep" ? "bg-keep" : "bg-remove")} />}
                {keeperId === f.id && <Crown className="absolute top-0.5 right-0.5 size-3 text-warn drop-shadow" />}
                {(isA || isB) && compare && <span className="absolute top-0.5 left-0.5 rounded bg-black/70 px-1 text-[9px] font-bold text-white">{isA ? "A" : "B"}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
}
