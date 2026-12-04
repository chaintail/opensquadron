/**
 * @opensquadron/venue-phoenix: Phoenix venue: market reads and order builders behind an instruction converter.
 *
 * Each area under src/<area>/ is owned by one task and exports its public names from its own index.
 * Other packages import this package by name, never by deep path.
 */
export * from "./read/index.ts";
export * from "./write/index.ts";
