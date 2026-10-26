import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { config, ensureDataDirs } from "./config.ts";
import { getDb } from "./db.ts";
import { engineFound, ENGINE_MISSING_MSG, globalArgs, killTree, parseEventLine, readLines, spawnEngine } from "./engine.ts";
import { broadcast } from "./events.ts";
import { HttpError } from "./http.ts";
import type { EngineEvent, Job, JobStatus, JobType } from "./types.ts";

const MAX_EVENTS = 300;
const MAX_LOG = 400;
const MAX_MEMORY_JOBS = 100;

type StageInfo = {
  stage: string;
  label: string | null;
  started_at: number;
  done: number | null;
  total: number | null;
  bytes: number | null;
  bytes_total: number | null;
  current: string | null;
  rate: number | null;
};

type Runtime = {
  job: Job;
  argv: string[];
  events: EngineEvent[];
  log: string[];
  stages: Record<string, StageInfo>;
  stageOrder: string[];
  proc: Subprocess | null;
  cancelRequested: boolean;
  fatal: string | null;
  lastPersist: number;
  persistTimer: Timer | null;
};

const runtimes = new Map<string, Runtime>();
const queue: string[] = [];
let runningId: string | null = null;
const finishListeners: Array<(job: Job) => void> = [];

export function onJobFinished(fn: (job: Job) => void) {
  finishListeners.push(fn);
}

function newJobId(): string {
  const rnd = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  return `${Date.now().toString(36)}-${rnd}`;
}

export function isValidJobId(id: string) {
  return /^[a-z0-9-]{4,64}$/i.test(id);
}

// ---------------------------------------------------------------- persistence

function persist(rt: Runtime) {
  rt.lastPersist = Date.now();
  const db = getDb();
  if (!db) return;
  const j = rt.job;
  try {
    db.query(
      `INSERT INTO jobs (id, type, status, args, created_at, started_at, finished_at, last_event, summary, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, started_at=excluded.started_at,
         finished_at=excluded.finished_at, last_event=excluded.last_event, summary=excluded.summary, error=excluded.error`,
    ).run(
      j.id,
      j.type,
      j.status,
      JSON.stringify(j.args ?? null),
      j.created_at,
      j.started_at,
      j.finished_at,
      j.last_event ? JSON.stringify(j.last_event) : null,
      j.summary ? JSON.stringify(j.summary) : null,
      j.error,
    );
  } catch (err) {
    console.warn(`[jobs] could not persist ${j.id}: ${(err as Error).message}`);
  }
}

function schedulePersist(rt: Runtime) {
  if (rt.persistTimer) return;
  const wait = Math.max(0, 1000 - (Date.now() - rt.lastPersist));
  rt.persistTimer = setTimeout(() => {
    rt.persistTimer = null;
    persist(rt);
  }, wait);
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function rowToJob(r: Record<string, unknown>): Job {
  return {
    id: String(r.id),
    type: r.type as JobType,
    status: r.status as JobStatus,
    args: parseJson(r.args),
    created_at: Number(r.created_at),
    started_at: r.started_at == null ? null : Number(r.started_at),
    finished_at: r.finished_at == null ? null : Number(r.finished_at),
    last_event: parseJson(r.last_event) as EngineEvent | null,
    summary: parseJson(r.summary) as EngineEvent | null,
    error: (r.error as string | null) ?? null,
  };
}

/** On startup: jobs left `running`/`queued` by a previous server process can never finish. */
export function markStaleJobs() {
  const db = getDb();
  if (!db) return;
  try {
    const now = Date.now();
    const a = db
      .query(`UPDATE jobs SET status='failed', finished_at=?, error=COALESCE(error, 'Server restarted while the job was running') WHERE status='running'`)
      .run(now);
    const b = db
      .query(`UPDATE jobs SET status='cancelled', finished_at=?, error=COALESCE(error, 'Server restarted before the job started') WHERE status='queued'`)
      .run(now);
    if (a.changes || b.changes) console.log(`[jobs] marked ${a.changes} stale running job(s) failed, ${b.changes} queued job(s) cancelled`);
  } catch (err) {
    console.warn(`[jobs] could not mark stale jobs: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------- public API

export function createJob(type: JobType, argv: string[], body: unknown): Job {
  const job: Job = {
    id: newJobId(),
    type,
    status: "queued",
    args: { argv, body },
    created_at: Date.now(),
    started_at: null,
    finished_at: null,
    last_event: null,
    summary: null,
    error: null,
  };
  const rt: Runtime = {
    job,
    argv,
    events: [],
    log: [],
    stages: {},
    stageOrder: [],
    proc: null,
    cancelRequested: false,
    fatal: null,
    lastPersist: 0,
    persistTimer: null,
  };
  runtimes.set(job.id, rt);
  trimRuntimes();
  queue.push(job.id);
  persist(rt);
  broadcast("job", job);
  queueMicrotask(pump);
  return job;
}

export function runningJob(): Job | null {
  return runningId ? (runtimes.get(runningId)?.job ?? null) : null;
}

export function activeJobs(): Job[] {
  const out: Job[] = [];
  if (runningId) {
    const j = runtimes.get(runningId)?.job;
    if (j) out.push(j);
  }
  for (const id of queue) {
    const j = runtimes.get(id)?.job;
    if (j) out.push(j);
  }
  return out;
}

export function listJobs(limit = 50): Job[] {
  const byId = new Map<string, Job>();
  const db = getDb();
  if (db) {
    try {
      const rows = db.query(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`).all(limit) as Record<string, unknown>[];
      for (const r of rows) byId.set(String(r.id), rowToJob(r));
    } catch (err) {
      console.warn(`[jobs] list failed: ${(err as Error).message}`);
    }
  }
  for (const rt of runtimes.values()) byId.set(rt.job.id, rt.job);
  return [...byId.values()].sort((a, b) => b.created_at - a.created_at).slice(0, limit);
}

export function getJob(id: string) {
  const rt = runtimes.get(id);
  if (rt) {
    return {
      ...rt.job,
      events: rt.events,
      log: rt.log,
      stages: rt.stageOrder.map((s) => rt.stages[s]),
      queue_position: rt.job.status === "queued" ? queue.indexOf(id) + 1 : null,
    };
  }
  const db = getDb();
  if (db) {
    const row = db.query(`SELECT * FROM jobs WHERE id=?`).get(id) as Record<string, unknown> | null;
    if (row) return { ...rowToJob(row), events: [], log: [], stages: [], queue_position: null };
  }
  return null;
}

export function cancelJob(id: string): { ok: boolean; status: JobStatus } {
  const rt = runtimes.get(id);
  if (!rt) {
    const j = getJob(id);
    if (!j) throw new HttpError(404, "job not found");
    throw new HttpError(409, `job is ${j.status}`);
  }
  const st = rt.job.status;
  if (st === "queued") {
    const idx = queue.indexOf(id);
    if (idx >= 0) queue.splice(idx, 1);
    finish(rt, "cancelled", "Cancelled before start");
    return { ok: true, status: "cancelled" };
  }
  if (st === "running") {
    rt.cancelRequested = true;
    if (rt.proc) killTree(rt.proc);
    return { ok: true, status: "running" };
  }
  throw new HttpError(409, `job is ${st}`);
}

// ---------------------------------------------------------------- runner

function trimRuntimes() {
  if (runtimes.size <= MAX_MEMORY_JOBS) return;
  for (const [id, rt] of runtimes) {
    if (runtimes.size <= MAX_MEMORY_JOBS) break;
    if (rt.job.status !== "running" && rt.job.status !== "queued") runtimes.delete(id);
  }
}

function pump() {
  if (runningId || queue.length === 0) return;
  const id = queue.shift()!;
  const rt = runtimes.get(id);
  if (!rt) return pump();
  runningId = id;
  void run(rt).catch((err) => {
    console.error(`[jobs] ${id} crashed:`, err);
    finish(rt, "failed", `Internal error: ${(err as Error).message}`);
  });
}

function logLine(rt: Runtime, line: string) {
  rt.log.push(line);
  if (rt.log.length > MAX_LOG) rt.log.splice(0, rt.log.length - MAX_LOG);
  try {
    appendFileSync(join(config.logsDir, `${rt.job.id}.log`), line + "\n");
  } catch {
    /* logging is best effort */
  }
}

function pushEvent(rt: Runtime, ev: EngineEvent) {
  rt.events.push(ev);
  if (rt.events.length > MAX_EVENTS) rt.events.splice(0, rt.events.length - MAX_EVENTS);
}

function handleEvent(rt: Runtime, ev: EngineEvent) {
  pushEvent(rt, ev);
  const stage = typeof ev.stage === "string" ? ev.stage : null;
  switch (ev.type) {
    case "stage":
      if (stage) {
        if (!rt.stages[stage]) rt.stageOrder.push(stage);
        rt.stages[stage] = {
          ...(rt.stages[stage] ?? { done: null, total: null, bytes: null, bytes_total: null, current: null, rate: null }),
          stage,
          label: typeof ev.label === "string" ? ev.label : null,
          started_at: Date.now(),
        };
      }
      break;
    case "progress":
      if (stage) {
        if (!rt.stages[stage]) {
          rt.stageOrder.push(stage);
          rt.stages[stage] = { stage, label: null, started_at: Date.now(), done: null, total: null, bytes: null, bytes_total: null, current: null, rate: null };
        }
        const s = rt.stages[stage]!;
        s.done = (ev.done as number) ?? s.done;
        s.total = (ev.total as number | null) ?? null;
        s.bytes = (ev.bytes as number) ?? s.bytes;
        s.bytes_total = (ev.bytes_total as number | null) ?? null;
        s.current = (ev.current as string) ?? s.current;
        s.rate = (ev.rate as number) ?? s.rate;
      }
      break;
    case "result":
      rt.job.summary = ev;
      break;
    case "error":
      rt.fatal = String(ev.msg ?? "engine error");
      logLine(rt, `[error] ${rt.fatal}`);
      break;
    case "log":
      logLine(rt, `[${ev.level ?? "info"}] ${ev.msg ?? ""}`);
      break;
  }
  if (ev.type !== "item" || !rt.job.last_event || rt.job.last_event.type === "item") rt.job.last_event = ev;
  schedulePersist(rt);
  broadcast("engine", { jobId: rt.job.id, ...ev });
}

async function run(rt: Runtime) {
  const job = rt.job;
  job.status = "running";
  job.started_at = Date.now();
  persist(rt);
  broadcast("job", job);

  if (!engineFound()) {
    finish(rt, "failed", ENGINE_MISSING_MSG());
    return;
  }
  ensureDataDirs();
  const argv = [...globalArgs(), ...rt.argv];
  logLine(rt, `$ ofs ${argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`);

  let proc: Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = spawnEngine(argv);
  } catch (err) {
    finish(rt, "failed", `Could not start engine: ${(err as Error).message}`);
    return;
  }
  rt.proc = proc;
  const stderrTail: string[] = [];

  await Promise.all([
    readLines(proc.stdout, (line) => {
      const ev = parseEventLine(line);
      if (ev) handleEvent(rt, ev);
      else logLine(rt, line);
    }),
    readLines(proc.stderr, (line) => {
      logLine(rt, `[stderr] ${line}`);
      stderrTail.push(line);
      if (stderrTail.length > 8) stderrTail.shift();
      const ev: EngineEvent = { type: "log", level: "warn", msg: line, stream: "stderr" };
      pushEvent(rt, ev);
      broadcast("engine", { jobId: rt.job.id, ...ev });
    }),
  ]);
  const code = await proc.exited;
  rt.proc = null;

  if (rt.cancelRequested) return finish(rt, "cancelled", "Cancelled by user");
  if (code === 0 && !rt.fatal) return finish(rt, "done", null);
  if (code === 130) return finish(rt, "cancelled", rt.fatal ?? "Interrupted");
  const tail = stderrTail.slice(-3).join(" | ");
  finish(rt, "failed", rt.fatal ?? `Engine exited with code ${code}${tail ? `: ${tail}` : ""}`);
}

function finish(rt: Runtime, status: JobStatus, error: string | null) {
  if (rt.persistTimer) {
    clearTimeout(rt.persistTimer);
    rt.persistTimer = null;
  }
  rt.job.status = status;
  rt.job.finished_at = Date.now();
  rt.job.error = error;
  if (error) logLine(rt, `[${status}] ${error}`);
  persist(rt);
  broadcast("job", rt.job);
  if (runningId === rt.job.id) runningId = null;
  for (const fn of finishListeners) {
    try {
      fn(rt.job);
    } catch {
      /* listeners must not break the queue */
    }
  }
  queueMicrotask(pump);
}
