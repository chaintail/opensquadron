/**
 * @opensquadron/mcp / cards: server-only exports. The templates read the token stylesheet and the fonts from disk
 * when first asked for, then keep the result.
 */
import { CARD_IDS, CARD_TEMPLATES, CARD_TEMPLATE_MIME } from "@opensquadron/contracts/agentic";
import type { CardData, CardId } from "@opensquadron/contracts/agentic";
import { buildTemplate } from "./template.ts";
import type { Template } from "./template.ts";

export { CARD_FONT_MAX_BYTES, CARD_MAX_BYTES, CARD_REST_MAX_BYTES, buildTemplate, pruneTokens, usedFaces } from "./template.ts";
export type { Template } from "./template.ts";

const cache = new Map<CardId, Template>();

/** The template of a card and its size parts. Built once per process. */
export function cardTemplateInfo(id: CardId): Template {
  let t = cache.get(id);
  if (!t) {
    t = buildTemplate(id);
    cache.set(id, t);
  }
  return t;
}

/** The self-contained HTML of a card. */
export function cardTemplate(id: CardId): string {
  return cardTemplateInfo(id).html;
}

/** What the MCP host registers for each card: a resource at the contract's `ui://` address. */
export interface CardResource {
  uri: string;
  name: string;
  mimeType: typeof CARD_TEMPLATE_MIME;
  text: string;
  _meta: Record<string, unknown>;
}

const NAMES: Record<CardId, string> = { treasury: "Treasury card", proposal: "Proposal card", risk: "Risk card", draft: "Draft card" };

/** The four card resources. The widget policy lists no domain: a card makes no outside request. */
export function cardResources(): CardResource[] {
  return CARD_IDS.map((id) => ({
    uri: CARD_TEMPLATES[id],
    name: NAMES[id],
    mimeType: CARD_TEMPLATE_MIME,
    text: cardTemplate(id),
    _meta: { "openai/widgetPrefersBorder": false, "openai/widgetCSP": { connect_domains: [], resource_domains: [] } },
  }));
}

/** What the fixture renderer puts where the host would: the tool result, its `_meta`, the theme and the clock. */
export interface FixtureHost {
  now: number;
  theme?: "light" | "dark";
  meta?: Record<string, unknown>;
  widgetState?: unknown;
}

/**
 * A card template with a stand-in host in front of it, so a browser shows the card exactly as the host would
 * after a tool call. Used by the fixture renderer and its tests; never served.
 */
export function fixtureCardHtml(data: CardData, host: FixtureHost): string {
  const html = cardTemplate(data.kind);
  const openai = { toolOutput: data, toolResponseMetadata: host.meta ?? null, widgetState: host.widgetState ?? null, theme: host.theme ?? "light" };
  const json = JSON.stringify({ openai, now: host.now }).replace(/</g, "\\u003c");
  const stand = `<script>(function(){var h=${json};window.openai=h.openai;var real=Date.now;var off=h.now-real.call(Date);Date.now=function(){return real.call(Date)+off;};})();</script>`;
  const marker = '<div id="card"></div>';
  if (!html.includes(marker)) throw new Error("template has no card root");
  return html.replace(marker, `${marker}\n${stand}`);
}
