#!/usr/bin/env node
// Serves the built app (after `npm run build`), as `next start` does, and
// tells it who opened each connection: the peer's address goes in
// x-batmail-peer, replacing any a client sent, so the sign-in rate limit can
// count only the proxies TRUSTED_PROXIES names (see client-address.ts).
//
//   npm start                                 BATMAIL_WEB_BIND (127.0.0.1) and
//                                             BATMAIL_WEB_PORT (3000) from .env
//   node scripts/start-web.mjs --hostname 0.0.0.0 --port 3000
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import next from "next";

const PEER_HEADER = "x-batmail-peer";

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const hostname = option("hostname", process.env.BATMAIL_WEB_BIND || "127.0.0.1");
const port = Number(option("port", process.env.BATMAIL_WEB_PORT || "3000"));
const dir = fileURLToPath(new URL("..", import.meta.url));

const app = next({ dev: false, dir, hostname, port });
await app.prepare();
const handle = app.getRequestHandler();

const server = createServer((request, response) => {
  delete request.headers[PEER_HEADER];
  const peer = request.socket.remoteAddress;
  if (peer) request.headers[PEER_HEADER] = peer.replace(/^::ffff:/, "");
  handle(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) response.statusCode = 500;
    response.end();
  });
});

server.listen(port, hostname, () => {
  console.log(`web_listening=http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    // Open keep-alive connections would hold the close.
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
