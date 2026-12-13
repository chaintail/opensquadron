/**
 * @opensquadron/venues: PerpsVenue registry and conformance tests.
 *
 * Other packages import this package by name, never by deep path.
 */
export { createVenueRegistry, type RegisteredVenue } from './registry.ts';
export { VENUE_GATES } from './gates.ts';
export type { ReadGateFile } from './gates.ts';
