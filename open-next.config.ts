import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default {
  ...defineCloudflareConfig(),
  // `npm run build` is the OpenNext build itself (so a Workers Builds
  // project with the default command leaves .open-next/worker.js behind).
  // OpenNext's own Next step must therefore not call `npm run build` back.
  buildCommand: "npx next build",
};
