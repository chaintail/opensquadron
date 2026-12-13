import { VENUE_IDS, VenueIdSchema, VenueStatusSchema } from '@opensquadron/contracts';
import type { Address, Ctx, PerpPosition, PerpsVenue, VenueId, VenueStatus } from '@opensquadron/contracts';
import { gateReasons } from './gates.ts';
import type { ReadGateFile } from './gates.ts';

/** Optional read metadata, independent of the frozen venue transaction contract. */
export interface RegisteredVenue extends PerpsVenue {
  positionsWithEvidence?(c: Ctx, vault: Address): Promise<{
    positions: PerpPosition[];
    observedAt: number;
    sourceAt?: number;
  }>;
}

function wrapVenue(venue: RegisteredVenue, read: ReadGateFile): RegisteredVenue {
  // Explicit forwarding preserves class receivers and optional methods without copying adapter state.
  return Object.freeze({
    id: venue.id,
    capabilities: venue.capabilities,
    ...(venue.onboarding ? { onboarding: venue.onboarding } : {}),
    async status(c: Ctx, vault?: Address): Promise<VenueStatus> {
      const [runtime, gate] = await Promise.all([
        venue.status(c, vault).then((status) => VenueStatusSchema.parse(status)),
        gateReasons(venue.id, read),
      ]);
      const reasons = [...runtime.reasons, ...gate];
      if (!runtime.ok) reasons.push('Venue health checks failed');
      if (!runtime.closePath) reasons.push('No close path is available');
      const onboarded = !venue.capabilities.needsOnboarding || runtime.onboarded === true;
      if (!onboarded) reasons.push('Vault onboarding is required');
      if (!runtime.tradable && runtime.reasons.length === 0) reasons.push('Venue is read-only');
      return {
        ...runtime,
        tradable: runtime.tradable && runtime.ok && runtime.closePath && onboarded && gate.length === 0,
        reasons: [...new Set(reasons)],
      };
    },
    markets: (c) => venue.markets(c),
    quote: (c, r) => venue.quote(c, r),
    positions: (c, vault) => venue.positions(c, vault),
    ...(venue.positionsWithEvidence ? {
      positionsWithEvidence: (c: Ctx, vault: Address) => venue.positionsWithEvidence!(c, vault),
    } : {}),
    buildOpen: (c, q, e) => venue.buildOpen(c, q, e),
    buildClose: (c, p, fraction, slippage, e) => venue.buildClose(c, p, fraction, slippage, e),
    ...(venue.buildCollateral ? {
      buildCollateral: ((...args) => venue.buildCollateral!(...args)) as NonNullable<PerpsVenue['buildCollateral']>,
    } : {}),
    ...(venue.buildExit ? {
      buildExit: ((...args) => venue.buildExit!(...args)) as NonNullable<PerpsVenue['buildExit']>,
    } : {}),
    buildOuterPrelude: (c, t) => venue.buildOuterPrelude(c, t),
    ...(venue.captureSettlementBaseline ? {
      captureSettlementBaseline: ((...args) => venue.captureSettlementBaseline!(...args)) as NonNullable<PerpsVenue['captureSettlementBaseline']>,
    } : {}),
    settlement: (...args) => venue.settlement(...args),
    decode: (ix) => venue.decode(ix),
    explainError: (code) => venue.explainError(code),
  } satisfies PerpsVenue);
}

/** Only complete adapters are registered. All three known ids remain discoverable. */
export function createVenueRegistry(options: { venues: readonly RegisteredVenue[]; readGateFile: ReadGateFile }) {
  const adapters = new Map<VenueId, RegisteredVenue>();
  for (const venue of options.venues) {
    VenueIdSchema.parse(venue.id);
    if (adapters.has(venue.id)) throw new Error(`Duplicate venue: ${venue.id}`);
    adapters.set(venue.id, wrapVenue(venue, options.readGateFile));
  }
  const ids = Object.freeze([...VENUE_IDS]);
  return Object.freeze({
    ids,
    get(id: VenueId): RegisteredVenue | undefined {
      return adapters.get(VenueIdSchema.parse(id));
    },
    list(): RegisteredVenue[] {
      return ids.flatMap((id) => adapters.has(id) ? [adapters.get(id)!] : []);
    },
    async status(c: Ctx, id: VenueId, vault?: Address): Promise<VenueStatus> {
      VenueIdSchema.parse(id);
      const venue = adapters.get(id);
      if (venue) return venue.status(c, vault);
      return {
        ok: false, tradable: false, closePath: false, pins: {},
        reasons: [`${id}: venue adapter is not registered`],
      };
    },
  });
}
