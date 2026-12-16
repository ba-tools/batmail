/**
 * The architecture rules `npm run lint:deps` enforces. When a rule fails,
 * fix the import; don't loosen the rule.
 *
 * - Prisma (the generated client, the adapter or the shared client) is used
 *   only in an infrastructure/ folder or in src/platform/db.
 * - Modules never import the Next.js app (src/app).
 * - A module imports another module only through its index.ts.
 * - The platform layer never imports modules or the app.
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "prisma-only-in-infrastructure",
      severity: "error",
      comment: "Database access belongs in an infrastructure/ folder (or src/platform/db).",
      from: {
        path: "^src/",
        pathNot: ["/infrastructure/", "^src/platform/db/", "^src/generated/"],
      },
      to: {
        path: ["^src/generated/prisma/", "^node_modules/@prisma/", "^node_modules/\\.prisma/", "^src/platform/db/prisma\\.ts$"],
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "modules-never-import-app",
      severity: "error",
      comment: "Modules are used by the app, never the other way round.",
      from: { path: "^src/modules/" },
      to: { path: "^src/app/" },
    },
    {
      name: "cross-module-through-index",
      severity: "error",
      comment: "Import another module only from its index.ts (its public surface).",
      from: { path: "^src/modules/([^/]+)/" },
      to: {
        path: "^src/modules/[^/]+/.",
        pathNot: ["^src/modules/$1/", "^src/modules/[^/]+/index\\.ts$"],
      },
    },
    {
      name: "platform-below-modules",
      severity: "error",
      comment: "The platform layer is shared plumbing: it never depends on a module or the app.",
      from: { path: "^src/platform/" },
      to: { path: ["^src/modules/", "^src/app/", "^src/components/", "^src/worker/"] },
    },
    {
      name: "no-unresolvable",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: ["^src/generated/", "\\.d\\.ts$"] },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"],
    },
  },
};
