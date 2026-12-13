/** No compose, shell interpolation, daemon-wide queries, named volumes or user-selected Docker commands. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, Fault, readConfig, record } from "../uptime/http.ts";
import { privateDir } from "./artifacts.ts";

type Kind = "image" | "container";
type Owned = { kind: Kind; id?: string };
const label = "org.opensquadron.rehearsal";
const imageId = /^sha256:[0-9a-f]{64}$/;
const containerId = /^[0-9a-f]{64}$/;
const rootPattern = /^\/tmp\/osq-rehearsal-([a-f0-9]{32})$/;
const valid = (kind: Kind, id: string) => (kind === "image" ? imageId : containerId).test(id);

export function inventory(value: unknown): Owned[] {
  check(Array.isArray(value) && value.length <= 24 && value.every(v => record(v)
    && (v.kind === "image" || v.kind === "container")
    && (v.id === undefined || typeof v.id === "string" && valid(v.kind, v.id))), "invalid-journal");
  return value;
}

function ownedDirectory(path: string) {
  const info = lstatSync(path);
  check(info.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o777) === 0o700
    && realpathSync(path) === path, "unsafe-directory");
}

export class Sandbox {
  readonly root: string;
  readonly token: string;
  readonly ledger: Owned[];

  private constructor(root: string, items: Owned[]) {
    const match = rootPattern.exec(root);
    check(match, "invalid-session");
    ownedDirectory(root);
    ownedDirectory(join(root, "client"));
    this.root = root;
    this.token = match[1]!;
    this.ledger = items;
  }

  static open() {
    check(process.platform === "linux" && process.getuid!() > 0 && process.getgid!() > 0, "non-root-linux-required");
    const path = privateDir("/tmp/osq-rehearsal-" + randomBytes(16).toString("hex"));
    for (const name of ["client", "sockets", "state"]) privateDir(join(path, name));
    const sandbox = new Sandbox(path, []);
    sandbox.save();
    return sandbox;
  }

  static recover(path: string) {
    check(rootPattern.test(path), "invalid-session");
    ownedDirectory(path);
    return new Sandbox(path, inventory(readConfig(join(path, "owned.json"))));
  }

  private save() {
    const tmp = join(this.root, "owned.next");
    writeFileSync(tmp, JSON.stringify(this.ledger), { mode: 0o600, flush: true });
    renameSync(tmp, join(this.root, "owned.json"));
  }

  // Journal the unique name before Docker is called and the returned ID immediately after it.
  // Even an interrupted create/commit can be recovered by its label and generated name.
  private reserve(kind: Kind) {
    check(this.ledger.length < 24, "resource-limit");
    const index = this.ledger.push({ kind }) - 1;
    this.save();
    return index;
  }

  private remember(index: number, id: string) {
    check(valid(this.ledger[index]!.kind, id), "invalid-docker-id");
    this.ledger[index]!.id = id;
    this.save();
    return id;
  }

  private name(index: number) {
    const root = "osq-rehearsal-" + this.token;
    return root + (this.ledger[index]!.kind === "image" ? ":i" : "-c") + index;
  }

  private docker(args: string[], missing = false) {
    const result = spawnSync("/usr/bin/docker", ["--host", "unix:///var/run/docker.sock",
      "--config", join(this.root, "client"), ...args], {
      env: { HOME: this.root, PATH: "/usr/bin:/bin", LANG: "C" },
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 40_000, maxBuffer: 16_384,
    });
    if (missing && result.status === 1 && /no such (container|object|image)/i.test(result.stderr)) return "";
    check(result.status === 0, "docker-" + args[0]);
    return result.stdout.trim();
  }

  runtime(id: string) {
    check(imageId.test(id), "runtime-id");
    const fields = '{{.Id}} {{.Os}} {{with index .Config "Volumes"}}{{len .}}{{else}}0{{end}}';
    check(this.docker(["image", "inspect", "--format", fields, id]) === id + " linux 0", "unavailable-runtime");
    return id;
  }

  private inspect(index: number) {
    const item = this.ledger[index]!;
    const fields = '{{.Id}} {{index .Config.Labels "' + label + '"}}' + (item.kind === "container"
      ? " {{.Image}} {{.State.Running}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}}" : "");
    const output = this.docker([item.kind, "inspect", "--format", fields, this.name(index)], true);
    if (!output) return;
    const [id, tag, image, running, network, readOnly] = output.split(" ");
    check(tag === this.token && !!id && valid(item.kind, id) && (!item.id || id === item.id), "foreign-resource");
    return { id, image, running: running === "true", isolated: network === "none" && readOnly === "true" };
  }

  private container(image: string, role?: "web" | "server") {
    this.runtime(image);
    const i = this.reserve("container");
    const bind = (name: string) => ["--mount", "type=bind,src=" + join(this.root, name) + ",dst=/" + name];
    const mounts = role ? ["--read-only", ...bind("sockets"), ...(role === "server" ? bind("state") : [])] : [];
    const id = this.docker(["create", "--pull=never", "--name", this.name(i), "--label", label + "=" + this.token,
      "--network=none", "--no-healthcheck", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--pids-limit=96", "--memory=512m", "--log-driver=none", "--user", process.getuid!() + ":" + process.getgid!(),
      "--env", "NODE_ENV=production", "--workdir", "/", ...mounts,
      "--entrypoint=node", image, "/osq/serve.mjs", role ?? "stage"]);
    this.remember(i, id);
    return i;
  }

  // Only stopped, never executed scratch containers receive files. Runtime containers have read-only roots.
  layer(parent: string, directory: string) {
    check(directory.startsWith(this.root + "/") && realpathSync(directory) === directory, "layer-path");
    const source = this.container(parent);
    const from = this.ledger[source]!.id!;
    this.docker(["cp", "-a", directory + "/.", from + ":/osq"]);
    const index = this.reserve("image");
    const id = this.docker(["commit", "--change", "LABEL " + label + "=" + this.token, from, this.name(index)]);
    this.remember(index, id);
    check(this.inspect(index)?.id === id, "image-mismatch");
    return id;
  }

  available() {
    return this.ledger.flatMap((item, i) => {
      if (item.kind !== "image") return [];
      const current = this.inspect(i);
      return current ? [current.id] : [];
    });
  }

  start(image: string, role: "web" | "server") {
    check(this.ledger.some(v => v.kind === "image" && v.id === image), "unowned-runtime");
    const index = this.container(image, role);
    this.docker(["start", this.ledger[index]!.id!]);
    check(this.active(index) === image, "unexpected-runtime");
    return index;
  }

  active(index: number) {
    const state = this.inspect(index);
    check(state?.isolated && state.image && imageId.test(state.image), "runtime-isolation");
    return state.running ? state.image : null;
  }

  stop(index: number) {
    if (this.active(index)) this.docker(["stop", "--time=8", this.ledger[index]!.id!]);
    check(!this.active(index), "still-running");
  }

  cleanup() {
    let failed = false;
    // A parent staging container may hold a layer reference, so unwind the creation order exactly.
    for (let i = this.ledger.length - 1; i >= 0; i--) {
      try {
        const item = this.ledger[i]!, observed = this.inspect(i);
        if (!observed) continue;
        // Remove by the verified ID so a late tag change cannot redirect this operation.
        if (item.kind === "container") this.docker(["container", "rm", "--force", observed.id]);
        else this.docker(["image", "rm", "--no-prune", observed.id]);
        check(!this.inspect(i) && !this.docker([item.kind, "inspect", "--format", "{{.Id}}", observed.id], true),
          "resource-remained");
      } catch { failed = true; }
    }
    if (failed) throw new Fault("cleanup-incomplete");
    rmSync(this.root, { recursive: true, force: true });
    return { containers: this.ledger.filter(v => v.kind === "container").length,
      images: this.ledger.filter(v => v.kind === "image").length, removed: true };
  }
}
