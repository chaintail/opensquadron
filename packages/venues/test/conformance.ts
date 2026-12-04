import assert from 'node:assert/strict';
import {
  DecodedActionSchema, InnerPlanSchema, OuterPreludeSchema, PerpMarketSchema,
  PerpPositionSchema, PerpQuoteSchema, SettlementSchema, SIM_REASONS,
  VenueCapabilitiesSchema, VenueStatusSchema,
} from '@opensquadron/contracts';
import type {
  Address, BuildEnv, Ctx, DecodedAction, HedgeRequest, InnerPlan, Ix,
  PerpsVenue, Sig, SimReason,
} from '@opensquadron/contracts';

export interface ConformanceInput {
  ctx: Ctx;
  vault: Address;
  env: BuildEnv;
  request: HedgeRequest;
  executeSig: Sig;
  foreignInstruction: Ix;
  errors: readonly { code: number; reason: SimReason | null }[];
}

/** Shared offline contract checks: use a fresh, deterministic adapter and its own recorded state. */
export async function assertVenueConformance(venue: PerpsVenue, input: ConformanceInput): Promise<void> {
  const { ctx, vault, env, request } = input;
  VenueCapabilitiesSchema.parse(venue.capabilities);
  assert(venue.capabilities.symbols.includes(request.symbol), 'request symbol is supported');
  const status = VenueStatusSchema.parse(await venue.status(ctx, vault));
  if (status.tradable) {
    assert(status.ok && status.closePath, 'tradable requires healthy venue and close path');
    if (venue.capabilities.needsOnboarding) assert.equal(status.onboarded, true);
  }
  if (!status.tradable) assert(status.reasons.length > 0, 'read-only status explains why');
  if (venue.capabilities.needsOnboarding) assert(venue.onboarding, 'onboarding capability has an implementation');

  const markets = await venue.markets(ctx);
  assert(markets.length > 0, 'recorded state contains a market');
  for (const market of markets) {
    PerpMarketSchema.parse(market);
    assert.equal(market.venue, venue.id, 'market venue');
    assert(venue.capabilities.symbols.includes(market.symbol), 'market symbol is supported');
    assert(market.mark.endpoint, 'mark identifies its endpoint');
    assert(market.carryAprPct.endpoint, 'carry identifies its endpoint');
  }
  const quote = PerpQuoteSchema.parse(await venue.quote(ctx, request));
  assert.equal(quote.venue, venue.id, 'quote venue');
  assert.deepEqual(quote.request, request, 'quote preserves the requested amounts');

  const positions = await venue.positions(ctx, vault);
  assert(positions.length > 0, 'recorded state contains a position');
  for (const position of positions) {
    PerpPositionSchema.parse(position);
    assert.equal(position.venue, venue.id, 'position venue');
    assert.equal(position.owner, vault, 'position owner is the requested vault');
  }
  const position = positions[0]!;
  const checkPlan = (label: string, raw: InnerPlan): InnerPlan => {
    const plan = InnerPlanSchema.parse(raw);
    assert.equal(plan.vaultIndex, env.vaultIndex, `${label}: vault index`);
    assert(plan.ephemeralSigners <= env.ephemeralSigners.length, `${label}: available ephemeral signers`);
    assert(plan.instructions.length > 0, `${label}: frozen instructions are present`);
    const decoded: DecodedAction[] = [];
    for (const ix of plan.instructions) {
      const action = venue.decode(ix);
      if (action !== null) decoded.push(DecodedActionSchema.parse(action));
    }
    assert.deepEqual(decoded, plan.actions, `${label}: builder actions equal decoded frozen instructions`);
    assert(plan.actions.length > 0, `${label}: actions are present`);
    return plan;
  };
  const open = checkPlan('open', await venue.buildOpen(ctx, quote, env));
  const close = checkPlan('close', await venue.buildClose(ctx, position, '1', request.maxSlippageBps, env));
  for (const [plan, kind] of [[open, 'perp.open'], [close, 'perp.close']] as const) {
    assert(plan.actions.some((action) => action.kind === kind), `${kind}: expected action`);
    for (const action of plan.actions) {
      if (action.kind === 'perp.open' || action.kind === 'perp.close') {
        assert.equal(action.venue, venue.id);
        assert.equal(action.settle, venue.capabilities.settle);
      }
    }
  }
  if (venue.buildCollateral) {
    for (const direction of ['deposit', 'withdraw'] as const) {
      checkPlan(direction, await venue.buildCollateral(ctx, position, direction, '1', env));
    }
  }
  if (venue.buildExit) checkPlan('exit', await venue.buildExit(ctx, vault, env));

  const ref = { multisig: env.multisig, transactionIndex: env.transactionIndex, actions: open.actions };
  const frozen = JSON.stringify(open);
  const prelude = OuterPreludeSchema.parse(await venue.buildOuterPrelude(ctx, ref));
  assert.equal(JSON.stringify(open), frozen, 'execute prelude does not mutate the frozen plan');
  if (venue.capabilities.settle === 'keeper') {
    assert.deepEqual(prelude.instructions, [], 'keeper venue has no outer prelude instructions');
    assert.deepEqual(prelude.lookupTables, [], 'keeper venue has no outer prelude lookup tables');
  }
  SettlementSchema.parse(await venue.settlement(ctx, ref, input.executeSig));
  assert.equal(venue.decode(input.foreignInstruction), null, 'foreign program is not decoded');
  for (const dataB64 of ['', 'AA==', '////', 'not base64', 'A'.repeat(256)]) {
    // Both unsupported programs and corrupt payloads for this venue must be safe to inspect.
    for (const ix of [input.foreignInstruction, open.instructions[0]!]) {
      const action = venue.decode({ ...ix, dataB64 });
      if (action !== null) DecodedActionSchema.parse(action);
    }
  }
  for (const { code, reason } of input.errors) {
    assert.equal(venue.explainError(code), reason, `error ${code}`);
    if (reason !== null) assert(SIM_REASONS.includes(reason));
  }
}
