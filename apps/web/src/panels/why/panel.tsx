/**
 * The "Why" panel on S10 (`DetailPanelInput`, panel id `why`): for a proposal an agent made, the
 * rule that fired with its numbers, the figures after the option it chose, each with the reading
 * it came from, and the agent's own reason. A proposal no agent made shows nothing: the panel is
 * absent, never an empty card.
 *
 * Specs: docs/design/screens/cut23/S24-agent-run.md ("Why" panel in S10).
 */
import { createElement as h, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { DetailPanelInput } from "@opensquadron/contracts";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { Glyph, SectionHead, SourceChip, Tag, clock } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { routes } from "../../app/discover.ts";
import { matchRoute } from "../../app/match.ts";
import { useAgentRun, useHasRunReader } from "./data.ts";
import { useSquadron } from "../../data/api/index.ts";
import { useSettings } from "../../app/SettingsProvider.tsx";
import { explorerUrl } from "../../app/settings.ts";
import { useExplanation } from "./useExplanation.ts";
import type { LinkEvidence } from "./service.ts";
import { buildWhy, hasCoingecko, hasStale, runIdOf, sameReadings, SOURCE_AGE_MS } from "./model.ts";
import type { WhyModel, WhyRow } from "./model.ts";
import { WORDS } from "./words.ts";

const css = String.raw`
.wy{margin-top:var(--spacing-5);min-width:0;overflow-wrap:anywhere}
.wy-head{display:inline-flex;align-items:center;flex-wrap:wrap;justify-content:end;gap:var(--spacing-2);color:var(--color-machine-base)}
.wy-head time{color:var(--color-text-muted)}
.wy-card{padding:var(--spacing-4);display:flex;flex-direction:column;gap:var(--spacing-4)}
.wy-rule{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--spacing-2) var(--spacing-3);margin:0}
.wy-rule>span:first-child{color:var(--color-text-primary);min-width:0}
.wy-rows{margin:0;display:flex;flex-direction:column}
.wy-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,auto);align-items:baseline;gap:var(--spacing-1) var(--spacing-4);padding:var(--spacing-3) 0;border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.wy-row--joined{padding-bottom:var(--spacing-1)}
.wy-row--joined+.wy-row{border-top:0;padding-top:var(--spacing-1)}
.wy-row dt{color:var(--color-text-secondary)}
.wy-row dd{margin:0;text-align:right;max-width:100%;color:var(--color-text-primary)}
.wy-row dd small{display:inline-block;margin-inline-start:var(--spacing-2);color:var(--color-text-muted)}
.wy-chips{color:var(--color-text-secondary);grid-column:1/-1;margin:0;display:flex;flex-wrap:wrap;gap:var(--spacing-2)}
.wy-reason{position:relative;padding-inline-start:var(--spacing-3);display:flex;flex-direction:column;gap:var(--spacing-1)}
.wy-reason::before{content:"";position:absolute;inset-block:0;inset-inline-start:0;width:var(--stroke-indicator);border-radius:var(--radius-tag);background-color:var(--color-surface-field);background-image:repeating-linear-gradient(135deg,var(--color-machine-hatch) 0 1px,transparent 1px 5px);box-shadow:inset 0 0 0 var(--stroke-hairline) var(--color-line-emphasis)}
.wy-reason-head{display:flex;align-items:center;justify-content:space-between;gap:var(--spacing-3)}
.wy-more{margin-block:calc((var(--layout-touch-target) - 1lh) / -2)}
.wy-reason .os-t-placard{color:var(--color-machine-text)}
.wy-reason p{margin:0;color:var(--color-machine-text);overflow-wrap:anywhere}
.wy-reason p.is-clamped{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.wy-link{display:inline-flex;align-items:center;gap:var(--spacing-1);min-height:var(--layout-touch-target);padding:0 var(--spacing-1);border:0;background:none;color:var(--color-you-text);text-decoration:none;cursor:pointer}
.wy-link:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset)}
.wy-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 var(--spacing-4);margin:calc(var(--spacing-2) * -1) 0 calc(var(--spacing-3) * -1)}
.wy-foot a{color:var(--color-text-secondary)}
.wy-note{display:flex;flex-direction:column;align-items:flex-start;gap:var(--spacing-3);margin:0}
.wy-note p{margin:0;display:flex;align-items:center;gap:var(--spacing-2);color:var(--color-text-secondary)}
.wy-note .os-glyph{color:var(--color-verdict-review)}
.wy-skel{color:transparent}
.wy-skel *{color:transparent!important}
.wy-skel .wy-rule>span,.wy-skel dt,.wy-skel dd,.wy-skel .os-t-placard,.wy-skel .wy-reason p,.wy-skel .wy-link{border-radius:var(--radius-tag);background:var(--color-surface-inset)}
.wy-skel .wy-rule>span:first-child,.wy-skel .wy-reason p{background:var(--color-surface-inset)}
.wy-skel .os-src,.wy-skel .os-tag{border-color:transparent;background:var(--color-surface-inset);box-shadow:none;outline:0}
.wy-skel .wy-reason::before{background:var(--color-surface-inset);box-shadow:none}
.wy-skel .wy-row dt,.wy-skel .wy-row dd{align-self:center}
.wy-skel .wy-foot{justify-content:flex-start}
.wy-card .wy-link,.wy-access button{min-height:44px;min-width:44px}
.wy-card .wy-link{font-family:inherit}
.wy-card .wy-link:hover{text-decoration:underline}
.wy-foot .wy-full{color:var(--color-you-text)}
.wy-access{flex-flow:row wrap;align-items:center;justify-content:space-between;gap:var(--spacing-3)}
.wy-access p{flex:1 1 16rem;margin:0;color:var(--color-text-secondary)}
.wy-evidence{border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.wy-evidence summary{min-height:44px;line-height:1.5;padding:12px 0;cursor:pointer;color:var(--color-you-text)}
.wy-evidence summary:focus-visible{outline:var(--stroke-focus) solid var(--color-focus);outline-offset:var(--stroke-focus-offset)}
.wy-facts{display:grid;gap:var(--spacing-3);color:var(--color-text-secondary)}
.wy-facts p,.wy-facts dl,.wy-facts dd{margin:0}
.wy-facts dl{display:grid;gap:var(--spacing-2)}
.wy-facts dl div{display:grid;grid-template-columns:6rem minmax(0,1fr);gap:var(--spacing-2)}
.wy-facts dd{color:var(--color-text-primary);text-align:end}
.wy-facts .wy-link{padding:0;justify-self:start}
.wy-facts .wy-link svg{flex-shrink:0}
@media (prefers-reduced-motion:no-preference){.wy-reason p{transition:none}}
`;

function WhyStyles(): ReactElement {
  return h("style", { href: "opensquadron-panel-why", precedence: "default" }, css);
}

function Head({ at, stale, now }: { at?: number; stale?: boolean; now: number }): ReactElement {
  return h(SectionHead, {
    title: WORDS.title,
    id: "wy-head",
    action: h(
      "span",
      { className: "wy-head" },
      stale ? h(Tag, { id: "stale", testId: "s10-why-stale" }) : null,
      at !== undefined ? h("time", { className: "os-t-mono-small", dateTime: new Date(at).toISOString() }, clock(at, now)) : null,
      h(Glyph, { name: "dartOpen" }),
      h("span", { className: "os-sr" }, WORDS.agent),
    ),
  });
}

function Chips({ row, rowId, now }: { row: WhyRow; rowId: string; now: number }): ReactElement {
  return h(
    "div",
    { className: "wy-chips", title: "Source ages when recorded" },
    row.readings.length === 0 ? h("span", { className: "os-t-caption" }, "No matching source recorded") : null,
    ...row.readings.map((r) =>
      // Age as the agent read it, not as it is now: a run record is a point in the past.
      h(SourceChip, { key: r.name, reading: r, now: Math.min(now, r.observedAt), freshMs: SOURCE_AGE_MS, testId: `s10-why-source-${rowId}-${r.source}` }),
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
            { type: "button", className: "wy-link wy-more os-t-label", "aria-expanded": open, "aria-label": open ? "Show less of the agent’s reason" : "Read the agent’s full reason", "aria-controls": "wy-reason", "data-testid": "s10-why-more", onClick: () => setOpen(!open) },
            open ? WORDS.less : WORDS.more,
          )
        : null,
    ),
    h("p", { className: open ? "os-t-body" : "os-t-body is-clamped", ref, id: "wy-reason", "data-testid": "s10-why-reason", "data-open": open }, text),
  );
}

function locationFor(run: AgentRunRecord) {
  const agents = `/s/${run.multisig}/agents`;
  const to = `${agents}/runs/${encodeURIComponent(run.runId)}`;
  if (matchRoute(routes, to)) return { to, label: WORDS.fullRun };
  return matchRoute(routes, agents) ? { to: agents, label: WORDS.agents } : null;
}

const FULL_RUN_PROPS = { className: "wy-link wy-full os-t-label", "data-testid": "s10-why-full" };

function Body({ run, model, now, proof }: { run: AgentRunRecord; model: WhyModel; now: number; proof?: LinkEvidence }): ReactElement {
  const credit = hasCoingecko(model);
  const link = locationFor(run);
  const fullRun = link ? h(Link, { to: link.to, ...FULL_RUN_PROPS }, link.label, h(Glyph, { name: "right" })) : null;
  return h(
    "section",
    { className: "wy", "aria-labelledby": "wy-head" },
    h(WhyStyles),
    h(Head, { at: model.at, stale: hasStale(model, now), now }),
    h(
      "div",
      { className: "os-card wy-card", "data-testid": "s10-panel-why", "data-run": model.runId },
      model.rule
        ? h(
            "p",
            { className: "wy-rule" },
            h("span", { className: "os-t-label", "data-testid": "s10-why-rule" }, model.rule.text),
            h(Tag, { id: !proof && model.rule.onChain ? "onChain" : "policy" }),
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
                shared ? null : h(Chips, { row, rowId: row.key, now }),
              );
            }),
          )
        : null,
      model.reason ? h(Reason, { text: model.reason.text }) : null,
      proof ? h(Evidence, { link: proof, run }) : null,
      credit || fullRun
        ? h(
            "div",
            { className: "wy-foot" },
            credit
              ? h(
                  "a",
                  { className: "wy-link os-t-caption", href: WORDS.attributionUrl, target: "_blank", rel: "noopener noreferrer", "data-testid": "s10-why-attribution" },
                  WORDS.attribution,
                  h(Glyph, { name: "external" }),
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
        h("div", { key: "b", className: "wy-row" }, h("dt", null, "After"), h("dd", { className: "os-t-label" }, "00.0%"), h("div", { className: "wy-chips", title: "Source ages when recorded" }, chip, chip)),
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

function Evidence({ link, run }: { link: LinkEvidence; run: AgentRunRecord }) {
  const { settings } = useSettings();
  const at = new Date(run.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return <details className="wy-evidence" data-testid="s10-why-evidence">
    <summary className="os-t-label">How this run was matched</summary>
    <div className="wy-facts os-t-caption">
      <p>Two RPC providers agree on the finalized creation. The agent key, run ID and vault instructions match this proposal.</p>
      <dl>
        <div><dt>Recorded</dt><dd>{at}</dd></div>
        <div><dt>Choice</dt><dd>{run.chosen?.by === "model" ? "Model" : "Rule"}</dd></div>
        <div><dt>Run ID</dt><dd>{run.runId}</dd></div>
        <div><dt>Agent key</dt><dd className="os-t-mono-small">{link.creator}</dd></div>
        <div><dt>Creation slot</dt><dd>{link.slot.toLocaleString()}</dd></div>
      </dl>
      <p>The service reports the rule, reasoning and projected effect. Source ages reflect when the agent read them.</p>
      <a className="wy-link os-t-label" href={explorerUrl(settings, "tx", link.signature)} target="_blank" rel="noreferrer noopener">
        View creation transaction <Glyph name="external" /><span className="os-sr">{WORDS.opensNewTab}</span>
      </a>
    </div>
  </details>;
}

function LiveWhy({ proposal }: DetailPanelInput) {
  const { view, session, retry } = useExplanation(proposal);
  if (view.kind === "absent" || view.kind === "checking") return null;
  if (view.kind === "ready") {
    const model = buildWhy(view.run);
    if (model) return <Body run={view.run} model={model} now={Date.now()} proof={view.proof} />;
  }
  const locked = view.kind === "signIn";
  const connect = locked && session.state === "disconnected";
  const unsupported = locked && session.state === "unsupported";
  const signIn = locked && !connect && !unsupported;
  const canRetry = view.kind === "unavailable" || view.kind === "unverified" || view.kind === "membership";
  const message = view.kind === "offline" ? "Member records need a configured mainnet service."
    : view.kind === "membership" ? "Membership couldn’t be confirmed. Check the connected wallet."
    : view.kind === "unverified" ? "No agent run could be verified for this proposal."
    : view.kind === "unavailable" ? "The proposal record is unavailable right now."
    : connect ? "Connect a member wallet to check for a recorded explanation."
    : unsupported ? "This wallet doesn’t support member sign-in."
    : signIn ? "Sign in to see why the agent proposed this change."
    : "No reasoning was recorded for this proposal.";
  return <section className="wy" aria-labelledby="wy-access">
    <WhyStyles />
    <SectionHead title={WORDS.title} id="wy-access" />
    <div className="os-card wy-card wy-access" data-testid="s10-why-access" data-state={view.kind}>
      <p role="status" className="os-t-body">{message}</p>
      {connect && <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={() => {
        document.querySelector<HTMLButtonElement>('[data-testid="identity-button"]')?.click();
      }}>Connect wallet</button>}
      {signIn && <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={session.requestSignIn}
        disabled={session.state !== "idle"} data-testid="s10-why-sign-in">Sign in to read</button>}
      {canRetry && <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={retry}
        data-testid="s10-why-retry">{WORDS.tryAgain}</button>}
    </div>
  </section>;
}

/** Only an explicitly installed local reader can opt into fixture mode. The server cannot select it. */
function FixtureWhy({ proposal, run: given }: DetailPanelInput<AgentRunRecord>): ReactElement | null {
  const runId = runIdOf(proposal.memo);
  const squad = useSquadron({ multisig: proposal.multisig });
  const creator = squad.data?.members.find(member => member.key === proposal.creator);
  const known = !!(runId && creator?.kind === "agent" && creator.initiate && !creator.vote && !creator.execute);
  const query = useAgentRun({ multisig: proposal.multisig, runId: runId ?? "" }, { enabled: known && !given });
  if (!known) return null;
  const run = given ?? query.data;
  if (!run) {
    if (query.isError) return <Failed retry={() => void query.refetch()} />;
    if (query.isPending && query.fetchStatus !== "idle") return <Skeleton />;
    return null;
  }
  if (run.runId !== runId || run.multisig !== proposal.multisig || run.status !== "proposed" || run.proposal?.index !== proposal.index) return null;
  const model = buildWhy(run);
  return model ? <Body run={run} model={model} now={Date.now()} /> : null;
}

export default function WhyPanel(input: DetailPanelInput<AgentRunRecord>): ReactElement | null {
  const local = useHasRunReader();
  if (input.proposal.kind !== "vault") return null;
  return local ? <FixtureWhy {...input} /> : <LiveWhy proposal={input.proposal} />;
}
