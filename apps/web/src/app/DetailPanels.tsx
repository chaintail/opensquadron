/**
 * Renders the detail panels that exist under `src/panels/<DetailPanelId>/panel.tsx`, in the order
 * given. The proposal detail passes `DETAIL_PANEL_ORDER` and its `DetailPanelInput` from
 * `@opensquadron/contracts`; a panel decides for itself whether it has data to show.
 */
import type { ComponentType } from "react";
import { panels } from "./discover.ts";
import { orderedPanels } from "./registry.ts";

export function DetailPanels<P extends object>({ order, input }: { order: readonly string[]; input: P }) {
  const list = orderedPanels(panels as ReadonlyMap<string, ComponentType<P>>, order);
  return (
    <>
      {list.map(({ id, Panel }) => (
        <section key={id} data-panel={id}>
          <Panel {...input} />
        </section>
      ))}
    </>
  );
}

/** Ids of the panels present in this build. */
export function panelIds(): string[] {
  return [...panels.keys()];
}
