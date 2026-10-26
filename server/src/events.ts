// Server-Sent Events hub: `event: engine` / `event: job`, heartbeat every 15 s.

const encoder = new TextEncoder();
type Client = ReadableStreamDefaultController<Uint8Array>;
const clients = new Set<Client>();

function frame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function broadcast(event: string, data: unknown) {
  if (clients.size === 0) return;
  const chunk = frame(event, data);
  for (const c of clients) {
    try {
      c.enqueue(chunk);
    } catch {
      clients.delete(c);
    }
  }
}

export function clientCount() {
  return clients.size;
}

setInterval(() => {
  const ping = encoder.encode(`: ping ${Date.now()}\n\n`);
  for (const c of clients) {
    try {
      c.enqueue(ping);
    } catch {
      clients.delete(c);
    }
  }
}, 15_000);

/** Build an SSE response. `initial` frames are sent right after connecting (current job state). */
export function sseResponse(req: Request, initial: Array<[string, unknown]>): Response {
  let ctrl: Client | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
      clients.add(controller);
      controller.enqueue(encoder.encode(`retry: 3000\n: connected\n\n`));
      for (const [ev, data] of initial) controller.enqueue(frame(ev, data));
    },
    cancel() {
      if (ctrl) clients.delete(ctrl);
    },
  });
  req.signal.addEventListener("abort", () => {
    if (ctrl) {
      clients.delete(ctrl);
      try {
        ctrl.close();
      } catch {
        /* already closed */
      }
    }
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
