import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observe } from "../uptime/check.ts";
import { sha } from "../uptime/http.ts";
import { plan, recordBuild, type Build } from "./release.ts";

// Synthetic releases shared by the offline change and recovery drills.
export const origins = { app: "https://app.invalid", api: "https://api.invalid", landing: "https://home.invalid" };
const primary = { id: "primary", kind: "rpc", ok: true };
const watcher = { id: "proposal-watcher", kind: "rpc", ok: true };
export const rev = (v: string) => sha(v).slice(0, 40);
export function sourceFor(build: Build) {
  return (...args: string[]) => {
    if (args[0] === "status") return "";
    if (args[2] === "HEAD") return build.commit;
    return rev(args[2]!);
  };
}
export function release(label: string, apiVersion: string) {
  const build = { commit: rev(label), web: "sha256:" + sha(label + "-web"), server: "sha256:" + sha(label + "-api"),
    apiVersion, databaseSchema: 1 };
  const files: Record<string, string> = {
    "/index.html": `<title>OpenSquadron</title><script src="/boot.js"></script><div id="root"></div>
      <script type="module" src="/assets/index-${label}.js"></script>
      <link rel="stylesheet" href="/assets/index-${label}.css">`,
    "/boot.js": "read('opensquadron.settings.v1')",
    [`/assets/index-${label}.js`]: `start("${label}")`,
    [`/assets/index-${label}.css`]: "body{}",
  };
  return { build, files };
}
export function dist(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "osq-release-"));
  mkdirSync(join(dir, "assets"));
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  return dir;
}
async function observation(label: string, version: string, now: number) {
  const { build, files } = release(label, version);
  const dir = dist(files);
  try {
    const manifest = recordBuild(build, dir, sourceFor(build));
    const health = await observe(origins, async url => {
      const route = new URL(url).pathname;
      if (route === "/healthz") return new Response("ok");
      if (route === "/v1/health") return Response.json({ version, slot: 345, providers: [primary, watcher] });
      const type = route.endsWith(".js") ? "text/javascript" : route.endsWith(".css") ? "text/css" : "text/html";
      return new Response(files[route === "/" ? "/index.html" : route], { headers: { "content-type": type } });
    });
    health.observedAt = now - 100;
    return { manifest, health };
  } finally { rmSync(dir, { force: true, recursive: true }); }
}
export async function rehearsal(now = Date.now()) {
  const previous = await observation("previous", "0.1.0", now);
  const candidate = await observation("candidate", "0.2.0", now);
  const recipientSha256 = sha("scratch certificate");
  const change = plan({ schema: "change/1", previous: previous.manifest, candidate: candidate.manifest,
    targets: origins, recipientSha256 });
  const backup = { schema: "sqlite/1", ok: true, action: "backup", completedAt: now - 10_000, sqliteSchema: 1,
    recipientSha256, archiveSha256: sha("encrypted"), archiveBytes: 40_000, databaseSha256: sha("plain"), databaseBytes: 32_768 };
  const verified = { ...backup, action: "restore", completedAt: now - 5000 };
  const inventory = ({ manifest, health }: typeof previous) => ({
    schema: "inventory/1", observedAt: now - 50, since: now - 1000, active: { web: manifest.web, server: manifest.server },
    available: [change.candidate.web, change.candidate.server, change.previous.web, change.previous.server],
    databaseSchema: 1, backup, verified, uptime: health,
  });
  return { change, before: inventory(previous), after: inventory(candidate), run: sourceFor(change.candidate) };
}
