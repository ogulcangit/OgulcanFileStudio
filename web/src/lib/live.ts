// Live job state fed by Server-Sent Events (/api/events).
import { useSyncExternalStore } from "react";
import { api } from "./api";
import type { EngineEvent, Job, StageInfo } from "./types";

export type LogLine = { level: string; msg: string; at: number; stream?: string };
export type ItemEvent = EngineEvent & { at: number };

export type LiveJob = {
  job: Job;
  stages: Record<string, StageInfo>;
  stageOrder: string[];
  currentStage: string | null;
  log: LogLine[];
  items: ItemEvent[];
  itemCount: number;
  hydrated: boolean;
  updatedAt: number;
};

export type LiveState = {
  connected: boolean;
  jobs: Record<string, LiveJob>;
  /** most recent job that is running (or just finished) for the top bar */
  focusId: string | null;
};

const MAX_LOG = 500;
const MAX_ITEMS = 500;

let state: LiveState = { connected: false, jobs: {}, focusId: null };
const listeners = new Set<() => void>();
const finishListeners = new Set<(job: Job) => void>();
let scheduled = false;

function notify() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    for (const l of listeners) l();
  });
}

function setState(next: LiveState) {
  state = next;
  notify();
}

function emptyLive(job: Job): LiveJob {
  return { job, stages: {}, stageOrder: [], currentStage: null, log: [], items: [], itemCount: 0, hydrated: false, updatedAt: Date.now() };
}

function placeholderJob(id: string): Job {
  return { id, type: "scan", status: "running", args: null, created_at: Date.now(), started_at: Date.now(), finished_at: null, last_event: null, summary: null, error: null };
}

function applyEvent(lj: LiveJob, ev: EngineEvent): LiveJob {
  const next: LiveJob = { ...lj, updatedAt: Date.now() };
  const stage = typeof ev.stage === "string" ? ev.stage : null;
  switch (ev.type) {
    case "stage": {
      if (!stage) break;
      next.stages = { ...lj.stages };
      next.stages[stage] = {
        stage,
        label: typeof ev.label === "string" ? ev.label : null,
        started_at: Date.now(),
        done: null,
        total: null,
        bytes: null,
        bytes_total: null,
        current: null,
        rate: null,
      };
      if (!lj.stageOrder.includes(stage)) next.stageOrder = [...lj.stageOrder, stage];
      next.currentStage = stage;
      break;
    }
    case "progress": {
      if (!stage) break;
      const prev = lj.stages[stage];
      next.stages = {
        ...lj.stages,
        [stage]: {
          stage,
          label: prev?.label ?? null,
          started_at: prev?.started_at ?? Date.now(),
          done: (ev.done as number) ?? prev?.done ?? null,
          total: (ev.total as number | null) ?? null,
          bytes: (ev.bytes as number | null) ?? prev?.bytes ?? null,
          bytes_total: (ev.bytes_total as number | null) ?? null,
          current: (ev.current as string | null) ?? prev?.current ?? null,
          rate: (ev.rate as number | null) ?? prev?.rate ?? null,
        },
      };
      if (!lj.stageOrder.includes(stage)) next.stageOrder = [...lj.stageOrder, stage];
      next.currentStage = stage;
      break;
    }
    case "log":
    case "error": {
      const line: LogLine = {
        level: ev.type === "error" ? "error" : String(ev.level ?? "info"),
        msg: String(ev.msg ?? ""),
        at: Date.now(),
        stream: typeof ev.stream === "string" ? ev.stream : undefined,
      };
      next.log = [...lj.log, line].slice(-MAX_LOG);
      break;
    }
    case "item": {
      next.items = [...lj.items, { ...ev, at: Date.now() }].slice(-MAX_ITEMS);
      next.itemCount = lj.itemCount + 1;
      break;
    }
    case "result":
      next.job = { ...lj.job, summary: ev };
      break;
  }
  if (ev.type !== "item") next.job = { ...next.job, last_event: ev };
  return next;
}

function upsertJob(job: Job) {
  const prev = state.jobs[job.id];
  const wasActive = prev && (prev.job.status === "running" || prev.job.status === "queued");
  const lj: LiveJob = prev ? { ...prev, job: { ...prev.job, ...job, summary: job.summary ?? prev.job.summary } } : emptyLive(job);
  const jobs = { ...state.jobs, [job.id]: lj };
  let focusId = state.focusId;
  if (job.status === "running") focusId = job.id;
  else if (!focusId && job.status === "queued") focusId = job.id;
  setState({ ...state, jobs, focusId });
  const finished = job.status === "done" || job.status === "failed" || job.status === "cancelled";
  if (finished && (wasActive || !prev)) {
    if (prev || job.started_at) for (const fn of finishListeners) fn(lj.job);
  }
  if (job.status === "running" && (!prev || !prev.hydrated)) void hydrate(job.id);
}

async function hydrate(id: string) {
  try {
    const d = await api.job(id);
    const { events: _e, log: _l, stages: _s, queue_position: _q, ...job } = d;
    const cur = state.jobs[id] ?? emptyLive(job);
    let lj: LiveJob = { ...emptyLive(job), hydrated: true };
    for (const s of d.stages ?? []) {
      lj.stages[s.stage] = s;
      lj.stageOrder.push(s.stage);
      lj.currentStage = s.stage;
    }
    for (const ev of d.events ?? []) lj = applyEvent(lj, ev);
    // keep anything that arrived over SSE while we were fetching
    lj = { ...lj, job: { ...lj.job, ...cur.job, summary: cur.job.summary ?? lj.job.summary } };
    if (cur.items.length > lj.items.length) lj.items = cur.items;
    lj.hydrated = true;
    setState({ ...state, jobs: { ...state.jobs, [id]: lj } });
  } catch {
    /* job vanished */
  }
}

function onEngine(data: EngineEvent & { jobId?: string }) {
  const id = data.jobId;
  if (!id) return;
  const { jobId: _ignored, ...ev } = data;
  const prev = state.jobs[id] ?? emptyLive(placeholderJob(id));
  const lj = applyEvent(prev, ev as EngineEvent);
  const jobs = { ...state.jobs, [id]: lj };
  setState({ ...state, jobs, focusId: state.focusId ?? id });
  if (!state.jobs[id] || !prev.hydrated) {
    if (!state.jobs[id]) void hydrate(id);
  }
}

let es: EventSource | null = null;
let retryTimer: number | null = null;

export function connectLive() {
  if (es) return;
  es = new EventSource("/api/events");
  es.onopen = () => setState({ ...state, connected: true });
  es.onerror = () => {
    setState({ ...state, connected: false });
    if (es && es.readyState === EventSource.CLOSED) {
      es = null;
      if (retryTimer === null) {
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          connectLive();
        }, 3000);
      }
    }
  };
  es.addEventListener("job", (e) => {
    try {
      upsertJob(JSON.parse((e as MessageEvent).data) as Job);
    } catch {
      /* ignore malformed */
    }
  });
  es.addEventListener("engine", (e) => {
    try {
      onEngine(JSON.parse((e as MessageEvent).data));
    } catch {
      /* ignore malformed */
    }
  });
}

/** Register a job created by this client so the UI reacts before the first SSE frame. */
export function trackJob(jobId: string, type: Job["type"]) {
  if (state.jobs[jobId]) return;
  const job: Job = { ...placeholderJob(jobId), type, status: "queued", started_at: null };
  setState({ ...state, jobs: { ...state.jobs, [jobId]: { ...emptyLive(job), hydrated: true } }, focusId: state.focusId && isActive(state.jobs[state.focusId]?.job) ? state.focusId : jobId });
}

export function isActive(j: Job | undefined | null) {
  return !!j && (j.status === "running" || j.status === "queued");
}

export function onJobFinished(fn: (job: Job) => void): () => void {
  finishListeners.add(fn);
  return () => {
    finishListeners.delete(fn);
  };
}

export function useLive(): LiveState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

export function getLive(): LiveState {
  return state;
}

/** Latest live job of the given types (running first, else most recently created). */
export function latestLive(s: LiveState, types: Job["type"][]): LiveJob | null {
  let best: LiveJob | null = null;
  for (const lj of Object.values(s.jobs)) {
    if (!types.includes(lj.job.type)) continue;
    if (!best) best = lj;
    else if (isActive(lj.job) && !isActive(best.job)) best = lj;
    else if (isActive(lj.job) === isActive(best.job) && lj.job.created_at > best.job.created_at) best = lj;
  }
  return best;
}
