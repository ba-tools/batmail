// Puts the demo's answers in front of Batmail's API, in the browser: fetch,
// the composer's upload (XMLHttpRequest) and the live-updates stream
// (EventSource). No call to /api/ leaves the page.

import { toast } from "sonner";
import { attachToDraft } from "./mail";
import { answer, type Reply } from "./router";

declare global {
  interface Window {
    __batmailDemo?: boolean;
  }
}

/** A short wait, so loading states look as they do on a real install. */
const LATENCY_MS = 80;
const wait = () => new Promise((resolve) => setTimeout(resolve, LATENCY_MS));

const isApi = (url: URL) => url.origin === location.origin && url.pathname.startsWith("/api/");

/** After the app's own toast for the same action, so the demo's note is on top. */
const NOTICE_DELAY_MS = 500;

function show(reply: Reply) {
  const notice = reply.notice;
  if (notice) setTimeout(() => toast.info(notice), NOTICE_DELAY_MS);
}

function response(reply: Reply) {
  const empty = reply.status === 204 || reply.body === undefined;
  return new Response(empty ? null : JSON.stringify(reply.body), {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
}

function patchFetch() {
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url, location.href);
    if (!isApi(url)) return real(input, init);
    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
    await wait();
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const reply = answer(request.method, url, body);
    if (reply.status === 404) console.warn(`[demo] no answer for ${request.method} ${url.pathname}`);
    show(reply);
    return response(reply);
  };
}

/** The composer's upload, which reports progress through XMLHttpRequest. */
class DemoUpload {
  readyState = 0;
  status = 0;
  response: unknown = null;
  responseType: XMLHttpRequestResponseType = "";
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private url = "";
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  abort() {}
  send(body: FormData) {
    const draftId = decodeURIComponent(new URL(this.url, location.href).pathname.split("/")[3] ?? "");
    const file = body.get("attachment");
    const key = body.get("uploadKey");
    setTimeout(() => {
      this.upload.onprogress?.(new ProgressEvent("progress", { lengthComputable: true, loaded: 1, total: 1 }));
      const reply =
        file instanceof File
          ? attachToDraft(
              draftId,
              { name: file.name, type: file.type, size: file.size },
              typeof key === "string" ? key : null,
            )
          : { status: 400, body: { error: "NO_FILE" } };
      this.readyState = 4;
      this.status = reply.status;
      this.response = this.responseType === "json" ? reply.body : JSON.stringify(reply.body);
      this.onload?.();
    }, 300);
  }
}

/** The live-updates stream: the demo has nothing arriving, so it only opens. */
class DemoEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 1;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: ((event: Event) => void) | null = null;
  private readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  constructor(readonly url: string) {
    setTimeout(() => this.dispatch("ready"), 0);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((each) => each !== listener),
    );
  }
  close() {
    this.readyState = 2;
  }
  private dispatch(type: string) {
    if (this.readyState === 2) return;
    for (const listener of this.listeners.get(type) ?? []) listener(new MessageEvent(type, { data: "" }));
  }
}

export function installDemoApi() {
  if (typeof window === "undefined" || window.__batmailDemo) return;
  window.__batmailDemo = true;
  patchFetch();
  Object.assign(window, {
    XMLHttpRequest: DemoUpload as unknown as typeof XMLHttpRequest,
    EventSource: DemoEventSource as unknown as typeof EventSource,
  });
}

installDemoApi();
