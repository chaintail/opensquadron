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

export function entryPoints(page: string) {
  // Restrict follow-up reads to this build's three same-origin entry files.
  const scripts = page.match(/<script\b[^>]*>/gi) ?? [];
  const styles = (page.match(/<link\b[^>]*>/gi) ?? []).filter(t => /\srel=["']stylesheet["']/i.test(t));
  const modules = scripts.filter(t => /\stype=["']module["']/i.test(t));
  check(/<title>\s*OpenSquadron\s*<\/title>/i.test(page) && /<div\b[^>]*\sid=["']root["']/.test(page)
    && !/<base\b/i.test(page) && scripts.some(t => /\ssrc=["']\/boot\.js["']/.test(t))
    && modules.length === 1 && styles.length === 1, "client-shell");
  const entry = modules[0]!.match(/\ssrc=["'](\/assets\/[A-Za-z0-9_-]+\.js)["']/)?.[1];
  const style = styles[0]!.match(/\shref=["'](\/assets\/[A-Za-z0-9_-]+\.css)["']/)?.[1];
  check(entry && style, "client-path");
  return { entry, style, boot: "/boot.js" };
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
      const bytes = await request(config.app + path, name === "style" ? "style" : "script", options);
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
