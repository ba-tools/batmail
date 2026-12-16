import { NextRequest } from "next/server";
import { KEEPALIVE_MS, RETRY_MS, liveListener } from "@/platform/live-updates";
import { requireSession, sessionService, SESSION_COOKIE } from "@/platform/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/events — server-sent events: "something changed" pings, never
// content. The browser refetches what it shows.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const unsubscribe = liveListener().subscribe((topic) => {
        send(`event: change\ndata: ${JSON.stringify({ topic })}\n\n`);
      });
      // A keepalive, and a fresh look at the session: a signed-out browser
      // stops getting pings.
      const keepalive = setInterval(() => {
        void sessionService()
          .resolve(token)
          .then((session) => (session ? send(": ping\n\n") : close()))
          .catch(() => send(": ping\n\n"));
      }, KEEPALIVE_MS);
      function close() {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      }
      cleanup = close;
      request.signal.addEventListener("abort", close, { once: true });
      send(`retry: ${RETRY_MS}\nevent: ready\ndata: {}\n\n`);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
