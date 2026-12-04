/**
 * @opensquadron/contracts: Shared contracts: core and agentic types, JSON Schema, fixtures, OpenAPI and the MCP tool contract.
 *
 * Each area under src/<area>/ is owned by one task and exports its public names from its own index.
 * Other packages import this package by name, never by deep path.
 */
export * from "./core/index.ts";
// The detail-panel registry, named explicitly so it is visible from the package root to every bundler.
export { DETAIL_PANEL_FOLDERS, DETAIL_PANEL_ORDER, DetailPanelIdSchema, DetailPanelInputSchema, orderPanels } from "./core/panels.ts";
export type { DetailPanelId, DetailPanelInput } from "./core/panels.ts";
