/**
 * The page's frame and its loading state. Light on purpose: the route shows it while the screen's
 * own chunk (with the signing stack) loads, and the screen shows it while its reads are pending.
 * It is the real layout with stand-in rows, so nothing moves when data arrives.
 */
import type { ReactNode } from "react";
import { Button, Chip, KitStyles, SectionHead } from "@opensquadron/ui-web";
import { useIdentity } from "../../app/identity.tsx";
import { ActivityRowView, STAND_IN_ROW } from "./Rows.tsx";
import { KIND_FILTERS, KIND_WORD, W } from "./words.ts";

export function Group({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section className="s15-group" aria-labelledby={id}>
      <SectionHead title={title} id={id} />
      {children}
    </section>
  );
}

export function Frame({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return (
    <>
      <KitStyles />
      {busy && <span className="os-sr" role="status">{W.loading}</span>}
      <div className="s15" role="region" aria-labelledby="s15-title" data-testid="s15" aria-busy={busy || undefined}>
        <div className="s15-page">{children}</div>
      </div>
    </>
  );
}

export function ActivitySkeleton() {
  const { canSign } = useIdentity();
  return (
    <Frame busy>
      <LoadingHeader />
      {/* A connected wallet has a saved-execution lookup when Activity mounts. */}
      {canSign && <div className="s15-lookup-space" aria-hidden="true" />}
      <LoadingRows />
    </Frame>
  );
}

export function LoadingHeader() {
  return (
    <header className="s15-head">
      <div className="s15-export-heading"><h1 id="s15-title" className="s15-title os-t-title">{W.title}</h1></div>
      <div className="s15-actions" inert aria-hidden="true">
        <Button tone="primary" glyph="down" disabled testId="s15-export-csv">
          {W.exportCsv}
        </Button>
        <Button disabled testId="s15-export-json">
          {W.exportJson}
        </Button>
      </div>
    </header>
  );
}

export function LoadingRows() {
  const noop = () => undefined;
  return (
    <>
      <div className="s15-filters" inert aria-hidden="true">
        <div className="s15-chips">
          {KIND_FILTERS.filter((k) => k !== "all").map((k) => (
            <Chip key={k} testId={`s15-loading-kind-${k}`}>
              {KIND_WORD[k]}
            </Chip>
          ))}
        </div>
        <div className="s15-chips is-skeleton" aria-hidden="true">
          {[W.vault(0), W.vault(1)].map((label, i) => (
            <Chip key={i}>{label}</Chip>
          ))}
        </div>
      </div>
      <div className="s15-meta is-skeleton" aria-hidden="true">
        <span className="s15-meta__count os-t-caption">{W.count(0, 0)}</span>
      </div>
      <div className="s15-group" inert aria-hidden="true">
        <ul className="s15-list" data-testid="s15-loading">
          <li className="s15-dayhead os-t-placard is-skeleton" aria-hidden="true">
            {W.today}
          </li>
          {[0, 1, 2].map((i) => (
            <ActivityRowView key={i} row={STAND_IN_ROW} multisig="" explorer={() => ""} onLabel={noop} skeleton />
          ))}
        </ul>
      </div>
    </>
  );
}
