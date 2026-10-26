import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { errorMessage, toast } from "../lib/toast";
import type { Settings } from "../lib/types";
import { cx } from "./ui";

/** Local editable copy of the server settings with dirty tracking + save. */
export function useSettingsDraft() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: api.settings, staleTime: 60_000 });
  const [draft, setDraft] = useState<Settings | null>(null);
  useEffect(() => {
    if (q.data && !draft) setDraft(q.data);
  }, [q.data, draft]);
  const dirty = useMemo(() => !!draft && !!q.data && JSON.stringify(draft) !== JSON.stringify(q.data), [draft, q.data]);
  const save = useMutation({
    mutationFn: (s: Settings) => api.saveSettings(s),
    onSuccess: (s) => {
      qc.setQueryData(["settings"], s);
      setDraft(s);
    },
    onError: (e) => toast.error("Settings not saved", errorMessage(e)),
  });
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));
  return {
    loading: q.isLoading,
    error: q.error,
    draft,
    saved: q.data ?? null,
    dirty,
    set,
    revert: () => q.data && setDraft(q.data),
    save: async () => {
      if (!draft) return null;
      return save.mutateAsync(draft);
    },
    saving: save.isPending,
  };
}

export function Slider({
  value,
  onChange,
  min,
  max,
  step = 1,
  left,
  right,
  format,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  left?: string;
  right?: string;
  format?: (v: number) => string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className={cx("h-1.5 flex-1 cursor-pointer appearance-none rounded-full accent-[#5b8cff]")}
          style={{ background: `linear-gradient(to right, #5b8cff ${pct}%, #2d323d ${pct}%)` }}
        />
        <span className="w-10 shrink-0 rounded border border-line-strong bg-panel-2 py-0.5 text-center font-mono text-xs text-fg tabular">{format ? format(value) : value}</span>
      </div>
      {(left || right) && (
        <div className="mt-1 flex justify-between pr-13 text-[10px] text-faint">
          <span>{left}</span>
          <span>{right}</span>
        </div>
      )}
    </div>
  );
}
