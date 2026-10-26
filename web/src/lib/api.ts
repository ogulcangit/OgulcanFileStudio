import type {
  CompressOptions,
  CompressPage,
  Decision,
  Doctor,
  FsListing,
  Group,
  GroupPage,
  Health,
  IssuePage,
  IssueType,
  Job,
  JobDetail,
  QuarantineResponse,
  RemoveMode,
  Root,
  Settings,
  Stats,
} from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "Server not reachable — is `bun run start` running?");
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg = (data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : null) ?? `${res.status} ${res.statusText}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export type GroupQuery = {
  kind: string;
  media: string;
  status: string;
  sort: string;
  order?: string;
  page: number;
  pageSize: number;
  q?: string;
};

export const api = {
  health: () => request<Health>("GET", "/api/health"),
  doctor: (refresh = false) => request<Doctor>("GET", `/api/doctor${refresh ? "?refresh=1" : ""}`),
  settings: () => request<Settings>("GET", "/api/settings"),
  saveSettings: (s: Partial<Settings>) => request<Settings>("PUT", "/api/settings", s),
  stats: () => request<Stats>("GET", "/api/stats"),

  roots: () => request<Root[]>("GET", "/api/roots"),
  addRoot: (path: string) => request<Root>("POST", "/api/roots", { path }),
  deleteRoot: (id: number) => request<{ ok: boolean }>("DELETE", `/api/roots/${id}`),
  fsList: (path?: string | null) => request<FsListing>("GET", `/api/fs/list${qs({ path: path ?? undefined })}`),

  scan: (body: { roots?: string[]; only?: string[]; noSimilar?: boolean } = {}) => request<{ jobId: string }>("POST", "/api/scan", body),
  regroup: () => request<{ jobId: string }>("POST", "/api/regroup", {}),

  jobs: () => request<Job[]>("GET", "/api/jobs"),
  job: (id: string) => request<JobDetail>("GET", `/api/jobs/${encodeURIComponent(id)}`),
  cancelJob: (id: string) => request<{ ok: boolean }>("POST", `/api/jobs/${encodeURIComponent(id)}/cancel`),

  groups: (q: GroupQuery) => request<GroupPage>("GET", `/api/groups${qs(q)}`),
  group: (id: number) => request<Group>("GET", `/api/groups/${id}`),
  setGroupStatus: (id: number, status: "pending" | "ignored") => request<Group>("POST", `/api/groups/${id}/status`, { status }),
  keepOnly: (id: number, fileId: number) => request<Group>("POST", `/api/groups/${id}/keep-only`, { fileId }),
  resetGroup: (id: number) => request<Group>("POST", `/api/groups/${id}/reset`),
  setDecision: (fileId: number, decision: Decision | null) => request<Group[]>("POST", `/api/files/${fileId}/decision`, { decision }),
  apply: (body: { mode: RemoveMode; groupIds?: number[]; kind?: string; dryRun?: boolean }) =>
    request<{ jobId: string; warning?: string }>("POST", "/api/apply", body),

  issues: (type: IssueType, page: number, pageSize: number) => request<IssuePage>("GET", `/api/issues${qs({ type, page, pageSize })}`),

  compressEstimate: (o: CompressOptions) => request<{ jobId: string }>("POST", "/api/compress/estimate", o),
  compressRun: (o: CompressOptions) => request<{ jobId: string }>("POST", "/api/compress/run", o),
  compressResults: (p: { status: string; kind: string; page: number; pageSize: number; q?: string }) =>
    request<CompressPage>("GET", `/api/compress/results${qs(p)}`),

  quarantine: (batch?: string) => request<QuarantineResponse>("GET", `/api/quarantine${qs({ batch })}`),
  restore: (body: { batch?: string; actionIds?: number[] }) => request<{ jobId: string }>("POST", "/api/quarantine/restore", body),
  purge: (body: { batch?: string; all?: boolean }) => request<{ jobId: string }>("POST", "/api/quarantine/purge", body),
};

export const thumbUrl = (id: number) => `/api/thumb/${id}`;
export const mediaUrl = (id: number) => `/api/media/${id}`;
