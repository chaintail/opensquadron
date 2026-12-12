import { canonicalJson, DraftCardSchema, DraftRequestSchema, SubmitProposalInputSchema } from "@opensquadron/contracts/agentic";
import type { DraftCard, DraftMeta, DraftRequest, McpPrincipal, SubmitProposalInput } from "@opensquadron/contracts/agentic";
import { McpAuthError } from "./access.ts";
import { AuthStore, digest, secret } from "./store.ts";

const refused = () => new McpAuthError(403, "invalid_confirmation", "This confirmation is invalid or has expired. Review a new draft.");

// Keep the wire principal unchanged. A different connection of the same wallet
// must obtain its own confirmation, including after disconnect and reconnect.
const grantMode = (principal: McpPrincipal, scope?: string) => scope ? principal.mode + "/" + scope : principal.mode;

export class ConfirmCodeStore {
  private store: AuthStore;
  private ttlMs: number;
  constructor(store: AuthStore, ttlMs = 300_000) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300_000) throw new Error("Confirmation lifetime must be at most five minutes.");
    this.store = store; this.ttlMs = ttlMs;
  }

  /** Always construct the entire response here: raw codes have exactly one output location. */
  draftResult(principal: McpPrincipal, input: DraftCard, scope?: string): {
    content: { type: "text"; text: string }[]; structuredContent: DraftCard; _meta: DraftMeta;
  } {
    if (!principal.scopes.includes("read")) throw new McpAuthError(403, "insufficient_scope", "Read permission is required to prepare a draft.");
    const card = DraftCardSchema.parse(input);
    if (card.multisig !== card.request.args.multisig || card.expiresAt <= this.store.now()) throw refused();
    const request = canonicalJson(DraftRequestSchema.parse(card.request));
    const code = secret();
    const expiresAt = Math.min(card.expiresAt, this.store.now() + this.ttlMs);
    // The public id is replaced rather than trusting ids chosen outside the confirmation store.
    const draftId = secret();
    const visible = { ...card, draftId, expiresAt };
    this.store.prune();
    this.store.db.prepare("INSERT INTO mcp_confirm (id, code_hash, principal, mode, multisig, request, request_hash, expires_at, submit_with) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      draftId, digest(code), principal.key, grantMode(principal, scope), card.multisig, request, digest(request), expiresAt, card.submitWith,
    );
    return {
      content: [{ type: "text", text: "Review this draft and hold to confirm in the card." }],
      structuredContent: visible,
      _meta: { "opensquadron/confirmCode": code, "opensquadron/draftId": draftId, "opensquadron/expiresAt": expiresAt },
    };
  }

  /** Call only after assertAccess(..., 'write'); deletion is atomic, before any asynchronous submission. */
  consume(principal: McpPrincipal, input: SubmitProposalInput, scope?: string): DraftRequest {
    return this.consumeDetails(principal, input, scope).request;
  }

  consumeDetails(principal: McpPrincipal, input: SubmitProposalInput, scope?: string) {
    const parsed = SubmitProposalInputSchema.safeParse(input);
    if (!parsed.success || !principal.scopes.includes("write")) throw refused();
    const { draftId, confirmCode, multisig } = parsed.data;
    const row = this.store.db.prepare(`DELETE FROM mcp_confirm
      WHERE id = ? AND code_hash = ? AND principal = ? AND mode = ? AND multisig = ? AND expires_at > ?
      RETURNING request, request_hash, expires_at, submit_with`).get(draftId, digest(confirmCode), principal.key, grantMode(principal, scope), multisig, this.store.now());
    if (!row || digest(row.request as string) !== row.request_hash) throw refused();
    try {
      const request = DraftRequestSchema.parse(JSON.parse(row.request as string));
      return { request, expiresAt: Number(row.expires_at), useAgent: row.submit_with === "agent" };
    }
    catch { throw refused(); }
  }
}
