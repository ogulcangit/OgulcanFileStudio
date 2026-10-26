import { Film, ImageOff, Play } from "lucide-react";
import { useState } from "react";
import { thumbUrl } from "../lib/api";
import { duration } from "../lib/format";
import type { FileRow } from "../lib/types";
import { cx } from "./ui";

/** Lazy thumbnail from /api/thumb/:id with skeleton and error fallback. */
export function Thumb({
  file,
  className,
  fit = "contain",
  showVideoBadge = true,
  rounded = "rounded-md",
}: {
  file: Pick<FileRow, "id" | "kind" | "duration" | "name">;
  className?: string;
  fit?: "contain" | "cover";
  showVideoBadge?: boolean;
  rounded?: string;
}) {
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  return (
    <div className={cx(/\babsolute\b/.test(className ?? "") ? "" : "relative", "overflow-hidden bg-[#0c0d11]", rounded, className)}>
      {state === "loading" && <div className="absolute inset-0 animate-pulse bg-elevated/50" />}
      {state === "error" ? (
        <div className="absolute inset-0 flex items-center justify-center text-faint">
          {file.kind === "video" ? <Film className="size-6" /> : <ImageOff className="size-6" />}
        </div>
      ) : (
        <img
          src={thumbUrl(file.id)}
          alt={file.name}
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setState("ok")}
          onError={() => setState("error")}
          className={cx("absolute inset-0 size-full transition-opacity duration-200", fit === "cover" ? "object-cover" : "object-contain", state === "ok" ? "opacity-100" : "opacity-0")}
        />
      )}
      {showVideoBadge && file.kind === "video" && (
        <>
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover/thumb:opacity-100">
            <span className="flex size-9 items-center justify-center rounded-full bg-black/60 ring-1 ring-white/20 backdrop-blur">
              <Play className="ml-0.5 size-4 fill-white text-white" />
            </span>
          </div>
          {file.duration ? (
            <span className="absolute right-1.5 bottom-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-white tabular">{duration(file.duration)}</span>
          ) : null}
        </>
      )}
    </div>
  );
}
