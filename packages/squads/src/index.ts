/**
 * @opensquadron/squads: Squads v4 reads, proposal builders, config, health, discovery, creation and closing.
 *
 * Each area under src/<area>/ is owned by one task and exports its public names from its own index.
 * Other packages import this package by name, never by deep path.
 */
export * from "./read/index.ts";
export * from "./write/index.ts";
export * from "./config/index.ts";
export * from "./health/index.ts";
export * from "./discover/index.ts";
export * from "./create/index.ts";
export * from "./close/index.ts";
