/**
 * @opensquadron/decode: Decoders from inner messages to decoded actions and flags, simulation tags and the wording table.
 *
 * Each area under src/<area>/ is owned by one task and exports its public names from its own index.
 * Other packages import this package by name, never by deep path.
 */
export * from "./core/index.ts";
export * from "./config/index.ts";
export * from "./simulate/index.ts";
export * from "./words/index.ts";
