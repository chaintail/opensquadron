import { Router } from "express";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema, FindingSchema, SquadronSnapshotSchema } from "@opensquadron/contracts";
import type { Finding, SimulationCheck } from "@opensquadron/contracts";
import { HttpError } from "../../core/errors.ts";
import { proposalFindings } from "./compute.ts";
import type { IntelMarket, IntelTokenClients } from "./compute.ts";
import { readIntelTreasury, UnsupportedProposal } from "./source.ts";
import type { IntelSource } from "./source.ts";

/** A price older than this, by its own time, is stale for the intelligence checks. */
export const MAX_AGE_MS = 120_000;

export interface IntelRouterDeps {
  source: IntelSource;
  market: IntelMarket;
  tokens?: IntelTokenClients;
  now?: () => number;
  maxAgeMs?: number;
}

/**
 * Released phone apps refuse a whole answer that holds a source name they do not know, and DexScreener is
 * newer than they are. Its name travels in the inputs instead of the sources.
 */
function namePoolSource(finding: Finding): Finding {
  const sources = finding.sources.filter((s) => s.source !== "dexscreener");
  return sources.length === finding.sources.length ? finding : { ...finding, inputs: { ...finding.inputs, poolSource: "DexScreener" }, sources };
}

const INDEX = /^(0|[1-9][0-9]{0,19})$/;

function single(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new HttpError(400, "INVALID_REQUEST", "Query values must be single strings.");
  return value;
}

/**
 * `GET /squadrons/:multisig/proposals/:index/intel` answers `Finding[]` for one proposal. A projection of
 * chain reads and market readings; it never decides what a signature authorises.
 * Query: `scope` (innerAsVault, the default, or execute) and `toleranceBps` (whole basis points, default 50).
 */
export function createIntelRouter(deps: IntelRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  const maxAgeMs = deps.maxAgeMs ?? MAX_AGE_MS;

  router.get("/squadrons/:multisig/proposals/:index/intel", async (req, res) => {
    const multisig = AddressSchema.safeParse(req.params.multisig);
    if (!multisig.success) throw new HttpError(400, "INVALID_MULTISIG", "Enter a valid multisig address.");
    try { new PublicKey(multisig.data); } catch { throw new HttpError(400, "INVALID_MULTISIG", "Enter a valid multisig address."); }
    const index = req.params.index;
    if (typeof index !== "string" || !INDEX.test(index)) throw new HttpError(400, "INVALID_INDEX", "Enter a valid proposal index.");
    const scopeText = single(req.query.scope) ?? "innerAsVault";
    if (scopeText !== "innerAsVault" && scopeText !== "execute") throw new HttpError(400, "INVALID_SCOPE", "Scope is innerAsVault or execute.");
    const scope: SimulationCheck["scope"] = scopeText;
    const toleranceText = single(req.query.toleranceBps);
    let toleranceBps: number | undefined;
    if (toleranceText !== undefined) {
      if (!/^[0-9]{1,5}$/.test(toleranceText) || Number(toleranceText) > 10_000) throw new HttpError(400, "INVALID_TOLERANCE", "Tolerance is a whole number of basis points from 0 to 10000.");
      toleranceBps = Number(toleranceText);
    }

    try {
      const at = now();
      const snapshot = SquadronSnapshotSchema.parse(await deps.source.snapshot(multisig.data));
      if (snapshot.multisig !== multisig.data) throw new Error("Multisig response mismatch");
      const proposal = await deps.source.proposal(snapshot, index);
      if (!proposal) throw new HttpError(404, "PROPOSAL_NOT_FOUND", "This squadron has no proposal at that index.");
      if (proposal.multisig !== snapshot.multisig || proposal.index !== index) throw new Error("Proposal response mismatch");
      const [history, treasury] = await Promise.all([
        deps.source.history(snapshot),
        readIntelTreasury(deps.source, snapshot, at, now).catch(() => undefined),
      ]);
      const findings = await proposalFindings({
        snapshot, proposal, treasury, market: deps.market, now: at, clock: now, maxAgeMs, scope,
        ...(deps.tokens ? { tokens: deps.tokens } : {}),
        ...(toleranceBps === undefined ? {} : { toleranceBps }),
        history: { value: history.proposals, source: "chain", observedAt: at, slot: snapshot.slot, stale: history.unreadable > 0 },
      });
      res.json(FindingSchema.array().parse(findings.map(namePoolSource)));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof UnsupportedProposal) throw new HttpError(422, "UNSUPPORTED_PROPOSAL", "This kind of proposal is not read by the intelligence route.");
      // Upstream errors can carry credentials or account data. Keep the public envelope bounded.
      throw new HttpError(503, "INTEL_UNAVAILABLE", "The proposal could not be read completely. Try again shortly.");
    }
  });
  return router;
}
