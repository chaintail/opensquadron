/**
 * The fixture renderer: opens each card state of `states.ts` in headless Chrome, as the host would after a tool
 * call, measures it against the numeric targets of the card files and writes the PNG named in their "Renders" lines.
 *
 *   node --disable-warning=ExperimentalWarning packages/mcp/src/cards/render.ts [--out DIR] [--only NAME,NAME] [--no-shots]
 *
 * One headless capture per render and no browser suite; Chrome is $CHROME_PATH or /usr/bin/google-chrome. The page runs
 * with no name resolution at all, so any request to the outside shows up as a failed load and fails the run.
 * Writes `measure.json` next to the images: the measured sizes and the verdict of each target.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CardData } from "@opensquadron/contracts/agentic";
import { fixtureCardHtml } from "./server.ts";
import { RENDERS, STATES, STATE_NOW } from "./states.ts";
import type { RenderSpec } from "./states.ts";
import { TARGETS, judge } from "./targets.ts";
import type { Rect, Verdict } from "./targets.ts";

const MEASURE = `<script>(function(){function go(){var c=document.querySelector(".card");if(!c){document.title="none";return}
var r=c.getBoundingClientRect(),out={card:{width:r.width,height:r.height},rects:{},lineHeights:{},overflowX:document.documentElement.scrollWidth>document.documentElement.clientWidth};
document.querySelectorAll("[data-testid]").forEach(function(e){var b=e.getBoundingClientRect(),id=e.getAttribute("data-testid");
out.rects[id]={top:b.top-r.top,left:b.left-r.left,width:b.width,height:b.height};out.lineHeights[id]=parseFloat(getComputedStyle(e).lineHeight)||0});
var cols=document.querySelector(".cols");out.columns=cols?getComputedStyle(cols).gridTemplateColumns.split(" ").length:1;
var el=document.createElement("pre");el.id="osq-measure";el.textContent=JSON.stringify(out);document.body.appendChild(el)}
(document.fonts?document.fonts.ready:Promise.resolve()).then(function(){setTimeout(go,50)})})();</script>`;

function chromePath(): string {
  const p = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
  if (!existsSync(p)) throw new Error(`Chrome not found at ${p}; set CHROME_PATH`);
  return p;
}

const BASE_ARGS = ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--host-resolver-rules=MAP * ~NOTFOUND", "--enable-logging=stderr", "--v=0"];

export interface Measured {
  card: { width: number; height: number };
  rects: Record<string, Rect>;
  lineHeights: Record<string, number>;
  columns: number;
  overflowX: boolean;
}

export function htmlFor(spec: RenderSpec, extra = ""): string {
  const state = STATES[spec.state];
  if (!state) throw new Error(`no state ${spec.state}`);
  const meta = state.card === "draft" ? { "opensquadron/confirmCode": "x".repeat(32), "opensquadron/draftId": "dr_9c9605f8b93993ee", "opensquadron/expiresAt": (state.data as { expiresAt: number }).expiresAt } : undefined;
  const html = fixtureCardHtml(state.data as CardData, { now: STATE_NOW, theme: spec.theme === "night" ? "dark" : "light", meta, widgetState: state.ui ? { draftId: (state.data as { draftId?: string }).draftId, draftUi: state.ui } : undefined });
  return extra ? html.replace("</body>", `${extra}\n</body>`) : html;
}

function measure(file: string, width: number): { measured: Measured; netErrors: number } {
  const run = spawnSync(chromePath(), [...BASE_ARGS, `--window-size=${width},1600`, "--virtual-time-budget=3000", "--dump-dom", `file://${file}`], { encoding: "utf8", env: { ...process.env, TZ: "UTC" }, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  const m = /<pre id="osq-measure">([\s\S]*?)<\/pre>/.exec(run.stdout ?? "");
  if (!m?.[1]) throw new Error(`no measurement for ${file}: ${(run.stderr ?? "").slice(-300)}`);
  const text = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const netErrors = (run.stderr ?? "").split("\n").filter((l) => /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|net::ERR_/.test(l)).length;
  return { measured: JSON.parse(text) as Measured, netErrors };
}

function shoot(file: string, width: number, height: number, png: string): void {
  const run = spawnSync(chromePath(), [...BASE_ARGS, `--window-size=${width},${height}`, "--virtual-time-budget=3000", `--screenshot=${png}`, `file://${file}`], { encoding: "utf8", env: { ...process.env, TZ: "UTC" }, timeout: 60_000 });
  if (run.status !== 0 || !existsSync(png)) throw new Error(`screenshot failed for ${png}: ${(run.stderr ?? "").slice(-300)}`);
}

export interface RenderReport {
  name: string;
  width: number;
  height: number;
  netErrors: number;
  overflowX: boolean;
  checks: Verdict[];
}

export function renderAll(options: { out: string; only?: string[]; shots: boolean }): RenderReport[] {
  mkdirSync(options.out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "osq-cards-"));
  const reports: RenderReport[] = [];
  for (const spec of RENDERS) {
    if (options.only && !options.only.includes(spec.name)) continue;
    const file = join(work, `${spec.name}.html`);
    writeFileSync(file, htmlFor(spec, MEASURE));
    const { measured, netErrors } = measure(file, spec.width);
    const height = Math.ceil(measured.card.height);
    if (options.shots) {
      const clean = join(work, `${spec.name}.shot.html`);
      writeFileSync(clean, htmlFor(spec));
      shoot(clean, spec.width, height, join(options.out, `${spec.name}.png`));
    }
    const checks = judge(spec, measured, TARGETS);
    reports.push({ name: spec.name, width: spec.width, height: measured.card.height, netErrors, overflowX: measured.overflowX, checks });
  }
  return reports;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name: string): string | undefined => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const out = resolve(arg("--out") ?? fileURLToPath(new URL("./renders", import.meta.url)));
  const only = arg("--only")?.split(",");
  const reports = renderAll({ out, only, shots: !process.argv.includes("--no-shots") });
  writeFileSync(join(out, "measure.json"), `${JSON.stringify(reports, null, 1)}\n`);
  let failed = 0;
  for (const r of reports) {
    const bad = r.checks.filter((c) => !c.pass);
    if (bad.length || r.netErrors || r.overflowX) failed += 1;
    console.log(`${bad.length || r.netErrors || r.overflowX ? "FAIL" : "PASS"} ${r.name} ${r.width}x${Math.round(r.height)}${r.netErrors ? ` net=${r.netErrors}` : ""}${r.overflowX ? " overflowX" : ""}${bad.map((c) => ` [${c.what}: ${c.got} vs ${c.want}]`).join("")}`);
  }
  console.log(failed ? `FAIL ${failed} of ${reports.length}` : `PASS ${reports.length} of ${reports.length}`);
  process.exit(failed ? 1 : 0);
}
