import { createServer, type Server } from "node:http";

export type WorkerHealthState = {
  startedAt: Date;
  lastPollAt: Date | null;
  stopping: boolean;
};

function send(
  response: import("node:http").ServerResponse,
  status: number,
  body: { status: "ok" | "unavailable" | "not_found" },
) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export function startWorkerHealthServer(input: {
  host: string;
  port: number;
  state: WorkerHealthState;
  readinessCheck: () => Promise<void>;
  readinessMaxStalenessMs: number;
}): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== "GET") {
      send(response, 404, { status: "not_found" });
      return;
    }
    if (request.url === "/health/live") {
      send(
        response,
        input.state.stopping ? 503 : 200,
        input.state.stopping ? { status: "unavailable" } : { status: "ok" },
      );
      return;
    }
    if (request.url !== "/health/ready") {
      send(response, 404, { status: "not_found" });
      return;
    }

    const lastPollAge = input.state.lastPollAt
      ? Date.now() - input.state.lastPollAt.getTime()
      : Number.POSITIVE_INFINITY;
    try {
      await Promise.race([
        input.readinessCheck(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("READINESS_TIMEOUT")), 2_000),
        ),
      ]);
      const ready =
        !input.state.stopping &&
        lastPollAge <= input.readinessMaxStalenessMs;
      send(
        response,
        ready ? 200 : 503,
        ready ? { status: "ok" } : { status: "unavailable" },
      );
    } catch {
      send(response, 503, { status: "unavailable" });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.port, input.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
