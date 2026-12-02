// Production dependency audit for CI. Fails on any high or critical
// advisory not listed in ACCEPTED. Each entry says why it can't be fixed
// yet. Remove an entry once its fix can be installed.
import { execFileSync } from "node:child_process";

const ACCEPTED = {
  // zod 3 is pinned by the spaces-alpha @atproto packages; the fix is zod 4.
  "GHSA-mrhx-c7xc-m3w5": "zod < 4.6.6 via @atproto spaces-alpha packages",
};

let out;
try {
  out = execFileSync("npm", ["audit", "--omit=dev", "--json"], { encoding: "utf8" });
} catch (e) {
  // npm audit exits non-zero when it finds anything. The report is on stdout.
  if (!e.stdout) throw e;
  out = e.stdout;
}

const report = JSON.parse(out);
// npm also reports its own failures (no registry, bad lockfile) as JSON.
// An error or a missing vulnerabilities object means the audit did not run.
if (report.error || typeof report.vulnerabilities !== "object" || report.vulnerabilities === null) {
  console.error("npm audit gave no report:", JSON.stringify(report.error ?? report));
  process.exit(1);
}
const failing = new Map();
const accepted = new Set();
for (const vuln of Object.values(report.vulnerabilities)) {
  for (const via of vuln.via) {
    if (typeof via !== "object" || !["high", "critical"].includes(via.severity)) continue;
    const id = via.url.split("/").pop();
    if (ACCEPTED[id]) accepted.add(id);
    else failing.set(id, `${via.severity} ${via.name} ${via.range}: ${via.title}`);
  }
}

for (const id of accepted) console.log(`accepted ${id}: ${ACCEPTED[id]}`);
for (const [id, line] of failing) console.error(`${id} ${line}`);
if (failing.size) process.exit(1);
console.log("no unaccepted high or critical advisories");
