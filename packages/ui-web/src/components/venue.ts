/**
 * Venue cards: the phone form of the S20 venue table, lifted from the hedge bridge. A heading with
 * the venue's name and its tags, a status tag on the trailing edge, three facts in placard and mono,
 * and one caption line. The planner's pick carries the machine edge and wash as the table's
 * `is-best` row does; a venue that cannot be chosen reads in the muted colour.
 */
import { createElement as h, type ReactElement, type ReactNode } from "react";

export interface VenueFact {
  label: string;
  value: ReactNode;
  /** A cost the hedge pays (negative carry): the stop colour. */
  cost?: boolean;
  testId?: string;
}

export interface VenueCardProps {
  name: string;
  /** Tags beside the name: "Experimental". */
  tags?: ReactNode;
  /** The status tag on the trailing edge: "Ready", "No close path". */
  status?: ReactNode;
  /** At most three; fee, carry and cap in S20. */
  facts: VenueFact[];
  /** One caption line under the facts: why a venue is off, or its product name. */
  note?: ReactNode;
  /** The planner's pick. */
  best?: boolean;
  /** Cannot be chosen. */
  off?: boolean;
  testId?: string;
}

export function VenueCard({ name, tags, status, facts, note, best, off, testId }: VenueCardProps): ReactElement {
  const cls = ["os-vc", best && "is-best", off && "is-off"].filter(Boolean).join(" ");
  return h(
    "div",
    { className: cls, "data-testid": testId },
    h("div", { className: "os-vc__top" }, h("span", { className: "os-vc__name" }, h("b", { className: "os-t-heading" }, name), tags), status ?? null),
    h(
      "div",
      { className: "os-vc__facts" },
      ...facts.slice(0, 3).map((f) =>
        h("div", { key: f.label }, h("span", { className: "os-t-placard" }, f.label), h("b", { className: f.cost && !off ? "os-t-mono os-vc__cost" : "os-t-mono", "data-testid": f.testId }, f.value)),
      ),
    ),
    note ? h("span", { className: "os-vc__note os-t-caption" }, note) : null,
  );
}

/** The card that holds the venue cards, hairlines between them. */
export function VenueCards({ children, testId }: { children?: ReactNode; testId?: string }): ReactElement {
  return h("div", { className: "os-card os-vcs", "data-testid": testId }, children);
}
