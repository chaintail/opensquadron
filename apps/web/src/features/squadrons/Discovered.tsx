/** "Squadrons for this key": the same rows as S03, to open from the connect screen. */
import { Button } from "@opensquadron/ui-web";
import { useSquadrons } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { Line, List, RosterSkeleton } from "../connect/bridge/ui.tsx";
import { Row, toRowModel } from "./Rows.tsx";
import { openSquadron } from "./book.ts";
import { classifyDiscover } from "./state.ts";
import { useBook } from "./useBook.ts";

export function Discovered() {
  const found = useSquadrons();
  const { book, change } = useBook();
  const state = classifyDiscover({ isPending: found.isPending, isError: found.isError, error: found.error, count: found.data?.length ?? 0 });
  useBehindRecheck(state.autoRecheck, () => found.refetch());
  if (state.kind === "loading") return <RosterSkeleton rows={2} testId="s01-discovered-loading" />;
  if (state.kind === "error") {
    return (
      <div className="ob-stack" data-testid="s01-discovered-error">
        <Line tone="stop">Squadrons did not load.</Line>
        <Button small onClick={() => void found.refetch()}>Try again</Button>
      </div>
    );
  }
  const items = found.data ?? [];
  if (state.kind === "empty") return <Line testId="s01-discovered-empty">No squadrons for this key.</Line>;
  return (
    <List label="Squadrons for this key" testId="s01-discovered">
      {items.map((item) => (
        <Row key={item.multisig} row={toRowModel(item, book.names[item.multisig])} current={book.current === item.multisig} onOpen={(m) => change((b) => openSquadron(b, m))} />
      ))}
    </List>
  );
}
