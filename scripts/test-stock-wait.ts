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
 *   - B's member can't mark A's quote, and nothing is written.
 *
 * SAFETY: refuses to run outside NODE_ENV=test on a *_test database, and removes what it creates.
 */
import { basePrisma } from "../src/lib/db";
import { __setTenantEnforcingForTests } from "../src/lib/tenantEnforcement";
import { markWaitingOnStock, stockIsIn, useOrderStockDate } from "../src/app/actions/stockWait";
import { stockWaitsFor } from "../src/lib/stockWaitLoader";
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
  try {
    __setTenantEnforcingForTests(true);
    const asA = <T>(work: () => Promise<T>) => actAsStaff(a, work, { enforcing: true });
    const asB = <T>(work: () => Promise<T>) => actAsStaff(b, work, { enforcing: true });
    const booked = new Date("2027-03-01T00:00:00Z");
    await basePrisma.quote.update({ where: { id: quoteId }, data: { status: "accepted", depositPaidAt: new Date(), depositPaidCents: 100_000, deliveryScheduledFor: booked } });
    const wait = async () => {
      const q = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
      return (await asA(() => stockWaitsFor([q]))).get(quoteId) ?? null;
    };
    const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;

    console.log("\nBy hand");
    const marked = await settled(asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-01-14", supplier: "Club Car", reference: "CC-991" }))));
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
    const override = await settled(asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-02-20", supplier: "Yamaha", reference: `PO-${SFX}` }))));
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
    await asA(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-04-01" })));
    const noOrder = await settled(asA(() => useOrderStockDate(quoteId)));
    check("Use the order's date with no order is refused", refused(noOrder) && /Stock's in/.test(errorOf(noOrder)), errorOf(noOrder));
    await asA(() => stockIsIn(quoteId));

    const after = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
    check("none of it moved the booked delivery date", after.deliveryScheduledFor?.getTime() === booked.getTime(), String(after.deliveryScheduledFor));

    console.log("\nWorkspaces");
    const foreign = await settled(asB(() => markWaitingOnStock(quoteId, form({ expectedAt: "2027-05-01" }))));
    const untouched = await basePrisma.quote.findUniqueOrThrow({ where: { id: quoteId } });
    check("B's member can't mark A's quote, and nothing is written", refused(foreign) && untouched.stockWaitingSince === null, errorOf(foreign));
  } finally {
    __setTenantEnforcingForTests(null);
    await basePrisma.stockUnit.deleteMany({ where: { tenantId: { in: tenants } } });
    await basePrisma.purchaseOrder.deleteMany({ where: { tenantId: { in: tenants } } });
    await basePrisma.product.deleteMany({ where: { tenantId: { in: tenants } } });
    await teardown(fixture);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main()
  .catch((error) => { console.error(error); process.exit(1); })
  .finally(() => basePrisma.$disconnect());
