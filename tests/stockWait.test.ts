import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deliveryAtRisk, earliestDelivery, etaPassed, parsePrepDays, stockWait, stockWaitStamp, type StockWaitQuote } from "../src/lib/stockWait";
import { stuckReasons, type StuckInput, type StuckQuote } from "../src/lib/assistantStuck";

// Sean, 2026-12-02: a customer has paid, but the stock is only coming later. It stays on the Deliveries board, in a
// collapsed strip; the purchase order drives the arrival date; the delivery date is never moved for them.

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const none: StockWaitQuote = { deliveredAt: null, stockWaitingSince: null, stockExpectedAt: null, stockSupplier: null, stockReference: null };
const order = (expectedAt: Date | null, reference = "PO-7") => ({ purchaseOrder: { expectedAt, supplier: "Club Car", reference } });

test("by hand: the date, supplier and order number as typed; no date is allowed", () => {
  assert.equal(stockWait(none), null, "nothing marked, nothing incoming: not waiting");
  const w = stockWait({ ...none, stockWaitingSince: d("2026-12-01"), stockExpectedAt: d("2027-01-14"), stockSupplier: "Club Car", stockReference: "CC-991" });
  assert.deepEqual(w, { eta: d("2027-01-14"), supplier: "Club Car", reference: "CC-991", byHand: true, order: null });
  assert.equal(stockWait({ ...none, stockWaitingSince: d("2026-12-01") })?.eta, null);
  assert.equal(stockWait({ ...none, deliveredAt: d("2026-12-01"), stockWaitingSince: d("2026-11-01") }), null, "delivered: over");
});

test("from a purchase order: its expected date — the LAST unit's, and unknown if any unit has none", () => {
  const fromOrder = { eta: d("2027-01-10"), supplier: "Club Car", reference: "PO-7" };
  assert.deepEqual(stockWait(none, [order(d("2027-01-10"))]), { ...fromOrder, byHand: false, order: fromOrder });
  assert.equal(stockWait(none, [order(d("2027-01-10")), order(d("2027-02-03"), "PO-8")])?.eta?.toISOString(), d("2027-02-03").toISOString());
  assert.equal(stockWait(none, [order(d("2027-01-10")), order(null)])?.eta, null);
});

test("a date by hand over an order: yours wins, and the order's is KEPT (review of #1248)", () => {
  const w = stockWait({ ...none, stockWaitingSince: d("2026-12-01"), stockExpectedAt: d("2027-03-01") }, [order(d("2027-01-10"))]);
  assert.equal(w?.byHand, true, "by hand wins — it is what someone was told");
  assert.equal(w?.eta?.toISOString(), d("2027-03-01").toISOString());
  assert.deepEqual(w?.order, { eta: d("2027-01-10"), supplier: "Club Car", reference: "PO-7" }, "so it can go back to the order's, and Stock's in isn't offered");
});

test("the delivery date is suggested, never moved; a booking the stock would miss is flagged", () => {
  assert.equal(earliestDelivery(d("2027-01-14"), 2)?.toISOString(), d("2027-01-16").toISOString());
  assert.equal(earliestDelivery(null, 2), null);
  const w = stockWait({ ...none, stockWaitingSince: d("2026-12-01"), stockExpectedAt: d("2027-01-20") });
  assert.equal(deliveryAtRisk(w, d("2027-01-15")), true, "booked before the stock is due");
  assert.equal(deliveryAtRisk(w, d("2027-01-20")), false, "same day is fine");
  assert.equal(deliveryAtRisk(w, null), false, "not booked: nothing to miss");
  assert.equal(deliveryAtRisk(stockWait({ ...none, stockWaitingSince: d("2026-12-01") }), d("2027-01-15")), true, "booked with no date from the supplier");
  assert.equal(deliveryAtRisk(null, d("2027-01-15")), false);
  assert.equal(etaPassed(w, d("2027-01-21")), true);
  assert.equal(etaPassed(w, d("2027-01-20")), false);
});

test("the form's stamp: changes when any of the date, supplier or order number does", () => {
  const base = { waiting: true, eta: d("2027-01-14"), supplier: "Club Car", reference: "CC-1" };
  assert.equal(stockWaitStamp({ ...base, waiting: false }), "", "not waiting by hand");
  const s = stockWaitStamp(base);
  assert.notEqual(stockWaitStamp({ ...base, eta: d("2027-01-15") }), s);
  assert.notEqual(stockWaitStamp({ ...base, supplier: "Yamaha" }), s);
  assert.notEqual(stockWaitStamp({ ...base, reference: "CC-2" }), s);
  assert.notEqual(stockWaitStamp({ ...base, eta: null }), s);
  assert.equal(stockWaitStamp({ ...base }), s);
});

test("prep days: a fixed list, default 2", () => {
  assert.equal(parsePrepDays(null), 2);
  assert.equal(parsePrepDays(""), 2);
  assert.equal(parsePrepDays("5"), 5);
  assert.equal(parsePrepDays("0"), 0);
  assert.equal(parsePrepDays("4"), 2, "not on the list");
});

test("why is it stuck: waiting on stock says so, and a booking the stock will miss is a reason", () => {
  const NOW = new Date("2026-12-02T08:00:00Z");
  const base: StuckInput = { now: NOW, leadId: "l", status: "won", createdAt: d("2026-10-01"), signals: [], setAside: new Map(), quote: null, deliveries: true, lastIn: null, lastOut: null, lastContactAt: NOW };
  const q: StuckQuote = {
    id: "q", number: 1042, status: "accepted", sentAt: null, viaLink: true, emailOpen: null, emailBounced: false, openedAt: null, signedAt: d("2026-11-01"),
    declinedAt: null, declineReason: null, changeRequestedAt: null, changeRequestNote: null,
    invoicedAt: d("2026-11-02"), depositPaidAt: d("2026-11-05"), deliveryScheduledFor: null, deliveredAt: null,
  };
  const why = (o: Partial<StuckQuote>) => stuckReasons({ ...base, quote: { ...q, ...o } }).map((r) => r.why);
  const wait = (eta: Date | null) => ({ eta, supplier: "Club Car", reference: null, byHand: true, order: null });
  assert.deepEqual(why({ stock: wait(d("2027-01-14")) }), ["The deposit on Q-1042 was paid on 2026-11-05; it is waiting on stock, due 2027-01-14 (Club Car)"]);
  assert.deepEqual(why({ stock: wait(d("2026-11-20")) }), ["The deposit on Q-1042 was paid on 2026-11-05; its stock was due 2026-11-20 and still isn't in (Club Car)"]);
  assert.deepEqual(why({ stock: wait(d("2027-01-20")), deliveryScheduledFor: d("2027-01-15") }), ["Delivery of Q-1042 is booked for 2027-01-15 but its stock is only due 2027-01-20"]);
  assert.deepEqual(why({ deliveryScheduledFor: d("2027-01-15") }), [], "booked, no stock wait: nothing to say");
});

const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the board: waiting deals leave the columns for the strip, and the counts agree", () => {
  const board = src("src/app/(app)/deliveries/page.tsx");
  assert.match(board, /const onStrip = \(quote: \(typeof quotes\)\[number\]\) => colOf\(quote\) === "schedule" && stockWaits\.has\(quote\.id\);/);
  assert.match(board, /const cards = onBoard\.filter\(\(quote\) => colOf\(quote\) === column\.key && !onStrip\(quote\)\);/);
  assert.match(board, /const count = \(key: Col\) => quotes\.filter\(\(quote\) => colOf\(quote\) === key && !onStrip\(quote\)\)\.length;/);
  assert.equal(board.match(/<WaitingOnStockStrip /g)?.length, 2, "desktop and phone");
  // The phone's queue leaves out what the strip holds, and counts what it shows (review of #1248).
  assert.match(board, /const queue = quotes\.filter\(\(quote\) => !onStrip\(quote\)\);/);
  assert.match(board, /\{queue\.length === 0 \?/);
  assert.match(board, /\{queue\.map\(\(quote\) => \{/);
  assert.doesNotMatch(board, /\{quotes\.map\(\(quote\) => \{/, "no list of every quote, strip deals included");
  // The phone's cards carry the same stock chip and controls as the desktop's (review of #1248).
  assert.equal(board.match(/<StockChip wait=\{stockWaits\.get\(quote\.id\)\} scheduledFor=\{quote\.deliveryScheduledFor\} todayStart=\{todayStart\} \/>/g)?.length, 2, "desktop and phone");
  assert.equal(board.match(/<StockWaitCardActions quoteId=\{quote\.id\}/g)?.length, 2, "desktop and phone");
  const phone = board.slice(board.indexOf("<MobileOnly"), board.indexOf("</MobileOnly>"));
  assert.match(phone, /\{canManage && <StockWaitCardActions /, "managers only");
});

test("the buttons: Stock's in only with no order holding it; over an order, go back to the order's date", () => {
  const ui = src("src/components/deliveries/StockWait.tsx");
  assert.match(ui, /\{wait\?\.byHand && wait\.order && \(\s*<SaveForm[^>]*action=\{useOrderStockDate\.bind\(null, quoteId\)\}/);
  assert.match(ui, /\{wait\?\.byHand && !wait\.order && \(\s*<SaveForm[^>]*action=\{stockIsIn\.bind\(null, quoteId\)\}/);
  assert.match(ui, /const label = !wait \? "Waiting on stock" : wait\.byHand \? "Change stock date" : "Set your own date";/, "an order's date can be overridden");
  assert.match(ui, /<StockWaitActions quoteId=\{row\.id\}/, "the strip uses the same actions as the cards");
  const actions = src("src/app/actions/stockWait.ts");
  assert.match(actions, /if \(mode === "stock_in" && order\) \{\s*refuse\(/, "Stock's in refuses while an order holds the deal");
  assert.match(actions, /if \(mode === "order_date" && !order\) refuse\(/);
});

test("the writes: live and accepted, unchanged since read, and the supplier from the workspace's list (review of #1248)", () => {
  const actions = src("src/app/actions/stockWait.ts");
  const mark = actions.slice(actions.indexOf("export async function markWaitingOnStock"), actions.indexOf("async function clearByHandWait"));
  assert.match(mark, /refuseUnlessLiveAccepted\(quote, "wait on stock"\)/);
  // The write binds the whole wait as read — date, supplier and order number, not only when it began.
  assert.match(mark, /id: quoteId, tenantId, deliveredAt: null, \.\.\.LIVE_ACCEPTED,\s*stockWaitingSince: quote\.stockWaitingSince, stockExpectedAt: quote\.stockExpectedAt, stockSupplier: quote\.stockSupplier, stockReference: quote\.stockReference,/);
  assert.match(mark, /if \(updated\.count !== 1\) refuse\(/);
  // And a save from a stale form is refused before it writes.
  assert.match(mark, /if \(String\(formData\.get\("was"\) \?\? ""\) !== now\) refuse\(/);
  assert.match(src("src/components/deliveries/StockWait.tsx"), /<input type="hidden" name="was" value=\{stockWaitStamp\(/);
  // Suppliers on: a typed name is refused; only this workspace's supplier, or none.
  assert.match(mark, /if \(await isModuleEnabled\("suppliers"\)\) \{\s*if \(typed\) refuse\(/);
  assert.match(mark, /prisma\.vendor\.findFirst\(\{ where: \{ id: vendorId, tenantId, deletedAt: null \}/);
  const clear = actions.slice(actions.indexOf("async function clearByHandWait"), actions.indexOf("export async function stockIsIn"));
  assert.match(clear, /prisma\.\$transaction\(async \(tx\) => \{\s*await tx\.\$executeRaw`SELECT id FROM "Quote" WHERE id = \$\{quoteId\} AND "tenantId" = \$\{tenantId\} FOR UPDATE`/, "locked");
  assert.match(clear, /incomingUnitsByQuote\(\[quote\], tenantId, tx\)/, "its stock read inside the same transaction, the workspace named");
  assert.match(src("src/lib/stockWaitLoader.ts"), /db\.stockUnit\.findMany\(\{\s*where: \{\s*tenantId,/, "the guard can see the workspace in the query");
  assert.match(clear, /where: \{ id: quoteId, tenantId, stockWaitingSince: quote\.stockWaitingSince, stockExpectedAt: quote\.stockExpectedAt, \.\.\.LIVE_ACCEPTED \}/);
  assert.match(clear, /if \(cleared\.count !== 1\) refuse\(/);
});

test("the actions: deliveries.manage on a quote they may open, this workspace's supplier only, the owner's prep days", () => {
  const actions = src("src/app/actions/stockWait.ts");
  assert.equal(actions.match(/requireQuoteAccess\(quoteId, "deliveries\.manage"\)/g)?.length, 2, "mark, and the shared clear");
  assert.match(actions, /prisma\.vendor\.findFirst\(\{ where: \{ id: vendorId, tenantId, deletedAt: null \}/);
  assert.match(actions, /requireTenantOwner\(\);[\s\S]*putWorkspaceSetting\(tenantId, PREP_DAYS_KEY, String\(days\)\)/);
  assert.doesNotMatch(actions, /deliveryScheduledFor:/, "never moves a delivery date");
});
