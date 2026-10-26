import { LoaderCircle, type LucideIcon } from "lucide-react";
import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------- buttons

type Variant = "primary" | "secondary" | "ghost" | "danger" | "subtle" | "keep";
type Size = "xs" | "sm" | "md";

const VARIANT: Record<Variant, string> = {
  primary: "bg-accent text-white hover:bg-accent-2 active:bg-accent-strong border border-accent/60 shadow-sm shadow-accent/20",
  secondary: "bg-elevated text-fg border border-line-strong hover:bg-hover hover:border-[#3a404c]",
  ghost: "text-fg-2 hover:text-fg hover:bg-hover border border-transparent",
  subtle: "bg-panel-2 text-fg-2 border border-line hover:text-fg hover:bg-hover",
  danger: "bg-remove/12 text-remove border border-remove/35 hover:bg-remove/20 hover:border-remove/60",
  keep: "bg-keep/12 text-keep border border-keep/35 hover:bg-keep/20",
};
const SIZE: Record<Size, string> = {
  xs: "h-6 px-2 text-[11px] gap-1 rounded",
  sm: "h-7 px-2.5 text-xs gap-1.5 rounded-md",
  md: "h-8.5 px-3.5 text-[13px] gap-2 rounded-md",
};
const ICON_SIZE: Record<Size, string> = { xs: "size-3", sm: "size-3.5", md: "size-4" };

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: Size;
  icon?: LucideIcon;
  iconRight?: LucideIcon;
  loading?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", icon: Icon, iconRight: IconRight, loading, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        "inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-colors duration-100 select-none disabled:opacity-45 disabled:saturate-50",
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      {...rest}
    >
      {loading ? <LoaderCircle className={cx(ICON_SIZE[size], "animate-spin")} /> : Icon ? <Icon className={ICON_SIZE[size]} /> : null}
      {children}
      {IconRight && <IconRight className={ICON_SIZE[size]} />}
    </button>
  );
});

export function IconButton({
  icon: Icon,
  label,
  size = "sm",
  active,
  className,
  tone,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: LucideIcon; label: string; size?: Size; active?: boolean; tone?: "danger" }) {
  const dim = size === "xs" ? "size-6" : size === "sm" ? "size-7" : "size-8.5";
  return (
    <button
      title={label}
      aria-label={label}
      className={cx(
        "inline-flex shrink-0 items-center justify-center rounded-md border transition-colors disabled:opacity-40",
        dim,
        active ? "border-accent/50 bg-accent/15 text-accent-2" : "border-transparent text-muted hover:bg-hover hover:text-fg",
        tone === "danger" && "hover:text-remove",
        className,
      )}
      {...rest}
    >
      <Icon className={ICON_SIZE[size]} />
    </button>
  );
}

// ---------------------------------------------------------------- badges & chips

export type Tone = "neutral" | "accent" | "keep" | "remove" | "warn" | "info" | "exact" | "similar" | "burst" | "faint";
const TONE: Record<Tone, string> = {
  neutral: "bg-elevated text-fg-2 border-line-strong",
  faint: "bg-panel-2 text-muted border-line",
  accent: "bg-accent/12 text-accent-2 border-accent/30",
  keep: "bg-keep/10 text-keep border-keep/30",
  remove: "bg-remove/10 text-remove border-remove/30",
  warn: "bg-warn/10 text-warn border-warn/30",
  info: "bg-info/10 text-info border-info/30",
  exact: "bg-exact/12 text-[#8fb0ff] border-exact/30",
  similar: "bg-similar/12 text-[#d6b0ff] border-similar/30",
  burst: "bg-burst/12 text-[#fcc56a] border-burst/30",
};

export function Badge({ tone = "neutral", children, className, icon: Icon, title }: { tone?: Tone; children: ReactNode; className?: string; icon?: LucideIcon; title?: string }) {
  return (
    <span
      title={title}
      className={cx("inline-flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 text-[11px] leading-none font-medium whitespace-nowrap", TONE[tone], className)}
    >
      {Icon && <Icon className="size-3" />}
      {children}
    </span>
  );
}

export function Dot({ tone }: { tone: "keep" | "remove" | "warn" | "faint" | "accent" | "info" }) {
  const c = { keep: "bg-keep", remove: "bg-remove", warn: "bg-warn", faint: "bg-faint", accent: "bg-accent", info: "bg-info" }[tone];
  return <span className={cx("inline-block size-1.5 shrink-0 rounded-full", c)} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded border border-line-strong bg-elevated px-1 font-mono text-[10px] leading-none text-fg-2">
      {children}
    </kbd>
  );
}

// ---------------------------------------------------------------- layout

export function Card({
  title,
  icon: Icon,
  actions,
  children,
  className,
  bodyClassName,
  subtitle,
}: {
  title?: ReactNode;
  icon?: LucideIcon;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  subtitle?: ReactNode;
}) {
  return (
    <section className={cx("flex min-w-0 flex-col rounded-lg border border-line bg-panel", className)}>
      {(title || actions) && (
        <header className="flex min-h-11 items-center gap-2.5 border-b border-line px-4 py-2">
          {Icon && <Icon className="size-4 shrink-0 text-muted" />}
          <div className="min-w-0 flex-1">
            {title && <h2 className="truncate text-[13px] font-semibold tracking-tight text-fg">{title}</h2>}
            {subtitle && <div className="truncate text-[11px] text-muted">{subtitle}</div>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={cx("min-w-0 flex-1", bodyClassName ?? "p-4")}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, description, actions }: { title?: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        {title && <h1 className="text-lg font-semibold tracking-tight text-fg">{title}</h1>}
        {description && <p className={cx("max-w-3xl text-[13px] leading-relaxed text-muted", title && "mt-0.5")}>{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cx("animate-spin text-muted", className ?? "size-4")} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded bg-elevated/70", className)} />;
}

export function EmptyState({ icon: Icon, title, body, action, className }: { icon: LucideIcon; title: string; body?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cx("flex flex-col items-center justify-center px-6 py-14 text-center", className)}>
      <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-line bg-panel-2">
        <Icon className="size-5 text-faint" />
      </div>
      <div className="text-[13px] font-medium text-fg-2">{title}</div>
      {body && <div className="mt-1 max-w-md text-xs leading-relaxed text-muted">{body}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorNote({ error, className }: { error: unknown; className?: string }) {
  if (!error) return null;
  return (
    <div className={cx("rounded-md border border-remove/30 bg-remove/8 px-3 py-2 text-xs text-remove", className)}>
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

// ---------------------------------------------------------------- progress

export function Progress({ value, tone = "accent", className, height = "h-1.5" }: { value: number | null; tone?: "accent" | "keep" | "remove" | "warn"; className?: string; height?: string }) {
  const bar = { accent: "bg-accent", keep: "bg-keep", remove: "bg-remove", warn: "bg-warn" }[tone];
  return (
    <div className={cx("relative w-full overflow-hidden rounded-full bg-elevated", height, className)}>
      {value === null ? (
        <div className={cx("absolute inset-y-0 w-2/5 animate-indeterminate rounded-full opacity-80", bar)} />
      ) : (
        <div className={cx("h-full rounded-full transition-[width] duration-300 ease-out", bar)} style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- form controls

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  size = "sm",
  className,
  disabled,
}: {
  options: { value: T; label: ReactNode; icon?: LucideIcon; title?: string; tone?: "danger" }[];
  value: T;
  onChange: (v: T) => void;
  size?: "xs" | "sm";
  className?: string;
  disabled?: boolean;
}) {
  return (
    <div role="radiogroup" className={cx("inline-flex rounded-md border border-line bg-panel-2 p-0.5", disabled && "opacity-50", className)}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            role="radio"
            aria-checked={active}
            title={o.title}
            disabled={disabled}
            onClick={() => onChange(o.value)}
            className={cx(
              "inline-flex items-center gap-1.5 rounded font-medium whitespace-nowrap transition-colors",
              size === "xs" ? "h-5.5 px-2 text-[11px]" : "h-6.5 px-2.5 text-xs",
              active
                ? o.tone === "danger"
                  ? "bg-remove/18 text-remove shadow-sm"
                  : "bg-[#262c38] text-fg shadow-sm ring-1 ring-[#3b4252]"
                : "text-muted hover:text-fg",
            )}
          >
            {o.icon && <o.icon className="size-3.5" />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Switch({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; description?: ReactNode; disabled?: boolean }) {
  return (
    <label className={cx("flex items-start gap-3 select-none", disabled ? "opacity-50" : "cursor-pointer")}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx(
          "relative mt-0.5 inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors",
          checked ? "border-accent bg-accent" : "border-line-strong bg-elevated",
        )}
      >
        <span className={cx("inline-block size-3.5 rounded-full bg-white shadow transition-transform", checked ? "translate-x-[15px]" : "translate-x-[1px]")} />
      </button>
      {(label || description) && (
        <span className="min-w-0">
          {label && <span className="block text-[13px] text-fg">{label}</span>}
          {description && <span className="mt-0.5 block text-xs leading-relaxed text-muted">{description}</span>}
        </span>
      )}
    </label>
  );
}

export function Checkbox({ checked, onChange, label, className, indeterminate }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; className?: string; indeterminate?: boolean }) {
  return (
    <label className={cx("inline-flex cursor-pointer items-center gap-2 text-[13px] text-fg-2 select-none", className)}>
      <input
        type="checkbox"
        checked={checked}
        ref={(el) => {
          if (el) el.indeterminate = !!indeterminate;
        }}
        onChange={(e) => onChange(e.target.checked)}
        className="size-3.5 cursor-pointer rounded accent-[#5b8cff]"
      />
      {label}
    </label>
  );
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { icon?: LucideIcon }>(function TextInput(
  { className, icon: Icon, ...rest },
  ref,
) {
  return (
    <div className={cx("relative", className)}>
      {Icon && <Icon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />}
      <input
        ref={ref}
        className={cx(
          "h-8 w-full rounded-md border border-line-strong bg-panel-2 px-2.5 text-[13px] text-fg placeholder:text-faint transition-colors outline-none hover:border-[#3a404c] focus:border-accent/70 focus:bg-panel disabled:opacity-50",
          Icon && "pl-8",
        )}
        {...rest}
      />
    </div>
  );
});

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cx(
        "h-8 rounded-md border border-line-strong bg-panel-2 px-2 pr-7 text-[13px] text-fg transition-colors outline-none hover:border-[#3a404c] focus:border-accent/70",
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

export function Field({ label, hint, children, className }: { label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cx("min-w-0", className)}>
      <div className="mb-1.5 text-xs font-medium text-fg-2">{label}</div>
      {children}
      {hint && <div className="mt-1.5 text-[11px] leading-relaxed text-muted">{hint}</div>}
    </div>
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  className,
}: {
  tabs: { value: T; label: ReactNode; icon?: LucideIcon; count?: ReactNode; sub?: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div role="tablist" className={cx("flex items-end gap-1 border-b border-line", className)}>
      {tabs.map((t) => {
        const active = t.value === value;
        return (
          <button
            key={t.value}
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.value)}
            className={cx(
              "group relative -mb-px flex items-center gap-2 rounded-t-md border-b-2 px-3 pt-2 pb-2 text-[13px] font-medium transition-colors",
              active ? "border-accent text-fg" : "border-transparent text-muted hover:bg-panel-2 hover:text-fg-2",
            )}
          >
            {t.icon && <t.icon className={cx("size-4", active ? "text-accent-2" : "text-faint group-hover:text-muted")} />}
            <span>{t.label}</span>
            {t.count !== undefined && (
              <span className={cx("rounded px-1.5 py-px text-[11px] tabular", active ? "bg-accent/15 text-accent-2" : "bg-elevated text-muted")}>{t.count}</span>
            )}
            {t.sub && <span className="text-[11px] font-normal text-faint tabular">{t.sub}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function Pagination({ page, pageSize, total, onPage, className }: { page: number; pageSize: number; total: number; onPage: (p: number) => void; className?: string }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize && page === 1) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  const nums: (number | "…")[] = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - page) <= 1) nums.push(i);
    else if (nums[nums.length - 1] !== "…") nums.push("…");
  }
  return (
    <div className={cx("flex flex-wrap items-center justify-between gap-3 text-xs text-muted", className)}>
      <span className="tabular">
        {from.toLocaleString()}–{to.toLocaleString()} of {total.toLocaleString()}
      </span>
      <div className="flex items-center gap-1">
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        {nums.map((n, i) =>
          n === "…" ? (
            <span key={`e${i}`} className="px-1 text-faint">
              …
            </span>
          ) : (
            <button
              key={n}
              onClick={() => onPage(n)}
              className={cx(
                "h-7 min-w-7 rounded-md px-1.5 text-xs tabular transition-colors",
                n === page ? "bg-accent/15 font-semibold text-accent-2 ring-1 ring-accent/40" : "text-muted hover:bg-hover hover:text-fg",
              )}
            >
              {n}
            </button>
          ),
        )}
        <Button size="sm" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}
