import { isAbsolute, normalize, win32 } from "node:path";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function errorResponse(status: number, message: string): Response {
  return json({ error: message }, status);
}

const MAX_BODY = 2 * 1024 * 1024;

export async function readJson<T = Record<string, unknown>>(req: Request): Promise<T> {
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "request body too large");
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
}

export function parseId(raw: string | undefined, what = "id"): number {
  if (!raw || !/^\d{1,15}$/.test(raw)) throw new HttpError(400, `invalid ${what}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, `invalid ${what}`);
  return n;
}

export function parseIdList(v: unknown, what: string, max = 100_000): number[] {
  if (!Array.isArray(v)) throw new HttpError(400, `${what} must be an array of ids`);
  if (v.length > max) throw new HttpError(400, `${what}: too many ids (max ${max})`);
  const out: number[] = [];
  for (const x of v) {
    if (typeof x !== "number" || !Number.isSafeInteger(x) || x <= 0) {
      throw new HttpError(400, `${what} must contain positive integers`);
    }
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

export function intParam(url: URL, name: string, def: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new HttpError(400, `${name} must be an integer`);
  return Math.min(max, Math.max(min, n));
}

export function enumParam<T extends string>(url: URL, name: string, allowed: readonly T[], def: T): T {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return def;
  if (!allowed.includes(raw as T)) throw new HttpError(400, `${name} must be one of ${allowed.join(", ")}`);
  return raw as T;
}

/**
 * Validate a user-supplied absolute filesystem path and normalize it
 * (no trailing separator except for a drive / filesystem root).
 */
export function cleanPath(raw: unknown, what = "path"): string {
  if (typeof raw !== "string") throw new HttpError(400, `${what} must be a string`);
  let p = raw.trim().replace(/^"(.*)"$/, "$1");
  if (!p || p.length > 4096 || p.includes("\0")) throw new HttpError(400, `invalid ${what}`);
  if (process.platform === "win32") {
    if (/^[a-zA-Z]:$/.test(p)) p += "\\";
    if (!win32.isAbsolute(p) || !(/^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]+\\[^\\]+/.test(p))) {
      throw new HttpError(400, `${what} must be an absolute path (e.g. D:\\Photos)`);
    }
    p = win32.normalize(p);
    p = p[0]!.toUpperCase() + p.slice(1);
    if (p.length > 3 && /[\\]$/.test(p) && !/^\\\\[^\\]+\\[^\\]+\\$/.test(p)) p = p.replace(/\\+$/, "");
    return p;
  }
  if (!isAbsolute(p)) throw new HttpError(400, `${what} must be an absolute path`);
  p = normalize(p);
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}
