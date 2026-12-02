/**
 * WAITING ON STOCK (Sean, 2026-12-02): a customer has paid, but the cart isn't in — the supplier will only have it
 * later. The deal stays on the Deliveries board, in a collapsed "Waiting on stock" strip rather than a column.
 *
 * Two sources, by-hand first because that is how it is used today:
 *   - by hand: "Waiting on stock" on the card — an expected date (or none yet), the supplier, their order number;
 *     "Stock's in" clears it;
 *   - from a purchase order: a unit sold to or reserved for the deal that is still incoming. Its date is the
 *     order's expected date, so changing the order moves every deal waiting on it, and receiving it ends the wait.
 *
 * Which deals go in the strip: paid and NOT yet booked. A deal already booked for delivery stays in Scheduled, with a
 * red chip when the stock would miss its date — a promise made to a customer stays in plain sight, not folded away.
 *
 * The delivery date is never moved by any of this — it is a promise to the customer. The arrival date only
 * suggests the earliest sensible day, and flags a booked delivery the stock would now miss.
 */

export type StockWaitQuote = {
  deliveredAt: Date | null;
  stockWaitingSince: Date | null;
  stockExpectedAt: Date | null;
  stockSupplier: string | null;
  stockReference: string | null;
};

/** An incoming unit sold to or reserved for the deal, with the order it is coming on. */
export type IncomingUnit = { purchaseOrder: { expectedAt: Date | null; supplier: string; reference: string | null } | null };

export type OrderWait = { eta: Date | null; supplier: string | null; reference: string | null };

export type StockWait = OrderWait & {
  /** eta: when it is expected — the LAST unit, as the delivery waits for all of them. null = not known. */
  byHand: boolean;
  /**
   * What the purchase order says, whether or not a date was set by hand over it — so a by-hand date can be
   * dropped back to the order's, and "Stock's in" isn't offered while an order still holds the deal.
   */
  order: OrderWait | null;
};

/** Unit statuses that mean "not in yet" (stockPlatform.STOCK_STATUSES). */
export const NOT_IN_YET = ["incoming"] as const;

/** What the incoming units' purchase orders say, or null when none is incoming. */
export function orderWait(incoming: readonly IncomingUnit[]): OrderWait | null {
  if (!incoming.length) return null;
  const orders = incoming.map((u) => u.purchaseOrder);
  // One unit with no date means the deal's date isn't known.
  const undated = orders.some((o) => !o?.expectedAt);
  const last = [...orders].sort((a, b) => (b?.expectedAt?.getTime() ?? 0) - (a?.expectedAt?.getTime() ?? 0))[0];
  return { eta: undated ? null : last?.expectedAt ?? null, supplier: last?.supplier ?? null, reference: last?.reference ?? null };
}

export function stockWait(q: StockWaitQuote, incoming: readonly IncomingUnit[] = []): StockWait | null {
  if (q.deliveredAt) return null;
  const order = orderWait(incoming);
  // A date set by hand wins over the order's — it is what someone was actually told.
  if (q.stockWaitingSince) return { eta: q.stockExpectedAt, supplier: q.stockSupplier, reference: q.stockReference, byHand: true, order };
  return order ? { ...order, byHand: false, order } : null;
}

const DAY = 86_400_000;

/** The earliest sensible delivery day: the arrival plus the workspace's prep days. null = no arrival date. */
export function earliestDelivery(eta: Date | null, prepDays: number): Date | null {
  return eta ? new Date(eta.getTime() + prepDays * DAY) : null;
}

/** The expected date has gone by and the stock still isn't in — chase the supplier. */
export function etaPassed(wait: StockWait | null, todayStart: Date): boolean {
  return Boolean(wait?.eta && wait.eta < todayStart);
}

/** A delivery is booked for a day the stock won't be in by (dates compared as days). */
export function deliveryAtRisk(wait: StockWait | null, scheduledFor: Date | null): boolean {
  if (!wait || !scheduledFor) return false;
  if (!wait.eta) return true; // booked, but nobody knows when the stock comes
  return wait.eta.toISOString().slice(0, 10) > scheduledFor.toISOString().slice(0, 10);
}

/**
 * The by-hand wait as one string — what the form was opened with, sent back on save, so an edit made on a stale form
 * (someone else changed the date, supplier or order number since) is refused instead of silently overwriting it
 * (review of #1248). "" = no by-hand wait.
 */
export function stockWaitStamp(w: { waiting: boolean; eta: Date | null; supplier: string | null; reference: string | null }): string {
  return w.waiting ? `w|${w.eta?.toISOString() ?? ""}|${w.supplier ?? ""}|${w.reference ?? ""}` : "";
}

/** Prep days offered in Settings — a short fixed list, not free text. */
export const PREP_DAY_CHOICES = [0, 1, 2, 3, 5, 7, 10, 14] as const;
export const PREP_DAYS_KEY = "DELIVERY_PREP_DAYS";
export const DEFAULT_PREP_DAYS = 2;

export function parsePrepDays(raw: string | null | undefined): number {
  const n = Number(raw);
  return (PREP_DAY_CHOICES as readonly number[]).includes(n) && raw !== "" && raw != null ? n : DEFAULT_PREP_DAYS;
}
