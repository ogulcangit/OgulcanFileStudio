import { TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, cx, TextInput } from "./ui";

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  width = "max-w-lg",
  icon,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  icon?: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    const t = window.setTimeout(() => {
      const el = panel.current?.querySelector<HTMLElement>("[data-autofocus], input, button:not([data-close])");
      el?.focus();
    }, 20);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.clearTimeout(t);
      prev?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex animate-fade-in items-center justify-center bg-black/65 p-6 backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} role="dialog" aria-modal="true" className={cx("flex max-h-[88vh] w-full animate-pop flex-col overflow-hidden rounded-xl border border-line-strong bg-panel shadow-2xl shadow-black/60", width)}>
        <header className="flex items-center gap-2.5 border-b border-line px-5 py-3.5">
          {icon}
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-fg">{title}</h2>
          <button data-close onClick={onClose} className="rounded p-1 text-faint transition hover:bg-hover hover:text-fg" aria-label="Close">
            <X className="size-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 border-t border-line bg-panel-2/60 px-5 py-3">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

export type ConfirmOptions = {
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /** user must type this word to enable the confirm button */
  typeToConfirm?: string;
};

export function ConfirmDialog({
  open,
  options,
  onCancel,
  onConfirm,
  busy,
}: {
  open: boolean;
  options: ConfirmOptions | null;
  onCancel: () => void;
  onConfirm: () => void;
  busy?: boolean;
}) {
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (open) setTyped("");
  }, [open]);
  if (!options) return null;
  const need = options.typeToConfirm;
  const ok = !need || typed.trim().toUpperCase() === need.toUpperCase();
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={options.title}
      icon={options.danger ? <TriangleAlert className="size-4 text-remove" /> : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant={options.danger ? "danger" : "primary"} disabled={!ok} loading={busy} onClick={onConfirm} data-autofocus={!need || undefined}>
            {options.confirmLabel ?? "Confirm"}
          </Button>
        </>
      }
    >
      <div className="text-[13px] leading-relaxed text-fg-2">{options.body}</div>
      {need && (
        <div className="mt-4">
          <div className="mb-1.5 text-xs text-muted">
            Type <span className="font-mono font-semibold text-remove">{need}</span> to confirm
          </div>
          <TextInput
            data-autofocus
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && ok) onConfirm();
            }}
            placeholder={need}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      )}
    </Modal>
  );
}

/** Small helper hook: `const confirm = useConfirm(); confirm.ask({...}, async () => ...)`. */
export function useConfirm() {
  const [state, setState] = useState<{ options: ConfirmOptions; run: () => Promise<unknown> | unknown } | null>(null);
  const [busy, setBusy] = useState(false);
  const element = (
    <ConfirmDialog
      open={!!state}
      options={state?.options ?? null}
      busy={busy}
      onCancel={() => !busy && setState(null)}
      onConfirm={async () => {
        if (!state) return;
        setBusy(true);
        try {
          await state.run();
        } finally {
          setBusy(false);
          setState(null);
        }
      }}
    />
  );
  return {
    ask: (options: ConfirmOptions, run: () => Promise<unknown> | unknown) => setState({ options, run }),
    element,
  };
}
