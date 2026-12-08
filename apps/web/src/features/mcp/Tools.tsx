/** The tool list by scope: Read, Draft, Submit. On a phone every group after the first starts folded. */
import { useId, useState, useSyncExternalStore } from "react";
import { Glyph, ToneTag } from "@opensquadron/ui-web";
import { toolGroups } from "./model.ts";
import type { ToolGroup } from "./model.ts";

const PHONE = "(max-width: 1099.98px)";

/** True below the width where the desktop rail starts. */
function usePhone(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const q = window.matchMedia(PHONE);
      q.addEventListener("change", notify);
      return () => q.removeEventListener("change", notify);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

function Group({ group, phone, open, onToggle }: { group: ToolGroup; phone: boolean; open: boolean; onToggle: () => void }) {
  const listId = useId();
  const folded = phone && !open;
  const head = (
    <>
      <span className="os-t-placard">{group.title}</span>
      <span className="os-t-mono-small s27-count" data-testid={`s27-tools-${group.id}-count`}>{group.rows.length}</span>
      {group.caption ? <span className="os-t-caption s27-caption">{group.caption}</span> : null}
    </>
  );
  return (
    <section className="s27-tools__group" data-testid={`s27-tools-${group.id}`}>
      {phone ? (
        <button type="button" className="s27-tools__head s27-tools__head--button" aria-expanded={open} aria-controls={listId} aria-label={`${group.title} ${group.rows.length}`} onClick={onToggle} data-testid={`s27-tools-${group.id}-toggle`}>
          <Glyph name="right" />
          {head}
        </button>
      ) : (
        <h3 className="s27-tools__head">{head}</h3>
      )}
      <ul id={listId} className="s27-tools__list" hidden={folded}>
        {group.rows.map((row) => (
          <li key={row.name} className="s27-tool" data-testid={`s27-tool-${row.name}`}>
            <div className="s27-tool__line">
              <span className="os-t-mono s27-tool__name">{row.name}</span>
              <span className="os-t-body s27-tool__word">{row.word}</span>
            </div>
            {row.modelCallable ? null : (
              <div className="s27-tool__notes os-t-caption">
                <span>Press and hold in the card</span>
                <span>Needs an active agent</span>
                <ToneTag tone="stop" testId="s27-tool-submit_proposal-blocked">Model cannot call</ToneTag>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Tools() {
  const phone = usePhone();
  const groups = toolGroups();
  const [open, setOpen] = useState<Record<string, boolean>>({ read: true });
  return (
    <div className="os-card s27-tools" data-testid="s27-tools">
      {groups.map((g) => (
        <Group key={g.id} group={g} phone={phone} open={open[g.id] === true} onToggle={() => setOpen((o) => ({ ...o, [g.id]: !o[g.id] }))} />
      ))}
    </div>
  );
}
