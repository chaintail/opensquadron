import { check, decode, endpoint, Fault, json, readConfig, record, request, sha, type Transport } from "./http.ts";

export interface Targets { app: string; api?: string; landing?: string; apiVersion?: string }
export function targets(value: unknown): Targets {
  check(record(value) && Object.keys(value).every(k => ["app", "api", "landing", "apiVersion"].includes(k)));
  const out: Targets = { app: endpoint(value.app) };
  if (value.api !== undefined) {
    out.api = endpoint(value.api);
    check(out.api !== out.app);
  }
  if (value.landing !== undefined) out.landing = endpoint(value.landing);
  if (value.apiVersion !== undefined) {
    check(typeof value.apiVersion === "string" && /^[\w.+-]{1,64}$/.test(value.apiVersion));
    out.apiVersion = value.apiVersion;
  }
  return out;
}

const validNumber = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function health(value: unknown, version?: string) {
  check(record(value) && typeof value.version === "string" && /^[\w.+-]{1,64}$/.test(value.version)
    && (value.slot === null || validNumber(value.slot)) && Array.isArray(value.providers), "health-schema");
  check(!version || value.version === version, "api-version");
  const names = new Set<string>();
  const notes: string[] = [];
  for (const provider of value.providers) {
    check(record(provider) && typeof provider.id === "string" && !!provider.id && !names.has(provider.id)
      && (provider.kind === "rpc" || provider.kind === "market") && typeof provider.ok === "boolean"
      && (provider.lastLiveAt === undefined || validNumber(provider.lastLiveAt))
      && (provider.latencyMs === undefined || validNumber(provider.latencyMs))
      && (provider.reason === undefined || typeof provider.reason === "string"), "health-schema");
    names.add(provider.id);
    if (provider.id === "primary") {
      check(provider.kind === "rpc", "health-schema");
      // Membership is lazy. An idle server has never seen a membership query.
      if (!provider.ok && provider.reason === "not_checked" && value.slot === null) {
        notes.push("primary-unchecked");
        continue;
      }
      if (provider.ok) check(validNumber(value.slot), "health-schema");
    }
    if (provider.id === "proposal-watcher" && provider.reason === "disabled") notes.push("watcher-disabled");
    check(provider.ok, "provider-degraded");
  }
  check(names.has("primary") && names.has("proposal-watcher"), "health-schema");
  return { notes, apiVersionHash: sha(value.version) };
}

/** Stable receipt names in document order. Bound the number of requests a page can induce. */
export function startupNames(styles: number, preloads: number) {
  check(Number.isInteger(styles) && styles >= 1 && styles <= 8
    && Number.isInteger(preloads) && preloads >= 0 && preloads <= 8, "client-shell");
  return ["entry", "boot", "style", ...Array.from({ length: styles - 1 }, (_, i) => "style" + (i + 2)),
    ...Array.from({ length: preloads }, (_, i) => "preload" + (i + 1))];
}

// Accept the build's quoted attributes and boolean flags. Do not guess which duplicate URL a browser would use.
function attributes(tag: string) {
  check(tag.length <= 2048, "client-shell");
  const attrs = new Map<string, string>();
  const attr = /\s+([a-z][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/iy;
  attr.lastIndex = tag.match(/^<\w+/)![0].length;
  while (!/^\s*\/?>$/.test(tag.slice(attr.lastIndex))) {
    const token = attr.exec(tag);
    check(token && !attrs.has(token[1]!.toLowerCase()), "client-shell");
    attrs.set(token[1]!.toLowerCase(), token[2] ?? token[3] ?? "");
  }
  return attrs;
}

export function entryPoints(page: string): Record<string, string> {
  const scriptTags = page.match(/<script\b[^>]*>/gi) ?? [];
  const links = page.match(/<link\b[^>]*>/gi) ?? [];
  check(scriptTags.length === 2 && links.length <= 24, "client-shell");
  const scripts = scriptTags.map(attributes);
  const styles: string[] = [], preloads: string[] = [];
  for (const link of links) {
    const attrs = attributes(link);
    const rel = attrs.get("rel")?.toLowerCase().trim();
    if (rel === "stylesheet") styles.push(attrs.get("href") ?? "");
    else if (rel === "modulepreload") preloads.push(attrs.get("href") ?? "");
    else check(rel === "icon" || rel === "manifest" || rel === "apple-touch-icon", "client-shell");
  }
  const modules = scripts.filter(t => t.get("type")?.toLowerCase() === "module");
  check(/<title>\s*OpenSquadron\s*<\/title>/i.test(page) && /<div\b[^>]*\sid=["']root["']/.test(page)
    && !/<base\b/i.test(page) && modules.length === 1
    && scripts.some(t => !t.has("type") && t.get("src") === "/boot.js"), "client-shell");
  const names = startupNames(styles.length, preloads.length);
  const entry = modules[0]!.get("src") ?? "";
  const paths = [entry, "/boot.js", ...styles, ...preloads];
  check(new Set(paths).size === paths.length
    && [entry, ...preloads].every(path => /^\/assets\/[A-Za-z0-9_-]+\.js$/.test(path))
    && styles.every(path => /^\/assets\/[A-Za-z0-9_-]+\.css$/.test(path)), "client-path");
  return Object.fromEntries(names.map((name, i) => [name, paths[i]!]));
}

type Details = { notes?: string[]; apiVersionHash?: string; digest?: string };
export type Finding = Details & { ok: boolean; code: string; elapsedMs: number };
export interface CheckReport {
  schema: "uptime/1"; observedAt: number; profile: string; ok: boolean;
  checks: Record<string, Finding>;
}

export async function observe(value: unknown, fetcher: Transport = fetch, signal = AbortSignal.timeout(12_000)): Promise<CheckReport> {
  const config = targets(value);
  const observedAt = Date.now();
  const checks: Record<string, Finding> = {};
  const options = { fetcher, signal };
  async function measure(name: string, run: () => Promise<Details>) {
    const start = performance.now();
    const elapsed = () => Math.ceil(performance.now() - start);
    try {
      const details = await run();
      checks[name] = { ok: true, code: "ok", elapsedMs: elapsed(), ...details };
    } catch (error) {
      checks[name] = { ok: false, code: error instanceof Fault ? error.message : "unreachable", elapsedMs: elapsed() };
    }
  }
  async function client() {
    let paths: ReturnType<typeof entryPoints> | undefined;
    await measure("client", async () => {
      const bytes = await request(config.app + "/", "html", options);
      paths = entryPoints(decode(bytes));
      return { digest: sha(bytes) };
    });
    if (!paths) return;
    await Promise.all(Object.entries(paths).map(([name, path]) => measure(name, async () => {
      const bytes = await request(config.app + path, name.startsWith("style") ? "style" : "script", options);
      const text = decode(bytes);
      check(!/^\s*</.test(text) && /\S/.test(text)
        && (name !== "boot" || text.includes("opensquadron.settings.v1")), "client-asset");
      return { digest: sha(bytes) };
    })));
  }
  async function api(origin: string) {
    return health(json(await request(origin + "/v1/health", "json", options)), config.apiVersion);
  }
  await Promise.all([
    measure("web", async () => {
      check(decode(await request(config.app + "/healthz", "plain", options)).trim() === "ok", "web-health");
      return {};
    }),
    measure("proxy", () => api(config.app)),
    client(),
    ...(config.api ? [measure("api", () => api(config.api!))] : []),
    ...(config.landing ? [measure("landing", async () => {
      const bytes = await request(config.landing + "/", "html", options);
      check(/<title>[^<]*OpenSquadron[^<]*<\/title>/i.test(decode(bytes)), "landing-page");
      return { digest: sha(bytes) };
    })] : []),
  ]);
  if (checks.api?.ok && checks.proxy?.ok && checks.api.apiVersionHash !== checks.proxy.apiVersionHash) {
    checks.api = { ...checks.api, ok: false, code: "version-disagreement" };
  }
  return { schema: "uptime/1", observedAt, profile: sha(JSON.stringify(config)),
    ok: Object.values(checks).every(c => c.ok), checks };
}

export function alert(current: CheckReport, prior?: unknown) {
  const failed = Object.keys(current.checks).filter(k => !current.checks[k]?.ok).sort();
  const previous = record(prior) && prior.schema === current.schema && prior.profile === current.profile
    && typeof prior.observedAt === "number" && current.observedAt > prior.observedAt
    && current.observedAt - prior.observedAt <= 15 * 60_000 && typeof prior.ok === "boolean"
    ? prior.ok : undefined;
  const event = current.ok ? (previous === false ? "recovered" : "healthy")
    : (previous === false ? "ongoing" : "incident");
  return { event, failed };
}

if (import.meta.main) {
  const [action, file, flag, previous, ...rest] = process.argv.slice(2);
  try {
    check(action === "--probe" && file && !rest.length &&
      (flag === undefined || (flag === "--previous" && previous)));
    let prior: unknown;
    if (previous) {
      // Missing history must never suppress a fresh outage report.
      try { prior = readConfig(previous); } catch { prior = undefined; }
    }
    const report = await observe(readConfig(file));
    console.log(JSON.stringify({ ...report, alert: alert(report, prior) }));
    if (!report.ok) process.exitCode = 1;
  } catch {
    console.log(JSON.stringify({ ok: false, error: "configuration", usage: "--probe targets.json [--previous report.json]" }));
    process.exitCode = 2;
  }
}
