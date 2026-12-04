/**
 * The "Why" panel on S10 (`DetailPanelInput`, panel id `why`): for a proposal an agent made, the
 * rule that fired with its numbers, the figures after the option it chose, each with the reading
 * it came from, and the agent's own reason. A proposal no agent made shows nothing: the panel is
 * absent, never an empty card.
 *
 * Specs: docs/design/screens/cut23/S24-agent-run.md ("Why" panel in S10).
 */
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { DetailPanelInput } from "@opensquadron/contracts";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { Glyph, SectionHead, SourceChip, Tag, clock } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { routes } from "../../app/discover.ts";
import { matchRoute } from "../../app/match.ts";
import { useAgentRun } from "./data.ts";
import { buildWhy, hasCoingecko, hasStale, runIdOf, sameReadings } from "./model.ts";
import type { WhyModel, WhyRow } from "./model.ts";
import { WORDS } from "./words.ts";

/** A reading older than this reads as old on its source chip. */
const FRESH_MS = 60_000;

const css = String.raw`
.wy{margin-top:var(--spacing-5)}
.wy-head{display:inline-flex;align-items:center;gap:var(--spacing-2);color:var(--color-machine-base)}
.wy-head time{color:var(--color-text-muted)}
.wy-card{padding:var(--spacing-4);display:flex;flex-direction:column;gap:var(--spacing-4)}
.wy-rule{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--spacing-2) var(--spacing-3);margin:0}
.wy-rule>span:first-child{color:var(--color-text-primary);min-width:0}
.wy-rows{margin:0;display:flex;flex-direction:column}
.wy-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:var(--spacing-1) var(--spacing-4);padding:var(--spacing-3) 0;border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.wy-row--joined{padding-bottom:var(--spacing-1)}
.wy-row--joined+.wy-row{border-top:0;padding-top:var(--spacing-1)}
.wy-row dt{color:var(--color-text-secondary)}
.wy-row dd{margin:0;display:flex;align-items:baseline;justify-content:flex-end;gap:var(--spacing-2);text-align:right;white-space:nowrap;color:var(--color-text-primary)}
.wy-row dd small{color:var(--color-text-muted)}
.wy-chips{grid-column:1/-1;margin:0;display:flex;flex-wrap:wrap;gap:var(--spacing-2)}
.wy-reason{border-inline-start:var(--stroke-indicator) solid var(--color-machine-base);padding-inline-start:var(--spacing-3);display:flex;flex-direction:column;gap:var(--spacing-1)}
.wy-reason-head{display:flex;align-items:center;justify-content:space-between;gap:var(--spacing-3)}
.wy-more{margin-block:calc((var(--layout-touch-target) - 1lh) / -2)}
.wy-reason .os-t-placard{color:var(--color-machine-text)}
.wy-reason p{margin:0;color:var(--color-machine-text);overflow-wrap:anywhere}
.wy-reason p.is-clamped{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.wy-link{display:inline-flex;align-items:center;gap:var(--spacing-1);min-height:var(--layout-touch-target);padding:0 var(--spacing-1);border:0;background:none;font:inherit;color:var(--color-text-primary);text-decoration:underline;text-underline-offset:var(--spacing-1);cursor:pointer}
.wy-link:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset)}
.wy-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 var(--spacing-4);margin:calc(var(--spacing-2) * -1) 0 calc(var(--spacing-3) * -1)}
.wy-foot a{color:var(--color-text-secondary)}
.wy-note{display:flex;flex-direction:column;align-items:flex-start;gap:var(--spacing-3);margin:0}
.wy-note p{margin:0;display:flex;align-items:center;gap:var(--spacing-2);color:var(--color-text-secondary)}
.wy-note .os-glyph{color:var(--color-verdict-review)}
.wy-skel{color:transparent}
.wy-skel *{color:transparent!important}
.wy-skel .wy-rule>span,.wy-skel dt,.wy-skel dd,.wy-skel .os-t-placard,.wy-skel .wy-reason p,.wy-skel .wy-link{border-radius:var(--radius-sm);background:var(--color-surface-inset)}
.wy-skel .wy-rule>span:first-child,.wy-skel .wy-reason p{background:var(--color-surface-inset)}
.wy-skel .os-src,.wy-skel .os-tag{border-color:transparent;background:var(--color-surface-inset)}
.wy-skel .wy-reason{border-inline-start-color:var(--color-line-strong)}
.wy-skel .wy-row dt,.wy-skel .wy-row dd{align-self:center}
.wy-skel .wy-foot{justify-content:flex-start}
@media (prefers-reduced-motion:no-preference){.wy-reason p{transition:none}}
`;

function WhyStyles(): ReactElement {
  return h("style", { href: "opensquadron-panel-why", precedence: "default" }, css);
}

/** The arrow-out glyph of the README set, until the kit carries it. */
function OutGlyph(): ReactElement {
  return h(
    "svg",
    { className: "os-glyph", viewBox: "0 0 24 24", "aria-hidden": true, focusable: "false" },
    h("path", { d: "M7 17 17 7M9 7h8v8", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" }),
  );
}

function Head({ at, stale, now }: { at?: number; stale?: boolean; now: number }): ReactElement {
  return h(SectionHead, {
    title: WORDS.title,
    id: "wy-head",
    action: h(
      "span",
      { className: "wy-head" },
      stale ? h(Tag, { id: "stale", testId: "s10-why-stale" }) : null,
      at !== undefined ? h("time", { className: "os-t-monoSmall", dateTime: new Date(at).toISOString() }, clock(at, now)) : null,
      h(Glyph, { name: "dartOpen" }),
      h("span", { className: "os-sr" }, WORDS.agent),
    ),
  });
}

function Chips({ row, rowId }: { row: WhyRow; rowId: string }): ReactElement {
  return h(
    "div",
    { className: "wy-chips" },
    ...row.readings.map((r) =>
      // Age as the agent read it, not as it is now: a run record is a point in the past.
      h(SourceChip, { key: r.name, reading: r, now: r.observedAt, freshMs: FRESH_MS, testId: `s10-why-source-${rowId}-${r.source}` }),
    ),
  );
}

function Reason({ text }: { text: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const [folds, setFolds] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setFolds(el.scrollHeight > el.clientHeight + 1);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [text, open]);
  return h(
    "div",
    { className: "wy-reason" },
    h(
      "div",
      { className: "wy-reason-head" },
      h("span", { className: "os-t-placard" }, WORDS.reason),
      folds || open
        ? h(
            "button",
            { type: "button", className: "wy-link wy-more os-t-label", "aria-expanded": open, "aria-controls": "wy-reason", "data-testid": "s10-why-more", onClick: () => setOpen(!open) },
            open ? WORDS.less : WORDS.more,
          )
        : null,
    ),
    h("p", { className: open ? "os-t-body" : "os-t-body is-clamped", ref, id: "wy-reason", "data-testid": "s10-why-reason", "data-open": open }, text),
  );
}

/** The link to S24, offered only when that screen is part of this build. */
function fullRunTo(run: AgentRunRecord): string | null {
  const to = `/s/${run.multisig}/agents/runs/${run.runId}`;
  return matchRoute(routes, to) ? to : null;
}

const FULL_RUN_PROPS = { className: "wy-link os-t-label", "data-testid": "s10-why-full" };

function Body({ run, model, now }: { run: AgentRunRecord; model: WhyModel; now: number }): ReactElement {
  const credit = hasCoingecko(model);
  const to = fullRunTo(run);
  const fullRun = to ? h(Link, { to, ...FULL_RUN_PROPS }, WORDS.fullRun, h(Glyph, { name: "right" })) : null;
  return h(
    "section",
    { className: "wy", "aria-labelledby": "wy-head" },
    h(WhyStyles),
    h(Head, { at: model.at, stale: hasStale(model), now }),
    h(
      "div",
      { className: "os-card wy-card", "data-testid": "s10-panel-why", "data-run": model.runId },
      model.rule
        ? h(
            "p",
            { className: "wy-rule" },
            h("span", { className: "os-t-label", "data-testid": "s10-why-rule" }, model.rule.text),
            h(Tag, { id: model.rule.onChain ? "onChain" : "policy" }),
          )
        : null,
      model.rows.length > 0
        ? h(
            "dl",
            { className: "wy-rows os-t-body" },
            ...model.rows.map((row, i) => {
              // Rows read from the same readings share one line of chips, under the last of them.
              const next = model.rows[i + 1];
              const shared = next !== undefined && sameReadings(row, next);
              return h(
                "div",
                { key: row.key, className: shared ? "wy-row wy-row--joined" : "wy-row", "data-testid": `s10-why-row-${row.key}`, "data-value": row.value },
                h("dt", null, row.label),
                h("dd", { className: "os-t-label" }, row.value, row.limit ? h("small", { className: "os-t-caption" }, row.limit) : null),
                shared ? null : h(Chips, { row, rowId: row.key }),
              );
            }),
          )
        : null,
      model.reason ? h(Reason, { text: model.reason.text }) : null,
      credit || fullRun
        ? h(
            "div",
            { className: "wy-foot" },
            credit
              ? h(
                  "a",
                  { className: "wy-link os-t-caption", href: WORDS.attributionUrl, target: "_blank", rel: "noopener noreferrer", "data-testid": "s10-why-attribution" },
                  WORDS.attribution,
                  h(OutGlyph),
                  h("span", { className: "os-sr" }, WORDS.opensNewTab),
                )
              : h("span"),
            fullRun,
          )
        : null,
    ),
  );
}

/** Same rows, same heights, nothing readable: the final layout before the run arrives. */
function Skeleton(): ReactElement {
  const chip = h("span", { className: "os-src" }, "Source 0 s");
  return h(
    "section",
    { className: "wy", "aria-labelledby": "wy-head", "aria-busy": true },
    h(WhyStyles),
    h(Head, { now: 0 }),
    h(
      "div",
      { className: "os-card wy-card wy-skel", "aria-hidden": true, "data-testid": "s10-why-skeleton" },
      h("p", { className: "wy-rule" }, h("span", { className: "os-t-label" }, "Hedge band SOL 71.4%, max 50%"), h("span", { className: "os-tag" }, "Policy")),
      h(
        "dl",
        { className: "wy-rows os-t-body" },
        h("div", { key: "a", className: "wy-row wy-row--joined" }, h("dt", null, "Before"), h("dd", { className: "os-t-label" }, "00.0%")),
        h("div", { key: "b", className: "wy-row" }, h("dt", null, "After"), h("dd", { className: "os-t-label" }, "00.0%"), h("div", { className: "wy-chips" }, chip, chip)),
      ),
      h("div", { className: "wy-reason" }, h("span", { className: "os-t-placard" }, WORDS.reason), h("p", { className: "os-t-body is-clamped" }, "Reason of the agent in two lines of text. Reason of the agent in two lines of text.")),
      h("div", { className: "wy-foot" }, h("span", { className: "wy-link os-t-caption" }, WORDS.attribution)),
    ),
  );
}

function Failed({ retry }: { retry: () => void }): ReactElement {
  return h(
    "section",
    { className: "wy", "aria-labelledby": "wy-head" },
    h(WhyStyles),
    h(Head, { now: 0 }),
    h(
      "div",
      { className: "os-card wy-card", "data-testid": "s10-panel-why", "data-state": "error" },
      h(
        "div",
        { className: "wy-note", role: "alert", "data-testid": "s10-why-error" },
        h("p", { className: "os-t-body" }, h(Glyph, { name: "bang" }), WORDS.readError),
        h("button", { type: "button", className: "os-btn os-btn--secondary os-btn--small", "data-testid": "s10-why-retry", onClick: retry }, WORDS.tryAgain),
      ),
    ),
  );
}

export default function WhyPanel({ proposal, run: given }: DetailPanelInput<AgentRunRecord>): ReactElement | null {
  const runId = runIdOf(proposal.memo);
  const handed = given && given.runId === runId ? given : undefined;
  const query = useAgentRun({ multisig: proposal.multisig, runId: runId ?? "" }, { enabled: runId !== null && handed === undefined });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => setNow(Date.now()), [query.dataUpdatedAt]);
  if (runId === null) return null;
  const run = handed ?? query.data;
  if (!run) {
    if (query.isError) return h(Failed, { retry: () => void query.refetch() });
    if (query.isPending && query.fetchStatus !== "idle") return h(Skeleton);
    return null;
  }
  const model = buildWhy(run);
  return model ? h(Body, { run, model, now }) : null;
}
