/** Local arithmetic in whole SOL. This story has no wallet, account or transaction input. */
const opening = 12n;
const rental = 2n;
const threshold = 2;
const voters = ["Mia", "Leo", "Uma"] as const;
export type Chapter = "proposed" | "approved" | "executed";

export function paymentExample(chapter: Chapter) {
  const approvals = voters.slice(0, chapter === "proposed" ? 1 : threshold);
  const needed = threshold - approvals.length;
  const executed = chapter === "executed";
  const after = opening - rental;
  return {
    opening, rental, after, balance: executed ? after : opening,
    voters, approvals, threshold, needed, executed,
  };
}
