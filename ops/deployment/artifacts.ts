/** Prepare the two immutable releases for the local drill without using a running service or an installed app. */
import { execFileSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { check, record, sha } from "../uptime/http.ts";
import { digest } from "./release.ts";

export function privateDir(path: string) {
  mkdirSync(path, { mode: 0o700 });
  return path;
}

const fullId = /^sha256:[a-f0-9]{64}$/;
export function inputs(value: unknown) {
  check(record(value) && value.schema === "local-rehearsal/1" && typeof value.runtime === "string"
    && fullId.test(value.runtime) && typeof value.modules === "string" && basename(value.modules) === "node_modules"
    && value.modules === realpathSync(value.modules), "drill-input");
  function version(item: unknown) {
    check(record(item) && typeof item.commit === "string" && /^[0-9a-f]{40}$/.test(item.commit)
      && typeof item.apiVersion === "string" && /^[\w.+-]{1,64}$/.test(item.apiVersion)
      && digest(item.manifest) && typeof item.directory === "string" && item.directory === realpathSync(item.directory),
    "drill-release");
    return { commit: item.commit, manifest: item.manifest, directory: item.directory, apiVersion: item.apiVersion };
  }
  const previous = version(value.previous), candidate = version(value.candidate);
  check(previous.commit !== candidate.commit && previous.manifest !== candidate.manifest, "drill-identical");
  return { runtime: value.runtime, modules: value.modules, previous, candidate };
}

type Version = ReturnType<typeof inputs>["candidate"];
function regular(path: string, max = 32 * 1024 ** 2) {
  const info = lstatSync(path);
  check(info.isFile() && info.size <= max && realpathSync(path) === path, "drill-artifact");
  return readFileSync(path);
}

export function copyWeb(release: Pick<Version, "directory" | "manifest">, destination: string) {
  const list = regular(join(release.directory, "SHA256SUMS"), 512 * 1024);
  check(sha(list) === release.manifest, "web-manifest");
  const www = join(release.directory, "www");
  check(realpathSync(www) === www && realpathSync(join(www, "assets")) === join(www, "assets"), "web-root");
  const remaining = new Set([...readdirSync(www).filter(name => name !== "assets"),
    ...readdirSync(join(www, "assets")).map(name => "assets/" + name)]);
  const files = new Map<string, string>();
  for (const line of list.toString("utf8").trimEnd().split("\n")) {
    const match = line.match(/^([a-f0-9]{64})  \.\/(index\.html|boot\.js|_headers|app-icon-512\.png|assets\/[\w-]+\.(?:js|css|woff2|png|svg)(?:\.map)?)$/);
    check(match && remaining.delete(match[2]!), "web-file");
    const path = match[2]!, bytes = regular(join(www, path));
    check(sha(bytes) === match[1], "web-digest");
    if (path === "_headers") continue; // The web Dockerfile removes this file.
    files.set(path, match[1]!);
    const target = join(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: "wx" });
  }
  check(!remaining.size && files.has("index.html") && files.has("boot.js"), "web-shell");
  return files;
}

// HEAD and the index are private to this export. Reuse only the repository's existing Git objects.
// No branch, worktree registration, Git hook, remote or source file is changed.
function checkout(dir: string, commit: string) {
  const work = privateDir(join(dir, "source")), meta = privateDir(join(dir, "meta"));
  const git = (args: string[]) => execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
    cwd: resolve(import.meta.dirname, "../.."), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    timeout: 30_000, env: { PATH: "/usr/bin:/bin", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  check(git(["rev-parse", "--verify", commit + "^{commit}"]) === commit, "source-revision");
  writeFileSync(join(meta, "commondir"), common + "\n");
  writeFileSync(join(meta, "HEAD"), commit + "\n");
  const run = (...args: string[]) => git(["--git-dir=" + meta, "--work-tree=" + work, ...args]);
  run("read-tree", commit);
  run("checkout-index", "--all");
  check(run("rev-parse", "--verify", "HEAD") === commit && !run("status", "--porcelain", "--untracked-files=all"), "export");
  return { run, work };
}

interface Package {
  link?: boolean; resolved?: string; version?: string; integrity?: string;
  dependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

type Packages = Record<string, Package>;

/** Whitelist only the server's required dependencies and non-optional peers from the pinned workspace lock. */
export function dependencies(packages: Packages) {
  const publicModules = new Set<string>(), workspaces = new Set<string>(), seen = new Set<string>();
  function visit(key: string) {
    if (seen.has(key)) return;
    seen.add(key);
    const pkg = packages[key];
    check(pkg, "missing-package");
    if (pkg.link) {
      check(pkg.resolved && /^packages\/[\w-]+$/.test(pkg.resolved) && key.startsWith("node_modules/@opensquadron/"),
        "workspace-path");
      workspaces.add(pkg.resolved);
      return visit(pkg.resolved);
    }
    if (key.startsWith("node_modules/")) {
      check(pkg.resolved?.startsWith("https://registry.npmjs.org/") && pkg.integrity && pkg.version, "public-module");
      publicModules.add(key);
    }
    const peers = Object.keys(pkg.peerDependencies ?? {}).filter(n => !pkg.peerDependenciesMeta?.[n]?.optional);
    for (const name of [...Object.keys(pkg.dependencies ?? {}), ...peers]) {
      check(/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name), "module-name");
      let parent = key;
      while (parent && !Object.hasOwn(packages, parent + "/node_modules/" + name)) {
        parent = parent.slice(0, Math.max(0, parent.lastIndexOf("/node_modules/")));
      }
      visit((parent ? parent + "/" : "") + "node_modules/" + name);
    }
  }
  visit("apps/server");
  return { publicModules, workspaces };
}

function copyTree(from: string, to: string, npm = false) {
  check(from === realpathSync(from), "artifact-path");
  cpSync(from, to, { recursive: true, force: false, errorOnExist: true, filter(path) {
    if (npm && path !== from && /^(?:node_modules|\.git|\.npmrc|\.env.*|.*\.(?:key|pem))$/.test(basename(path))) return false;
    const info = lstatSync(path);
    check(info.isFile() || info.isDirectory(), "artifact-link");
    return true;
  } });
}

export function prepare(root: string, config: ReturnType<typeof inputs>) {
  const deps = privateDir(join(root, "deps"));
  function stage(name: string, input: Version) {
    const dir = privateDir(join(root, name));
    const { work, run } = checkout(dir, input.commit);
    const web = privateDir(join(dir, "web")), server = privateDir(join(dir, "server"));
    const www = privateDir(join(web, "www"));
    const files = copyWeb(input, www);
    const lock = regular(join(work, "package-lock.json"));
    return { input, work, run, web, server, www, files, lock };
  }
  const previous = stage("previous", config.previous), candidate = stage("candidate", config.candidate);
  check(candidate.lock.equals(previous.lock), "dependency-change");
  const packages: Packages = JSON.parse(candidate.lock.toString()).packages;
  const installed: Packages = JSON.parse(regular(join(config.modules, ".package-lock.json")).toString()).packages;
  const { publicModules, workspaces } = dependencies(packages);
  for (const key of [...publicModules].sort()) {
    const source = join(dirname(config.modules), key);
    const expected = packages[key]!, found = installed[key];
    check(found && found.version === expected.version && found.integrity === expected.integrity
      && found.resolved === expected.resolved && JSON.parse(regular(join(source, "package.json")).toString()).version === expected.version,
    "unmatched-module");
    copyTree(source, join(deps, key), true);
  }
  const scope = privateDir(join(deps, "node_modules/@opensquadron"));
  for (const path of workspaces) symlinkSync(relative(scope, join(deps, path)), join(scope, basename(path)));
  for (const item of [previous, candidate]) {
    // The tool contract and licensed venue parser are runtime imports outside the package src directories.
    for (const path of ["package.json", "apps/server/package.json", "apps/server/src", "proof/gates", "proof/rig-keys.json",
      "packages/contracts/mcp", "packages/venue-percolator/vendor",
      ...[...workspaces].flatMap(p => [p + "/package.json", p + "/src"])]) {
      copyTree(join(item.work, path), join(item.server, path));
    }
    for (const dir of [item.web, item.server]) {
      copyTree(join(import.meta.dirname, "serve.mjs"), join(dir, "serve.mjs"));
    }
  }
  return { deps, previous, candidate, lockSha256: sha(candidate.lock), publicCount: publicModules.size };
}
