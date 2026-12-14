#!/usr/bin/env bun
// bun run dev — API server with --watch (127.0.0.1:9540) + Vite dev server (127.0.0.1:9541, proxies /api).
// Extra args are passed to the server, e.g. `bun run dev --engine server/scripts/fake-engine.ts`.
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const extra = process.argv.slice(2);
const portFlag = extra.indexOf("--port");
const portArg = extra.find((a) => a.startsWith("--port="))?.slice("--port=".length) ?? (portFlag >= 0 ? extra[portFlag + 1] : undefined);
const apiPort = portArg ?? process.env.OFS_PORT ?? "9540";
const procs = [
  { name: "server", color: "\x1b[36m", cmd: ["bun", "--watch", "src/index.ts", ...extra], cwd: join(root, "server"), env: process.env },
  { name: "web", color: "\x1b[35m", cmd: ["bun", "run", "dev"], cwd: join(root, "web"), env: { ...process.env, OFS_API: `http://127.0.0.1:${apiPort}` } },
].map((p) => {
  const child = Bun.spawn(p.cmd, { cwd: p.cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: p.env });
  const prefix = `${p.color}[${p.name}]\x1b[0m `;
  const pipe = async (stream: ReadableStream<Uint8Array>, out: NodeJS.WriteStream) => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const l of lines) out.write(prefix + l + "\n");
    }
    if (buf) out.write(prefix + buf + "\n");
  };
  void pipe(child.stdout, process.stdout);
  void pipe(child.stderr, process.stderr);
  return { ...p, child };
});

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) {
    try {
      p.child.kill();
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => process.exit(code), 300);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
for (const p of procs) {
  void p.child.exited.then((code) => {
    if (!stopping) {
      console.error(`[${p.name}] exited with code ${code}; stopping the other process`);
      stop(code ?? 1);
    }
  });
}
console.log(`dev: API http://127.0.0.1:${apiPort} · UI http://127.0.0.1:9541`);
