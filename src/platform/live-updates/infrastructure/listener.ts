import { EventEmitter } from "node:events";
import { Client } from "pg";
import { LIVE_CHANNEL, isLiveTopic, type LiveTopic } from "../topics";

export type LiveListenerOptions = {
  connectionString: string;
  /** First delay before reconnecting; doubles up to maxBackoffMs. */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  log?: (event: string, detail?: Record<string, unknown>) => void;
};

/**
 * One LISTEN connection per web process, shared by every open event stream.
 * When the connection drops (a database restart), it reconnects with
 * backoff and tells subscribers to refetch, since notices may have been
 * missed in between.
 */
export class LiveListener {
  private readonly events = new EventEmitter();
  private client: Client | null = null;
  private stopped = false;
  private connecting: Promise<void> | null = null;
  private backoffMs: number;
  private retryTimer: NodeJS.Timeout | null = null;
  private everConnected = false;

  constructor(private readonly options: LiveListenerOptions) {
    this.backoffMs = options.initialBackoffMs ?? 500;
    this.events.setMaxListeners(0);
  }

  /** Calls `onChange` for every topic published, and with null after a reconnect. */
  subscribe(onChange: (topic: LiveTopic | null) => void): () => void {
    this.events.on("change", onChange);
    void this.start();
    return () => {
      this.events.off("change", onChange);
    };
  }

  get connected() {
    return this.client !== null;
  }

  start(): Promise<void> {
    if (this.stopped || this.client) return Promise.resolve();
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const client = this.client;
    this.client = null;
    await client?.end().catch(() => undefined);
  }

  private async connect() {
    const client = new Client({ connectionString: this.options.connectionString });
    const lost = () => this.lost(client);
    client.on("error", lost);
    client.on("end", lost);
    client.on("notification", (message) => {
      if (message.channel !== LIVE_CHANNEL || !message.payload) return;
      if (isLiveTopic(message.payload)) this.events.emit("change", message.payload);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${LIVE_CHANNEL}`);
    } catch (error) {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
      this.options.log?.("live_updates_connect_failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      this.scheduleRetry();
      return;
    }
    const reconnected = this.everConnected;
    this.everConnected = true;
    this.client = client;
    this.backoffMs = this.options.initialBackoffMs ?? 500;
    // Anything published while the connection was down was missed.
    if (reconnected) this.events.emit("change", null);
  }

  private lost(client: Client) {
    if (this.client !== client) return;
    this.client = null;
    client.removeAllListeners();
    client.on("error", () => undefined);
    void client.end().catch(() => undefined);
    this.options.log?.("live_updates_connection_lost");
    this.scheduleRetry();
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs ?? 15_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.start();
    }, delay);
    this.retryTimer.unref?.();
  }
}
