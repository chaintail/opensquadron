/**
 * @opensquadron/mcp / cards: the four ChatGPT cards as trees of plain nodes, for tests and for any reader of a tool
 * result that wants the card's words and numbers without a browser. The self-contained HTML templates are in `./server`.
 */
export { DRAFT_IDLE, cardView } from "./client/views.ts";
export type { CardEnv, DraftUi } from "./client/views.ts";
export { textOf } from "./client/vnode.ts";
export type { VNode } from "./client/vnode.ts";
