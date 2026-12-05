/**
 * @opensquadron/contracts / core (contracts-v1, with the v1.1, v1.2, v1.3, v1.4 and v1.5 changes of `README.md`)
 *
 * TypeScript types of PLAN section 4.2 with their zod schemas, the detail-panel registry, the wording key
 * list, the data-hook names, the compile argument schemas and the bodies of the core HTTP API.
 * JSON Schema lives in `schema/core/`, the OpenAPI document in `openapi.yaml`, fixtures in `fixtures/core/`.
 */
export * from "./base.ts";
export * from "./decode.ts";
export * from "./squads.ts";
export * from "./rpc.ts";
export * from "./venues.ts";
export * from "./builders.ts";
export * from "./market.ts";
export * from "./panels.ts";
export * from "./wording.ts";
export * from "./api.ts";
export * from "./hooks.ts";
export * from "./registry.ts";
export * from "./txcheck.ts";
export * from "./briefing.ts";
export * from "./clients.ts";
