import { resolve } from "node:path";
import type { NextConfig } from "next";

// Batmail's demo: the real interface as static files, answered in the browser
// from made-up data (demo/api). Nothing it does reaches a server.
//
//   npm run demo:dev      http://localhost:3010
//   npm run demo:build    writes demo/out
const repository = resolve(import.meta.dirname, "..");

const config: NextConfig = {
  output: "export",
  // The components live in ../src and resolve their packages from the
  // repository's own node_modules.
  turbopack: { root: repository },
  outputFileTracingRoot: repository,
  images: { unoptimized: true },
  devIndicators: false,
  poweredByHeader: false,
  trailingSlash: false,
};

export default config;
