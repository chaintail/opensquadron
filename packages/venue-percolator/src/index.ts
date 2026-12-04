/**
 * @opensquadron/venue-percolator: Percolator venue: portfolio reads and builders over the vendored percolator-cli code.
 *
 * Each area under src/<area>/ is owned by one task and exports its public names from its own index.
 * Other packages import this package by name, never by deep path.
 */
export * from "./read/index.ts";
export * from "./write/index.ts";
