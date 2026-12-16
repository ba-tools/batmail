import { expect, type Page } from "@playwright/test";

/**
 * A stand-in for the live-updates stream (/api/events) in the browser: the
 * page's EventSource is replaced by one the test drives, so a test can send
 * the content-free "something changed" notice the database would send.
 */
export async function mockLiveUpdates(page: Page) {
  await page.addInitScript(() => {
    type Listener = (event: MessageEvent<string>) => void;
    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readyState = 1;
      onerror: ((event: Event) => void) | null = null;
      private readonly listeners = new Map<string, Listener[]>();
      constructor(readonly url: string) {
        sources.push(this);
        setTimeout(() => this.dispatch("ready", ""), 0);
      }
      addEventListener(type: string, listener: Listener) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      removeEventListener(type: string, listener: Listener) {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((each) => each !== listener));
      }
      close() {
        this.readyState = 2;
      }
      dispatch(type: string, data: string) {
        if (this.readyState === 2) return;
        for (const listener of this.listeners.get(type) ?? []) listener(new MessageEvent(type, { data }));
      }
    }
    Object.assign(window, {
      EventSource: FakeEventSource,
      __liveSources: sources,
      __liveSend: (topic: string) => {
        for (const source of sources) source.dispatch("change", JSON.stringify({ topic }));
      },
    });
  });
  return async function ping(topic = "mailbox") {
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __liveSources: { readyState: number }[] }).__liveSources.some((source) => source.readyState === 1)))
      .toBe(true);
    await page.evaluate((name) => (window as unknown as { __liveSend: (topic: string) => void }).__liveSend(name), topic);
  };
}
