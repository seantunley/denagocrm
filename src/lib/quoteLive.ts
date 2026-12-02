import { refuse } from "./actionResult";

/**
 * Money, a delivery date and a stock wait belong to a LIVE, ACCEPTED quote only: not a draft, sent, declined or
 * cancelled one, and not one in the trash or replaced by a revision (reviews of #1247 and #1248). Checked up front
 * with refuseUnlessLiveAccepted, and bound into the write itself with LIVE_ACCEPTED, so a change that lands in
 * between makes the write match nothing.
 */
export const LIVE_ACCEPTED = { status: "accepted", deletedAt: null, supersededAt: null } as const;

export function refuseUnlessLiveAccepted(quote: { status: string; deletedAt: Date | null; supersededAt: Date | null }, what: string): void {
  if (quote.deletedAt) refuse("This quote is in the trash — restore it first.");
  if (quote.supersededAt) refuse("This quote was replaced by a newer revision — use that one.");
  if (quote.status !== "accepted") refuse(`Only an accepted quote can ${what} — this one is ${quote.status}.`);
}
