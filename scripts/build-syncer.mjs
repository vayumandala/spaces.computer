import { build } from "esbuild";

// Bundle the syncer and its protocol helper into one file so a deployment needs only Node 22.
await build({
  entryPoints: ["services/syncer/syncer-service.mjs"],
  outfile: "dist/syncer-service.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  logLevel: "info",
});
