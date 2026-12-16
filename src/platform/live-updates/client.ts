import { RETRY_MS, type LiveTopic } from "./topics";

export type LiveChange = { topic: LiveTopic | null };

/**
 * In the browser: calls `onChange` whenever the server says something
 * changed, and after every reconnect (changes may have been missed, so the
 * caller refetches). Returns a function that stops listening.
 */
export function subscribe(onChange: (change: LiveChange) => void, url = "/api/events"): () => void {
  let source: EventSource | null = null;
  let stopped = false;
  let retry: number | undefined;
  let opened = false;
  let delay = RETRY_MS;

  const connect = () => {
    if (stopped) return;
    source = new EventSource(url, { withCredentials: true });
    source.addEventListener("ready", () => {
      // Every connection after the first may have missed changes.
      if (opened) onChange({ topic: null });
      opened = true;
      delay = RETRY_MS;
    });
    source.addEventListener("change", (event) => {
      let topic: LiveTopic | null = null;
      try {
        topic = (JSON.parse((event as MessageEvent<string>).data) as { topic?: LiveTopic }).topic ?? null;
      } catch {
        topic = null;
      }
      onChange({ topic });
    });
    source.onerror = () => {
      // Closed by the server (signed out, restart): reconnect with backoff.
      if (source?.readyState === EventSource.CLOSED) {
        source = null;
        window.clearTimeout(retry);
        retry = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 60_000);
      }
    };
  };

  const online = () => {
    if (!source) connect();
  };
  window.addEventListener("online", online);
  connect();

  return () => {
    stopped = true;
    window.clearTimeout(retry);
    window.removeEventListener("online", online);
    source?.close();
    source = null;
  };
}
