import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "lucide-react";
import { useSyncExternalStore } from "react";

export type ToastKind = "success" | "error" | "info" | "warn";
type Toast = { id: number; kind: ToastKind; title: string; body?: string; ttl: number };

let toasts: Toast[] = [];
let seq = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function push(kind: ToastKind, title: string, body?: string, ttl = kind === "error" ? 9000 : 5000) {
  const t: Toast = { id: seq++, kind, title, body, ttl };
  toasts = [...toasts.slice(-4), t];
  emit();
  window.setTimeout(() => dismiss(t.id), ttl);
}

function dismiss(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export const toast = {
  success: (title: string, body?: string) => push("success", title, body),
  error: (title: string, body?: string) => push("error", title, body),
  info: (title: string, body?: string) => push("info", title, body),
  warn: (title: string, body?: string) => push("warn", title, body),
};

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const ICON = { success: CircleCheck, error: CircleAlert, info: Info, warn: TriangleAlert } as const;
const TONE = {
  success: "text-keep",
  error: "text-remove",
  info: "text-info",
  warn: "text-warn",
} as const;

export function Toaster() {
  const list = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => toasts,
  );
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-[100] flex w-[360px] flex-col gap-2" aria-live="polite">
      {list.map((t) => {
        const Icon = ICON[t.kind];
        return (
          <div
            key={t.id}
            className="pointer-events-auto flex animate-slide-up items-start gap-3 rounded-lg border border-line-strong bg-elevated/95 px-3.5 py-3 shadow-2xl shadow-black/50 backdrop-blur"
            role={t.kind === "error" ? "alert" : "status"}
          >
            <Icon className={`mt-0.5 size-4 shrink-0 ${TONE[t.kind]}`} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-fg">{t.title}</div>
              {t.body && <div className="mt-0.5 text-xs leading-relaxed break-words text-muted">{t.body}</div>}
            </div>
            <button
              onClick={() => dismiss(t.id)}
              className="-mr-1 rounded p-0.5 text-faint transition hover:bg-hover hover:text-fg"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
