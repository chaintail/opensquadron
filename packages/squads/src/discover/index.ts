/**
 * @opensquadron/squads / discover
 *
 * Squadron discovery by member key: a signature-history scan and bounded member-offset queries
 * behind `discoverSquadrons`. Order and limits come from the G-D1 result (proof/gates/d1.json);
 * results are cached per wallet. Import by address, QR and link do not depend on this area.
 */
export { discoverSquadrons, discoverMemberPage, createDiscoveryCache, clearDiscoveryCache, DiscoveryError } from './discover.ts';
export type { MemberDiscoveryPage, MemberPageOptions, MemberQueryWindow } from './discover.ts';
export type { DiscoveryHistory, DiscoveredSquadron, DiscoveryAttempt, DiscoveryResult, DiscoveryDeps, DiscoverOptions, DiscoveryCache } from './discover.ts';
export { discoveryPlan, DEFAULT_ORDER, DEFAULT_LIMITS, DISCOVERY_METHODS } from './gate.ts';
export type { DiscoveryMethod, DiscoveryLimits, DiscoveryPlan } from './gate.ts';
export { memberOffset, firstMemberOffset, memberFilters, MEMBER_SIZE } from './layout.ts';
export type { RentCollectorLayout } from './layout.ts';
