import { parseWorkerEnvironment } from "../src/platform/config/environment";

async function main() {
  const environment = parseWorkerEnvironment(process.env);
  const host =
    environment.host === "::1" ? "[::1]" : environment.host;
  const baseUrl = `http://${host}:${environment.port}`;
  let liveness: Response | undefined;
  let readiness: Response | undefined;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      [liveness, readiness] = await Promise.all([
        fetch(`${baseUrl}/health/live`, {
          signal: AbortSignal.timeout(3_000),
        }),
        fetch(`${baseUrl}/health/ready`, {
          signal: AbortSignal.timeout(3_000),
        }),
      ]);
      if (liveness.ok && readiness.ok) break;
    } catch {
      liveness = undefined;
      readiness = undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`worker_liveness=${liveness?.ok ? "ok" : "error"}`);
  console.log(`worker_readiness=${readiness?.ok ? "ok" : "error"}`);
  if (!liveness?.ok || !readiness?.ok) process.exitCode = 1;
}

void main();
