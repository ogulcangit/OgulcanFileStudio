import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { IS_WINDOWS } from "./config.ts";
import { cleanPath, HttpError } from "./http.ts";

export type FsEntry = { name: string; path: string; isDir: true };
export type FsListing = { path: string; parent: string | null; entries: FsEntry[] };

const SKIP_NAMES = new Set(
  [
    "system volume information",
    "$recycle.bin",
    "$windows.~bt",
    "$windows.~ws",
    "$winreagent",
    "$sysreset",
    "config.msi",
    "recovery",
    "msocache",
    "found.000",
    ".ofs-quarantine",
    "windowsapps",
  ].map((s) => s.toLowerCase()),
);

function skip(name: string) {
  const n = name.toLowerCase();
  return SKIP_NAMES.has(n) || n.startsWith("$") || n.startsWith(".");
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export async function listDrives(): Promise<FsListing> {
  if (!IS_WINDOWS) return listDir("/");
  const entries: FsEntry[] = [];
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c);
    const root = `${letter}:\\`;
    try {
      if (existsSync(root)) entries.push({ name: `${letter}:`, path: root, isDir: true });
    } catch {
      /* not ready (e.g. empty card reader) */
    }
  }
  return { path: "", parent: null, entries };
}

export async function listDir(raw: string): Promise<FsListing> {
  const path = cleanPath(raw);
  let st;
  try {
    st = await stat(path);
  } catch {
    throw new HttpError(404, `folder not found: ${path}`);
  }
  if (!st.isDirectory()) throw new HttpError(400, `not a folder: ${path}`);
  let dirents;
  try {
    dirents = await readdir(path, { withFileTypes: true });
  } catch (err) {
    throw new HttpError(403, `cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
  const entries: FsEntry[] = dirents
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !skip(d.name))
    .map((d) => ({ name: d.name, path: join(path, d.name), isDir: true as const }))
    .sort((a, b) => collator.compare(a.name, b.name));
  const up = dirname(path);
  return { path, parent: up === path ? null : up, entries };
}
