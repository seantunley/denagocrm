/**
 * WAITING ON STOCK — THE REAL ACTIONS ON A REAL DATABASE (review of #1248), enforcement on.
 *
 *   npm run test:stock-wait      (NODE_ENV=test, DATABASE_URL = a disposable, migrated *_test database)
 *
 * A paid, accepted quote in workspace A, acted on by A's member:
 *   - by hand: Waiting on stock sets the date, supplier and order number; Stock's in ends it;
 *   - from a purchase order: an incoming unit sold to the quote makes it wait, on the order's date;
 *   - a date set by hand over the order wins, and the order's is kept;
 *   - "Stock's in" is REFUSED while the order still holds the deal (it would say success while still waiting);
 *   - "Use the order's date" drops the by-hand date back to the order's, and is refused with no by-hand date;
 *   - receiving the order (the unit no longer incoming) ends the wait;
 *   - none of it ever touches the delivery date;
 *   - only a live, accepted quote: a superseded one is refused, and so is one cancelled while the save waits;
 *   - two people editing the same stock date: a save from a stale form is refused, not a silent overwrite; two
 *     saves at the same instant, exactly one lands;
 *   - two "Stock's in" at once: exactly one succeeds;
 *   - with Suppliers on: a typed (forged) supplier and another workspace's supplier are refused;
 *   - B's member can't mark A's quote, and nothing is written.
 *
 * SAFETY: refuses to run outside NODE_ENV=test on a *_test database, and removes what it creates.
 */
import { basePrisma } from "../src/lib/db";
import { __setTenantEnforcingForTests } from "../src/lib/tenantEnforcement";
import { markWaitingOnStock, stockIsIn, useOrderStockDate } from "../src/app/actions/stockWait";
import { stockWaitsFor } from "../src/lib/stockWaitLoader";
import { stockWaitStamp } from "../src/lib/stockWait";
import { seedTwoTenants, teardown } from "./harness/seed";
import { actAsStaff } from "./harness/actAs";

const SFX = Math.random().toString(16).slice(2, 10);
let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const settled = <T>(work: Promise<T>) => work.then((value) => ({ value, threw: null as unknown }), (error: unknown) => ({ value: null, threw: String(error) }));
const refused = (r: { value: unknown; threw: unknown }) => Boolean(r.threw) || Boolean((r.value as { error?: string } | null)?.error);
const errorOf = (r: { value: unknown; threw: unknown }) => String(r.threw ?? (r.value as { error?: string } | null)?.error ?? "");
const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
};

/** Until some connection to this database is waiting on a lock — the save, queued on the quote's row. */
async function waitForLockWaiter(timeoutMs = 15_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [{ n }] = await basePrisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

function guardEnvironment() {
  if (process.env.NODE_ENV !== "test") throw new Error("Refusing to run outside NODE_ENV=test");
  const name = (process.env.DATABASE_URL ?? "").split("/").pop()?.split("?")[0] ?? "";
  if (!/_test$/.test(name)) throw new Error(`Refusing to run against database "${name}" — the name must end in _test`);
}

async function main() {
  guardEnvironment();
  const fixture = await seedTwoTenants(`sw${SFX}`);
  const { a, b } = fixture;
  const tenants = [a.tenantId, b.tenantId];
  const quoteId = a.rows.quoteId;
  let originalModules: string | null = null;
  try {
    __setTenantEnforcingForTests(true);
    const asA = <T>(work: () => Promise<T>) => actAsStaff(a, work, { enforcing: true });
    const asB = <T>(work: () => Promise<T>) => actAsStaff(b, work, { enforcing: true });
    // Suppliers OFF to start: a typed supplier name is how a workspace without the module says who it's from.
    // The Suppliers-on section below switches it on and back off; the finally restores what the fixture had.
    originalModules = (await basePrisma.tenant.findUnique({ where: { id: a.tenantId }, select: { modules: true } }))?.modules ?? "";
    const withoutSuppliers = originalModules.split(",").filter((id) => id && id !== "suppliers").join(",");
    await basePrisma.tenant.update({ where: { id: a.tenantId }, data: { modules: withoutSuppliers } });
    const booked = new Date("2027-03-01T00:00:00Z");
    await basePrisma.quote.update({ where: { id: quoteId }, data: { status: "accepted", depositPaidAt: new Date(), depositPaidCents: 100_000, deliveryScheduledFor: booked } });
    const wait = async () => {
      const q = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
      return (await asA(() => stockWaitsFor([q]))).get(quoteId) ?? null;
    };
    const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;
    // What the board's form carries: the stock details as they are now (stockWaitStamp).
    const stampNow = async () => {
      const q = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
      return stockWaitStamp({ waiting: Boolean(q.stockWaitingSince), eta: q.stockExpectedAt, supplier: q.stockSupplier, reference: q.stockReference });
    };
    const fresh = async (fields: Record<string, string>) => form({ ...fields, was: await stampNow() });

    console.log("\nBy hand");
    const marked = await settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-01-14", supplier: "Club Car", reference: "CC-991" }))));
    let w = await wait();
    check("Waiting on stock: by hand, with its date, supplier and order number", !refused(marked) && w?.byHand === true && day(w.eta) === "2027-01-14" && w.supplier === "Club Car" && w.reference === "CC-991" && w.order === null, errorOf(marked));
    const inNow = await settled(asA(() => stockIsIn(quoteId)));
    check("Stock's in (no order holds it): the wait ends", !refused(inNow) && (await wait()) === null, errorOf(inNow));

    console.log("\nFrom a purchase order");
    const product = await basePrisma.product.create({ data: { tenantId: a.tenantId, name: `Cart ${SFX}` } });
    const order = await basePrisma.purchaseOrder.create({ data: { tenantId: a.tenantId, supplier: "Yamaha", reference: `PO-${SFX}`, expectedAt: new Date("2027-02-10T00:00:00Z") } });
    const unit = await basePrisma.stockUnit.create({ data: { tenantId: a.tenantId, productId: product.id, status: "incoming", purchaseOrderId: order.id, soldQuoteId: quoteId } });
    w = await wait();
    check("an incoming unit sold to the quote: waiting, on the order's date", w?.byHand === false && day(w.eta) === "2027-02-10" && w.reference === `PO-${SFX}`, JSON.stringify(w));
    const stockInOnOrder = await settled(asA(() => stockIsIn(quoteId)));
    check("Stock's in with no by-hand date is refused", refused(stockInOnOrder), errorOf(stockInOnOrder));

    console.log("\nA date set by hand over the order");
    const override = await settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-02-20", supplier: "Yamaha", reference: `PO-${SFX}` }))));
    w = await wait();
    check("your date wins, and the order's is kept", !refused(override) && w?.byHand === true && day(w.eta) === "2027-02-20" && day(w.order?.eta) === "2027-02-10", JSON.stringify(w));
    const falseSuccess = await settled(asA(() => stockIsIn(quoteId)));
    w = await wait();
    check("Stock's in is REFUSED while the order still holds the deal — and the wait is unchanged", refused(falseSuccess) && /hasn't been received/.test(errorOf(falseSuccess)) && w?.byHand === true, errorOf(falseSuccess));
    const back = await settled(asA(() => useOrderStockDate(quoteId)));
    w = await wait();
    check("Use the order's date: back to the order's", !refused(back) && w?.byHand === false && day(w.eta) === "2027-02-10", errorOf(back));
    const again = await settled(asA(() => useOrderStockDate(quoteId)));
    check("…and refused once there's no by-hand date", refused(again), errorOf(again));

    console.log("\nReceived");
    await basePrisma.stockUnit.update({ where: { id: unit.id }, data: { status: "available" } });
    check("the unit received: the wait ends", (await wait()) === null);
    await asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-04-01" })));
    const noOrder = await settled(asA(() => useOrderStockDate(quoteId)));
    check("Use the order's date with no order is refused", refused(noOrder) && /Stock's in/.test(errorOf(noOrder)), errorOf(noOrder));
    await asA(() => stockIsIn(quoteId));

    const after = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
    check("none of it moved the booked delivery date", after.deliveryScheduledFor?.getTime() === booked.getTime(), String(after.deliveryScheduledFor));

    console.log("\nOnly a live, accepted quote (review of #1248)");
    await basePrisma.quote.update({ where: { id: quoteId }, data: { supersededAt: new Date() } });
    const onReplaced = await settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01" }))));
    check("a quote replaced by a revision is refused, nothing written", refused(onReplaced) && (await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } })).stockWaitingSince === null, errorOf(onReplaced));
    await basePrisma.quote.update({ where: { id: quoteId }, data: { supersededAt: null } });

    // Cancelled while the save waits on the quote's row: the write's own predicate refuses it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holder = basePrisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "Quote" WHERE id = ${quoteId} FOR UPDATE`;
      await gate;
      await tx.quote.update({ where: { id: quoteId }, data: { status: "cancelled" } });
    }, { timeout: 30_000, maxWait: 10_000 });
    const pending = settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01" }))));
    const queued = await waitForLockWaiter();
    release();
    await holder;
    const raced = await pending;
    check("cancelled while the save waited: refused, nothing written", queued && refused(raced) && (await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } })).stockWaitingSince === null, `queued=${queued} ${errorOf(raced)}`);
    await basePrisma.quote.update({ where: { id: quoteId }, data: { status: "accepted" } });

    console.log("\nTwo people editing the same stock date (review of #1248)");
    await asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01", supplier: "Club Car", reference: "CC-1" })));
    const opened = await stampNow(); // both open the form now
    const first = await settled(asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-05-01", supplier: "Club Car", reference: "CC-2", was: opened }))));
    const stale = await settled(asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-06-15", supplier: "Club Car", reference: "CC-1", was: opened }))));
    let row = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
    check("the first edit (order number only) is saved", !refused(first) && row.stockReference === "CC-2", errorOf(first));
    check("the second, from the same stale form, is REFUSED — not a silent overwrite", refused(stale) && /changed this deal's stock details/.test(errorOf(stale)) && day(row.stockExpectedAt) === "2027-05-01", errorOf(stale));
    const again2 = await stampNow();
    const racing2 = await Promise.all([
      settled(asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-07-01", supplier: "Club Car", reference: "CC-2", was: again2 })))),
      settled(asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-05-01", supplier: "Yamaha", reference: "CC-2", was: again2 })))),
    ]);
    row = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
    const won = racing2.findIndex((r) => !refused(r));
    check("two edits at the same instant: exactly one is saved, and it is the one that won",
      racing2.filter((r) => !refused(r)).length === 1 && (won === 0 ? day(row.stockExpectedAt) === "2027-07-01" && row.stockSupplier === "Club Car" : day(row.stockExpectedAt) === "2027-05-01" && row.stockSupplier === "Yamaha"),
      JSON.stringify(racing2.map(errorOf)));
    await asA(() => stockIsIn(quoteId));

    console.log("\nTwo clears at once");
    await asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01" })));
    const both = await Promise.all([settled(asA(() => stockIsIn(quoteId))), settled(asA(() => stockIsIn(quoteId)))]);
    check("exactly one succeeds — the other finds nothing to clear", both.filter((r) => !refused(r)).length === 1 && (await wait()) === null, JSON.stringify(both.map(errorOf)));

    console.log("\nThe supplier, with Suppliers switched on (review of #1248)");
    const granted = await basePrisma.tenant.findUnique({ where: { id: a.tenantId }, select: { modules: true } });
    await basePrisma.tenant.update({ where: { id: a.tenantId }, data: { modules: [...new Set([...(granted?.modules ?? "").split(",").filter(Boolean), "suppliers"])].join(",") } });
    // Typed names are refused from here on, so each save below names a supplier by id or not at all.
    const ownVendor = await basePrisma.vendor.create({ data: { tenantId: a.tenantId, name: `Club Car ${SFX}`, kind: "oem" } });
    const theirVendor = await basePrisma.vendor.create({ data: { tenantId: b.tenantId, name: `Bravo ${SFX}`, kind: "oem" } });
    try {
      const forged = await settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01", supplier: "Anyone at all" }))));
      check("a typed supplier name is refused while Suppliers is on", refused(forged) && (await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } })).stockSupplier === null, errorOf(forged));
      const foreignVendor = await settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01", vendorId: theirVendor.id }))));
      check("another workspace's supplier is refused", refused(foreignVendor) && (await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } })).stockSupplier === null, errorOf(foreignVendor));
      const chosen = await settled(asA(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01", vendorId: ownVendor.id }))));
      check("one of its own suppliers is stored by name", !refused(chosen) && (await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } })).stockSupplier === ownVendor.name, errorOf(chosen));
      await asA(() => stockIsIn(quoteId));
    } finally {
      await basePrisma.tenant.update({ where: { id: a.tenantId }, data: { modules: granted?.modules ?? "" } });
    }

    console.log("\nWorkspaces");
    const foreign = await settled(asB(async () => markWaitingOnStock(quoteId, await fresh({ expectedAt: "2027-05-01" }))));
    const untouched = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
    check("B's member can't mark A's quote, and nothing is written", refused(foreign) && untouched.stockWaitingSince === null, errorOf(foreign));
  } finally {
    __setTenantEnforcingForTests(null);
    if (originalModules !== null) await basePrisma.tenant.update({ where: { id: a.tenantId }, data: { modules: originalModules } }).catch(() => {});
    await basePrisma.stockUnit.deleteMany({ where: { tenantId: { in: tenants } } });
    await basePrisma.purchaseOrder.deleteMany({ where: { tenantId: { in: tenants } } });
    await basePrisma.product.deleteMany({ where: { tenantId: { in: tenants } } });
    await basePrisma.vendor.deleteMany({ where: { tenantId: { in: tenants } } });
    await teardown(fixture);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main()
  .catch((error) => { console.error(error); process.exit(1); })
  .finally(() => basePrisma.$disconnect());
