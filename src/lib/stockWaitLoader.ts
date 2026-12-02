import "server-only";
import { prisma } from "./db";
import { getWorkspaceSetting } from "./settings";
import { actingTenantId } from "./actingTenant";
import { NOT_IN_YET, PREP_DAYS_KEY, parsePrepDays, stockWait, type IncomingUnit, type StockWait, type StockWaitQuote } from "./stockWait";

/**
 * Incoming units for these deals (stockWait.ts): sold to the quote, or held by an active reservation on the quote
 * or — a reservation made before the quote — on its deal. Scoped client: this workspace's units only.
 */
export async function incomingUnitsByQuote(
  quotes: readonly { id: string; leadId: string | null }[],
  /** The workspace, named in the query itself — the client may be a transaction's, which the guard can't see into. */
  tenantId: string,
  /** A transaction's client, to read inside it (stockWait actions); the scoped client otherwise. */
  db: Pick<typeof prisma, "stockUnit"> = prisma,
): Promise<Map<string, IncomingUnit[]>> {
  const byQuote = new Map<string, IncomingUnit[]>();
  if (!quotes.length) return byQuote;
  const ids = quotes.map((q) => q.id);
  const leadIds = quotes.map((q) => q.leadId).filter((id): id is string => Boolean(id));
  const units = await db.stockUnit.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: { in: [...NOT_IN_YET] },
      OR: [
        { soldQuoteId: { in: ids } },
        { reservations: { some: { status: "active", OR: [{ quoteId: { in: ids } }, { quoteId: null, leadId: { in: leadIds } }] } } },
      ],
    },
    select: {
      id: true,
      soldQuoteId: true,
      purchaseOrder: { select: { expectedAt: true, supplier: true, reference: true, status: true } },
      reservations: { where: { status: "active" }, select: { quoteId: true, leadId: true } },
    },
  });
  for (const unit of units) {
    if (unit.purchaseOrder?.status === "cancelled") continue;
    const targets = new Set<string>();
    if (unit.soldQuoteId) targets.add(unit.soldQuoteId);
    for (const r of unit.reservations) {
      if (r.quoteId) targets.add(r.quoteId);
      else for (const q of quotes) if (q.leadId && q.leadId === r.leadId) targets.add(q.id);
    }
    for (const id of targets) {
      if (!ids.includes(id)) continue;
      byQuote.set(id, [...(byQuote.get(id) ?? []), { purchaseOrder: unit.purchaseOrder }]);
    }
  }
  return byQuote;
}

/** Each deal's wait, by hand or from its purchase order. */
export async function stockWaitsFor<Q extends StockWaitQuote & { id: string; leadId: string | null }>(quotes: readonly Q[]): Promise<Map<string, StockWait>> {
  const incoming = quotes.length ? await incomingUnitsByQuote(quotes, await actingTenantId()) : new Map<string, IncomingUnit[]>();
  const waits = new Map<string, StockWait>();
  for (const q of quotes) {
    const wait = stockWait(q, incoming.get(q.id));
    if (wait) waits.set(q.id, wait);
  }
  return waits;
}

/** Settings → Quotes: days between the stock arriving and a sensible delivery. */
export async function prepDaysFor(tenantId: string | null): Promise<number> {
  return parsePrepDays(tenantId ? await getWorkspaceSetting(tenantId, PREP_DAYS_KEY).catch(() => null) : null);
}
