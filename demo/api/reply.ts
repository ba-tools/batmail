/** What the demo answers an API call with. `notice` is shown as a toast. */
export type Reply = { status: number; body?: unknown; notice?: string };

export type Call = {
  method: string;
  url: URL;
  /** The parsed JSON body, if any. */
  body: Record<string, unknown> | null;
  /** The path's parts after /api/. */
  parts: string[];
};

export type Handler = (call: Call) => Reply | null;

export const ok = (body: unknown = { success: true }): Reply => ({ status: 200, body });
export const created = (body: unknown): Reply => ({ status: 201, body });
export const noContent = (): Reply => ({ status: 204 });
export const notFound = (): Reply => ({ status: 404, body: { error: "Not found" } });

/** Things the demo can't do: it has no provider, DNS or real mail behind it. */
export const DEMO_ONLY = "This is a demo: it can't reach a mail provider or change DNS. Install Batmail to do this.";
export const demoOnly = (): Reply => ({ status: 403, body: { error: "DEMO", code: "DEMO" }, notice: DEMO_ONLY });
