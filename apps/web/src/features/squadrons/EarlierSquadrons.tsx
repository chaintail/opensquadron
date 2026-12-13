import { useMemo, useState, useSyncExternalStore } from "react";
import { Button, Glyph, Sheet } from "@opensquadron/ui-web";
import { loadSettings } from "../../app/SettingsProvider.tsx";
import { Chevron, Line, List } from "../connect/bridge/ui.tsx";
import { Preview } from "./AddSheet.tsx";
import { LEGACY_BOOK_KEY } from "./book.ts";
import { earlierSquadrons, eligibleEarlier, copyEarlier, type EarlierSquadron } from "./earlier.ts";
import { useBook } from "./useBook.ts";

function readEarlier() {
  try { return window.localStorage.getItem(LEGACY_BOOK_KEY); }
  catch { return null; }
}

function subscribe(refresh: () => void) {
  const changed = (event: StorageEvent) => {
    if (event.key === LEGACY_BOOK_KEY || event.key === null) refresh();
  };
  window.addEventListener("storage", changed);
  window.addEventListener("pageshow", refresh);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener("pageshow", refresh);
  };
}

/** Earlier device lists may mix networks. Show only an invitation until the
 * owner opens the list, and only fetch the one address they choose to check. */
export function EarlierSquadrons() {
  const { book, change, network, persistent } = useBook();
  const target = network === "mainnet-beta" ? "Mainnet" : "Devnet";
  const source = useSyncExternalStore(subscribe, readEarlier, () => null);
  const earlier = useMemo(() => earlierSquadrons(source), [source]);
  const options = useMemo(() => earlier.filter(e => eligibleEarlier(book, e.multisig)), [earlier, book]);
  const [open, setOpen] = useState(false);
  const [selected, choose] = useState<EarlierSquadron | null>(null);
  const [notice, setNotice] = useState("");
  const title = selected ? `Check on ${target}` : "Earlier squadrons";
  const close = () => { setOpen(false); choose(null); setNotice(""); };
  const conflict = () => { choose(null); setNotice("The list changed. Review the address again."); };
  const save = () => {
    if (!selected || !options.includes(selected) || readEarlier() !== source || loadSettings().network !== network) {
      conflict();
      return;
    }
    let copied = false;
    change(current => {
      const next = copyEarlier(current, selected);
      copied = next !== current;
      return next;
    });
    if (!copied) return conflict();
    choose(null);
    setNotice(selected.archived ? `Copied to the ${target} archive.` : `Added to ${target}.`);
  };
  if (!open && !options.length) return null;
  return (
    <>
      <List label="Earlier squadrons">
        <li>
          <button type="button" className="ob-row ob-row--roster" onClick={() => setOpen(true)} data-testid="s03-earlier">
            <span className="ob-row__main">
              <strong className="os-t-label">Review earlier squadrons</strong>
              <span className="os-t-body-small os-muted">Choose which addresses to copy to {target}.</span>
            </span>
            <Chevron />
          </button>
        </li>
      </List>
      <Sheet open={open} onClose={close} label={title} title={title} testId="s03-earlier-sheet">
        {open && <div className="ob-sheet">
          {selected ? <>
            {options.includes(selected) ? (
              <Preview multisig={selected.multisig} name={selected.name} listed={false} onAdd={save} proposal={undefined} onClose={close}
                save={{ label: `Copy to ${target}`, detail: selected.archived
                  ? "This squadron will stay archived. The original list stays on this device."
                  : "Check the address and approvals. The original list stays on this device." }} />
            ) : <Line tone="review" live>The list changed. Choose an address again.</Line>}
            <Button tone="quiet" onClick={() => choose(null)}><Glyph name="back" /> Earlier squadrons</Button>
          </> : <>
            {notice && <Line live testId="s03-copy-result">{notice}{!persistent ? " Changes last until reload." : ""}</Line>}
            {options.length > 0 && <>
              <Line>These addresses were saved without a network. Choose one to check on {target} before copying it.</Line>
              <List label="Choose an earlier address">
                {options.map(entry => (
                  <li key={entry.multisig}>
                    <button type="button" className="ob-row ob-row--roster" data-testid={`s03-check-${entry.multisig}`}
                      onClick={() => { setNotice(""); choose(entry); }}>
                      <span className="ob-row__main">
                        {entry.name && <bdi className="os-t-label s03-address">{entry.name}</bdi>}
                        <bdi className="os-t-mono-small s03-address" dir="ltr">{entry.multisig}</bdi>
                        {entry.archived && <span className="os-t-caption os-muted">Archived</span>}
                      </span>
                      <Chevron />
                    </button>
                  </li>
                ))}
              </List>
            </>}
            <Button tone="quiet" onClick={close}>Done</Button>
          </>}
        </div>}
      </Sheet>
    </>
  );
}
