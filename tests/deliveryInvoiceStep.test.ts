import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deliveryStage } from "../src/lib/daxBriefRules";

// Fourbuy invoices outside the CRM, so its deliveries never moved past "to invoice" (Sean, 2026-12-02).
// The switch: off = an accepted quote goes straight to its deposit. On (the default) = exactly as before.

const today = new Date("2026-12-02T00:00:00+02:00");
const q = (o: Partial<Parameters<typeof deliveryStage>[0]> = {}) => ({ invoicedAt: null, depositPaidAt: null, deliveryScheduledFor: null, deliveredAt: null, ...o });

test("on (the default): invoice, then deposit — unchanged", () => {
  assert.equal(deliveryStage(q(), today), "to_invoice");
  assert.equal(deliveryStage(q(), today, true), "to_invoice");
  assert.equal(deliveryStage(q({ invoicedAt: today }), today), "awaiting_deposit");
});

test("off: no invoice step — awaiting deposit, then the rest as before", () => {
  assert.equal(deliveryStage(q(), today, false), "awaiting_deposit");
  assert.equal(deliveryStage(q({ depositPaidAt: today }), today, false), "to_schedule");
  assert.equal(deliveryStage(q({ depositPaidAt: today, deliveryScheduledFor: new Date("2026-12-01") }), today, false), "overdue");
});

const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("every reader follows the switch — the deposit action, the board, the assistant", () => {
  assert.match(src("src/app/actions/fulfilment.ts"), /!quote\.invoicedAt && \(await invoiceStepOn\(quote\.tenantId\)\)\) refuse\("Invoice this quote before recording a deposit\."\)/);
  assert.match(src("src/app/(app)/deliveries/page.tsx"), /\(invoiceStep && !quote\.invoicedAt\) \|\| !quote\.depositPaidAt \? "payment"/);
  assert.match(src("src/lib/assistant/lookups/deliveries.ts"), /deliveryStage\(q, today, invoiceStep\)/);
  assert.match(src("src/lib/crmAssistant.ts"), /!quote\.invoicedAt && \(await actingInvoiceStepOn\(\)\)/);
  assert.match(src("src/lib/assistantPaymentMatch.ts"), /actingInvoiceStepOn\(\)\) \? \{ invoicedAt: \{ not: null \} \} : \{\}/);
  assert.match(src("src/lib/daxBrief.ts"), /invoiceStep,/);
  assert.match(src("src/lib/assistantStuckLookup.ts"), /invoiceStep: deliveries \? await actingInvoiceStepOn\(\) : true/);
});

test("money and a delivery date only for a live, accepted quote — checked, and again under the lock (review of #1247)", () => {
  const actions = src("src/app/actions/fulfilment.ts");
  const deposit = actions.slice(actions.indexOf("export async function markDepositPaid"), actions.indexOf("export async function correctDepositAmount"));
  assert.equal(deposit.match(/refuseUnlessLiveAccepted\((quote|ledger\.quote), "take a deposit"\)/g)?.length, 2, "before staging the proof, and under the quote's lock");
  assert.ok(deposit.indexOf("lockQuoteLedger(tx") < deposit.lastIndexOf("refuseUnlessLiveAccepted(ledger.quote"));
  assert.match(deposit, /where: \{ id: quoteId, tenantId, \.\.\.LIVE_ACCEPTED \},\s*data: \{ depositPaidAt: new Date\(\)/);
  const schedule = actions.slice(actions.indexOf("export async function scheduleDelivery"), actions.indexOf("export async function rescheduleDelivery"));
  assert.match(schedule, /refuseUnlessLiveAccepted\(quote, "be scheduled for delivery"\)/);
  assert.match(schedule, /deliveryScheduledFor: null, deliveredAt: null, \.\.\.LIVE_ACCEPTED \}/);
  assert.match(actions, /import \{ LIVE_ACCEPTED, refuseUnlessLiveAccepted \} from "@\/lib\/quoteLive";/);
  assert.match(src("src/lib/quoteLive.ts"), /export const LIVE_ACCEPTED = \{ status: "accepted", deletedAt: null, supersededAt: null \} as const;/);
});

test("the setting is per workspace and the owner's — never the shared store", () => {
  const action = src("src/app/actions/deliveryInvoiceStep.ts");
  assert.match(action, /requireTenantOwner\(\)/);
  assert.match(action, /putWorkspaceSetting\(tenantId, INVOICE_STEP_KEY, value\)/);
  assert.doesNotMatch(action, /putSetting\(/);
  assert.match(src("src/lib/deliveryInvoiceStep.ts"), /getWorkspaceSetting\(tenantId, INVOICE_STEP_KEY\)/);
});
