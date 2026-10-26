#!/usr/bin/env bun
/**
 * Checks an engine database produced by scanning the generated test library.
 *
 *   bun scripts/verify-testdata.ts <db> [testdataDir=testdata]
 *
 * Exit code 0 when every expectation in expected.json holds.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const [dbPath, dir = "testdata"] = process.argv.slice(2);
if (!dbPath) {
  console.error("usage: bun scripts/verify-testdata.ts <db> [testdataDir]");
  process.exit(2);
}
const LIB = resolve(dir, "library");
const exp = JSON.parse(readFileSync(join(resolve(dir), "expected.json"), "utf8"));
const db = new Database(dbPath, { readonly: true });

const rel = (p: string) => p.slice(LIB.length + 1).split(sep).join("/");
type Row = { gid: number; kind: string; media: string; keeper_id: number; file_id: number; path: string; eff: string };
const rows = db
  .query(
    `SELECT g.id gid, g.kind, g.media, g.keeper_id, gm.file_id, f.path, COALESCE(f.decision, gm.auto_action) eff
     FROM groups g JOIN group_members gm ON gm.group_id = g.id JOIN files f ON f.id = gm.file_id`,
  )
  .all() as Row[];
const groups = new Map<number, { kind: string; media: string; keeper: string; members: Set<string>; actions: Map<string, string> }>();
for (const r of rows) {
  if (!groups.has(r.gid)) groups.set(r.gid, { kind: r.kind, media: r.media, keeper: "", members: new Set(), actions: new Map() });
  const g = groups.get(r.gid)!;
  g.members.add(rel(r.path));
  g.actions.set(rel(r.path), r.eff);
  if (r.file_id === r.keeper_id) g.keeper = rel(r.path);
}
const groupOf = new Map<string, number>();
for (const [id, g] of groups) for (const m of g.members) groupOf.set(m, id);

let failures = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? "  ok " : " FAIL"}  ${msg}`);
  if (!cond) failures++;
};

console.log(`groups in db: ${groups.size}`);
const sniffed = (db.query(`SELECT COUNT(*) n FROM files WHERE path = ?`).get(join(LIB, ...exp.sniff.file.split("/"))) as { n: number }).n > 0;
console.log(`  info  extension-less file indexed: ${sniffed ? "yes (scanned with --sniff)" : "no (scanned without --sniff)"}`);
const expectedGroups = sniffed ? [...exp.groups, exp.sniff.withSniff] : exp.groups;
const ungrouped = sniffed ? exp.ungrouped : [...exp.ungrouped, exp.sniff.withoutSniff];
for (const e of expectedGroups) {
  const ids = new Set(e.members.map((m: string) => groupOf.get(m)));
  const label = `${e.kind} ${e.media}: ${e.members[0]} (+${e.members.length - 1})`;
  if (ids.size !== 1 || ids.has(undefined)) {
    const where = e.members.map((m: string) => `${m}→${groupOf.get(m) ?? "-"}`).join(", ");
    ok(false, `${label} — members are split: ${where}`);
    continue;
  }
  const g = groups.get([...ids][0] as number)!;
  const extra = [...g.members].filter((m) => !e.members.includes(m));
  ok(extra.length === 0, `${label} — exact membership${extra.length ? ` (unexpected: ${extra.join(", ")})` : ""}`);
  ok(g.kind === e.kind, `${label} — kind ${g.kind}`);
  const keepers = Array.isArray(e.keeper) ? e.keeper : [e.keeper];
  ok(keepers.includes(g.keeper), `${label} — keeper ${g.keeper}`);
  if (e.kind === "burst") ok([...g.actions.values()].every((a) => a === "keep"), `${label} — burst keeps all shots`);
  else ok([...g.actions.entries()].every(([m, a]) => (m === g.keeper) === (a === "keep")), `${label} — only the keeper is kept`);
}
for (const u of ungrouped) ok(!groupOf.has(u), `not grouped: ${u}${groupOf.has(u) ? ` (in group ${groupOf.get(u)}: ${[...groups.get(groupOf.get(u)!)!.members].join(", ")})` : ""}`);

const fileRow = (r: string) => db.query(`SELECT * FROM files WHERE path = ?`).get(join(LIB, ...r.split("/"))) as any;
for (const r of exp.issues.error) ok(!!fileRow(r)?.error, `error flagged: ${r} (${fileRow(r)?.error ?? "none"})`);
for (const r of exp.issues.empty) ok(fileRow(r)?.size === 0, `empty file indexed: ${r}`);
for (const r of exp.issues.tiny) ok((fileRow(r)?.width ?? 999) < 64, `tiny image measured: ${r} (${fileRow(r)?.width}px)`);
for (const r of exp.issues.blurry) {
  const row = fileRow(r);
  ok(row && row.sharpness !== null && row.sharpness < 5, `blurry image measured: ${r} (sharpness ${row?.sharpness})`);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
