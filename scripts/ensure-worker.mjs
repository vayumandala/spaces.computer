// Wrangler build hook. On the production branch, Workers Builds runs
// `npm run build` before deploying, so the bundle already exists. Preview
// branches run only the deploy command, so we build the bundle here.
import { existsSync } from "node:fs";
import { execSync } from "node:child_process";

if (existsSync(".open-next/worker.js")) {
  console.log("ensure-worker: .open-next/worker.js found, skipping build");
} else {
  console.log("ensure-worker: no worker bundle; running the OpenNext build");
  execSync("npx opennextjs-cloudflare build", { stdio: "inherit" });
}
