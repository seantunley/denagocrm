"use server";

import { asActionResult, refuse, type ActionResult } from "@/lib/actionResult";
import { withActingStaffScope } from "@/lib/actingScope";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { actingTenantId } from "@/lib/actingTenant";
import { customerRecordTenantId } from "@/lib/customerRecordTenant";
import { requireQuoteAccess } from "@/lib/permissions";
import { logAudit } from "@/lib/audit";
import { assertOwnedBlob, deleteFile, deleteOwnedBlob, saveFile } from "@/lib/storage";
import { logError } from "@/lib/errorLog";
import { checkUploadPayload, MAX_PHOTOS } from "@/lib/photoBudget";
import { contactName, formatZAR } from "@/lib/format";
import { parseMoneyInput } from "@/lib/moneyInput";
import { assertDepositFits, lockQuoteLedger } from "@/lib/quoteLedger";
import { withStagedEvidence } from "@/lib/stagedEvidence";
import { signedPdfIsSafeToDelete } from "@/lib/signing/blobReferences";
import { loadBillToFleet, quoteBillTo } from "@/lib/quoteBillTo";
import { isModuleEnabled, requireModuleEnabled } from "@/lib/modules/enabled";
import { deliverQuote, QUOTE_GONE, type DeliveryEvidence } from "@/lib/quoteDelivery";
import { getRegionalSettings } from "@/lib/settings";
import { withCurrency } from "@/lib/currencyRules";
import { emitDeliveryScheduledJourneyEvent } from "@/lib/leadJourneyEvents";
import { financeDeliveryRefusal } from "@/lib/dealFinance";
import { paymentsComeFromXero } from "@/lib/xero";
import { xeroOwnsPayments } from "@/lib/xeroInvoice";
import { invoiceStepOn } from "@/lib/deliveryInvoiceStep";

const MAX_FILE = 4 * 1024 * 1024;

/**
 * A Server Action needs the tenant scope bound around its whole body. Resolving
 * actingTenantId() inside the body is not enough under tenant enforcement: the
 * recovered scope from a nested helper does not propagate back up to later writes
 * in the action frame. Keep asActionResult outside the scope wrapper so a failure
 * while recovering the scope is still logged and returned with a reference.
 */
function asFulfilmentAction(
  body: () => Promise<void | ActionResult>,
  options: { scope?: string; context?: string; tenantId?: string | null } = {},
): Promise<ActionResult> {
  return asActionResult(() => withActingStaffScope(body), options);
}

async function attachStageDocument(
  quoteId: string,
  contactId: string | null,
  tag: string,
  fileName: string,
  file: File,
  userId: string,
  /** The QUOTE's owner, verbatim — this paperwork is the quote's, not the clerk's. */
  tenantId: string | null,
): Promise<string> {
  const buffer = Buffer.from(await file.arrayBuffer());
  const storedName = await saveFile(buffer, file.name || fileName, file.type || "application/pdf", tenantId);
  try {
    const document = await prisma.document.create({
      data: {
        tenantId,
        fileName,
        storedName,
        mimeType: file.type || "application/pdf",
        sizeBytes: file.size,
        contactId,
        quoteId,
        tag,
        uploadedById: userId,
      },
      select: { id: true },
    });
    return document.id;
  } catch (error) {
    await deleteFile(storedName).catch(async (cleanupError) => {
      await logError(
        "delivery-photo-cleanup",
        cleanupError,
        `quote=${quoteId} original-write-failure=true`,
        { tenantId, alert: false },
      );
    });
    throw error;
  }
}

/**
 * Money and a delivery date belong to a LIVE, ACCEPTED quote only: not a draft, sent, declined or cancelled one,
 * and not one in the trash or replaced by a revision. `markInvoiced` always required "accepted", and the deposit
 * required an invoice, so this used to hold by implication — until a workspace could switch the invoice step off
 * (review of #1247). Said outright now, and re-checked under the quote's lock.
 */
const LIVE_ACCEPTED = { status: "accepted", deletedAt: null, supersededAt: null } as const;
function refuseUnlessLiveAccepted(quote: { status: string; deletedAt: Date | null; supersededAt: Date | null }, what: string): void {
  if (quote.deletedAt) refuse("This quote is in the trash — restore it first.");
  if (quote.supersededAt) refuse("This quote was replaced by a newer revision — use that one.");
  if (quote.status !== "accepted") refuse(`Only an accepted quote can ${what} — this one is ${quote.status}.`);
}

function pickFile(formData: FormData): File | null {
  const file = formData.get("file");
  return file && typeof file === "object" && (file as File).size > 0 ? (file as File) : null;
}

/**
 * A required rand amount, stored as integer cents like every other amount — read
 * STRICTLY (moneyInput.ts): "1 000,50" is R1 000,50, never R100 050, and an
 * amount whose meaning would have to be guessed is refused (review of #924).
 */
function depositCents(formData: FormData, currency: string): number {
  const raw = String(formData.get("amount") ?? "").trim();
  if (!raw) refuse("Enter the deposit amount received.");
  const parsed = parseMoneyInput(raw, currency);
  if (!parsed.ok) refuse(parsed.error);
  return parsed.cents;
}

export async function markInvoiced(quoteId: string, formData: FormData) {
  return asFulfilmentAction(async () => {
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();
    const quote = await prisma.quote.findFirst({
      where: { id: quoteId, tenantId },
      include: { contact: true },
    });
    if (!quote) refuse(QUOTE_GONE);
    if (quote.status !== "accepted") refuse("Only an accepted quote can be invoiced.");
    if (quote.invoicedAt) refuse("This quote has already been invoiced.");
    const file = pickFile(formData);
    if (!file) refuse("Choose a file to upload.");
    if (file.size > MAX_FILE) refuse("That file is larger than 4 MB.");
    await attachStageDocument(quoteId, quote.contactId, "invoice", `Invoice — Q-${quote.number}${file.name ? ` — ${file.name}` : ".pdf"}`, file, user.id, quote.tenantId);
    const updated = await prisma.quote.updateMany({
      where: { id: quoteId, tenantId },
      data: { invoicedAt: new Date() },
    });
    if (updated.count !== 1) refuse(QUOTE_GONE);
    await logAudit({
      action: "fulfilment.invoiced",
      summary: `Q-${quote.number} invoiced — invoice filed${quote.contact ? ` for ${contactName(quote.contact)}` : ""}`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
  });
}

export async function markDepositPaid(quoteId: string, formData: FormData) {
  return asFulfilmentAction(async () => {
    const moneyFmt = await getRegionalSettings();
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote) refuse(QUOTE_GONE);
    // A deposit is for a LIVE, ACCEPTED quote — checked here and again under the lock below (review of #1247:
    // with the invoice step off, "invoiced" no longer implied "accepted", so nothing else said so).
    refuseUnlessLiveAccepted(quote, "take a deposit");
    // Only where this workspace invoices on the board (deliveryInvoiceStep.ts) — the QUOTE's workspace.
    if (!quote.invoicedAt && (await invoiceStepOn(quote.tenantId))) refuse("Invoice this quote before recording a deposit.");
    if (quote.depositPaidAt) refuse("The deposit is already recorded.");
    const paymentsFromXero = await paymentsComeFromXero(tenantId);
    // The deposit is in the QUOTE's currency (multicurrency module) — read and said in it.
    const quoteFmt = withCurrency(moneyFmt, quote.currency);
    const amountCents = depositCents(formData, quoteFmt.currency);
    const file = pickFile(formData);
    if (!file) refuse("Choose a file to upload.");
    if (file.size > MAX_FILE) refuse("That file is larger than 4 MB.");
    const buffer = Buffer.from(await file.arrayBuffer());
    const mimeType = file.type || "application/pdf";
    const fileName = `Proof of payment — Q-${quote.number}${file.name ? ` — ${file.name}` : ".pdf"}`;
    // THE PROOF IS FILED WITH THE DEPOSIT, OR NOT AT ALL (review of #924).
    //
    // The deposit and the payments recorded on the deal are ONE balance
    // (quoteLedger.ts): with R80 000 already paid on a R100 000 invoice, a R30 000
    // deposit would take it past paid — and that can change at any moment before
    // the quote is locked. A blob cannot join a transaction, so the proof is
    // STAGED first under a fresh key nothing names; its Document row is created
    // INSIDE the locked transaction that checks the balance and records the
    // deposit. Refused — a payment landed meanwhile, someone else recorded the
    // deposit first — and the row never exists, and the staged file is deleted
    // once a fresh query proves nothing names it (stagedEvidence.ts, the
    // delivery-evidence pattern). Nothing is uploaded or filed outside this.
    await withStagedEvidence(
      {
        save: (bytes, originalName, type) => saveFile(bytes, originalName, type, quote.tenantId),
        isUnreferenced: (storedName) => signedPdfIsSafeToDelete(storedName, quote.tenantId),
        remove: deleteFile,
        // Counts and the quote number only — never a key, file name or customer.
        onRetained: ({ retained, deleteFailed }) =>
          logError(
            "deposit-proof-cleanup",
            new Error(`Deposit refused or unconfirmed: ${retained} proof file(s) kept (referenced, or not provably unreferenced), ${deleteFailed} unreferenced file(s) could not be deleted`),
            `quote=Q-${quote.number}`,
            { tenantId: quote.tenantId, alert: false },
          ),
      },
      (stage) => stage({ buffer, originalName: file.name || "proof-of-payment.pdf", mimeType, fileName, tag: "pop" }),
      (_proof, documents) =>
        prisma.$transaction(async (tx) => {
          const ledger = await lockQuoteLedger(tx, quoteId, tenantId);
          if (!ledger) refuse(QUOTE_GONE);
          // Its LIVE status, under the lock: a cancellation that landed while the proof was staged wins.
          refuseUnlessLiveAccepted(ledger.quote, "take a deposit");
          if (ledger.quote.depositPaidAt) refuse("The deposit is already recorded.");
          // Payments come from Xero (2026-11-11): an invoice in Xero takes its deposit from there.
          const xeroOwns = xeroOwnsPayments(ledger.quote, paymentsFromXero);
          if (xeroOwns) refuse(xeroOwns);
          assertDepositFits(ledger, amountCents, formatZAR);
          for (const document of documents) {
            // The QUOTE's owner, verbatim — this paperwork is the quote's, not the clerk's.
            await tx.document.create({
              data: {
                tenantId: quote.tenantId,
                fileName: document.fileName,
                storedName: document.storedName,
                mimeType: document.mimeType,
                sizeBytes: document.sizeBytes,
                contactId: quote.contactId,
                quoteId,
                tag: document.tag,
                uploadedById: user.id,
              },
            });
          }
          const updated = await tx.quote.updateMany({
            where: { id: quoteId, tenantId, ...LIVE_ACCEPTED },
            data: { depositPaidAt: new Date(), depositPaidCents: amountCents },
          });
          if (updated.count !== 1) refuse(QUOTE_GONE);
        }),
    );
    await logAudit({
      action: "fulfilment.deposit_paid",
      summary: `Q-${quote.number} deposit of ${formatZAR(amountCents, quoteFmt)} received — proof of payment filed`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
  });
}

/** Correct the recorded deposit amount — a typo must not be permanent. Audited old → new. */
export async function correctDepositAmount(quoteId: string, formData: FormData) {
  return asFulfilmentAction(async () => {
    const moneyFmt = await getRegionalSettings();
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote) refuse(QUOTE_GONE);
    if (!quote.depositPaidAt) refuse("Record the deposit before correcting its amount.");
    const quoteFmt = withCurrency(moneyFmt, quote.currency);
    const amountCents = depositCents(formData, quoteFmt.currency);
    if (amountCents === quote.depositPaidCents) return { success: "That is already the recorded amount" };
    // Correcting the deposit UP can take the invoice past paid just as recording
    // it can, so it goes through the same locked check (quoteLedger.ts).
    const paymentsFromXero = await paymentsComeFromXero(tenantId);
    const updated = await prisma.$transaction(async (tx) => {
      const ledger = await lockQuoteLedger(tx, quoteId, tenantId);
      if (!ledger) refuse(QUOTE_GONE);
      if (!ledger.quote.depositPaidAt) refuse("Record the deposit before correcting its amount.");
      // From Xero: corrected there, then Refresh — a correction here would be undone by the next one.
      const xeroOwns = xeroOwnsPayments(ledger.quote, paymentsFromXero);
      if (xeroOwns) refuse(xeroOwns);
      assertDepositFits(ledger, amountCents, formatZAR);
      return tx.quote.updateMany({
        where: { id: quoteId, tenantId },
        data: { depositPaidCents: amountCents },
      });
    });
    if (updated.count !== 1) refuse(QUOTE_GONE);
    await logAudit({
      action: "fulfilment.deposit_amount_corrected",
      summary: `Q-${quote.number} deposit amount changed from ${quote.depositPaidCents == null ? "not recorded" : formatZAR(quote.depositPaidCents, quoteFmt)} to ${formatZAR(amountCents, quoteFmt)}`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
  });
}

/**
 * Replace a wrong invoice or proof of payment. The new file is filed exactly as
 * the original was (same private storage helper, same quote ownership); the old
 * one is NOT deleted — it is marked as replaced by the new one, the repository's
 * versioning link, so it stays in the quote's document history.
 */
async function replaceStageDocument(quoteId: string, formData: FormData, kind: "invoice" | "pop") {
  return asFulfilmentAction(async () => {
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote) refuse(QUOTE_GONE);
    const label = kind === "invoice" ? "invoice" : "proof of payment";
    if (kind === "invoice" ? !quote.invoicedAt : !quote.depositPaidAt) refuse(`There is no ${label} on this quote to replace yet.`);
    const file = pickFile(formData);
    if (!file) refuse("Choose a file to upload.");
    if (file.size > MAX_FILE) refuse("That file is larger than 4 MB.");
    const previous = await prisma.document.findMany({
      where: { quoteId, tenantId: quote.tenantId, tag: kind, replacedById: null },
      select: { id: true },
    });
    const title = kind === "invoice" ? `Invoice — Q-${quote.number}` : `Proof of payment — Q-${quote.number}`;
    const nextId = await attachStageDocument(quoteId, quote.contactId, kind, `${title}${file.name ? ` — ${file.name}` : ".pdf"}`, file, user.id, quote.tenantId);
    if (previous.length) {
      await prisma.document.updateMany({
        where: { id: { in: previous.map((doc) => doc.id) }, quoteId },
        data: { replacedById: nextId },
      });
    }
    await logAudit({
      action: kind === "invoice" ? "fulfilment.invoice_replaced" : "fulfilment.pop_replaced",
      summary: `Q-${quote.number} ${label} replaced — the previous file is kept in the quote's document history`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
    revalidatePath("/documents");
  });
}

export async function replaceInvoice(quoteId: string, formData: FormData) {
  return replaceStageDocument(quoteId, formData, "invoice");
}

export async function replaceProofOfPayment(quoteId: string, formData: FormData) {
  return replaceStageDocument(quoteId, formData, "pop");
}

export async function scheduleDelivery(quoteId: string, formData: FormData) {
  return asFulfilmentAction(async () => {
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();
    const quote = await prisma.quote.findFirst({
      where: { id: quoteId, tenantId },
      include: { contact: true, lead: { include: { product: true } }, items: true },
    });
    if (!quote) refuse(QUOTE_GONE);
    refuseUnlessLiveAccepted(quote, "be scheduled for delivery");
    if (!quote.depositPaidAt) refuse("Record the deposit before scheduling delivery.");
    if (quote.deliveryScheduledFor) refuse("Delivery is already scheduled.");
    // A financed quote is delivered once the finance house has approved it (dealFinanceRules.financeBlocksDelivery).
    const financeHold = await financeDeliveryRefusal(tenantId, quote.id);
    if (financeHold) refuse(financeHold);
    const dateRaw = String(formData.get("date") ?? "").trim();
    if (!dateRaw) refuse("Choose a delivery date.");
    const when = new Date(dateRaw);
    if (isNaN(when.getTime())) refuse("That delivery date is not valid.");
    const file = pickFile(formData);
    if (file && file.size > MAX_FILE) refuse("That delivery paperwork is larger than 4 MB.");
    if (file) {
      await attachStageDocument(quoteId, quote.contactId, "delivery-note", `Delivery paperwork — Q-${quote.number} — ${file.name}`, file, user.id, quote.tenantId);
    }
    const model = quote.lead?.product?.name ?? quote.items[0]?.description ?? "vehicle";
    const who = quoteBillTo(quote, await loadBillToFleet(prisma, quote.fleetId)).name;
    const activityTenantId = await customerRecordTenantId({ contactId: quote.contactId, leadId: quote.leadId });
    // BOOKED ONCE (review of #939): the day is claimed only while none is booked, and its workshop-calendar entry is
    // made in the same transaction — two Schedules at once (two clicks, two DAX Confirms) make one booking, one entry.
    await prisma.$transaction(async (tx) => {
      const updated = await tx.quote.updateMany({
        // Still live and accepted at the moment of booking — a cancellation meanwhile books nothing.
        where: { id: quoteId, tenantId, deliveryScheduledFor: null, deliveredAt: null, ...LIVE_ACCEPTED },
        data: { deliveryScheduledFor: when },
      });
      if (updated.count !== 1) refuse("Delivery is already scheduled, or the quote changed meanwhile — refresh the board.");
      await tx.activity.create({
        data: {
          type: "todo",
          category: "workshop",
          summary: `🚚 Delivery — ${model} to ${who}`,
          note: `Fulfilment of quote Q-${quote.number}.`,
          dueDate: when,
          assignedToId: user.id,
          createdById: user.id,
          contactId: quote.contactId,
          leadId: quote.leadId,
          tenantId: activityTenantId,
        },
      });
    });
    await logAudit({
      action: "fulfilment.delivery_scheduled",
      summary: `Q-${quote.number} delivery scheduled for ${when.toLocaleDateString("en-ZA")} — on the workshop calendar`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    // Journeys on "Delivery is scheduled or moved" start now, with {{delivery_date}} = this day. Never rejects.
    await emitDeliveryScheduledJourneyEvent(quote, when, false);
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
    revalidatePath("/workshop-calendar");
  });
}

/**
 * Move a scheduled delivery to another day. The workshop-calendar entry that
 * scheduleDelivery created moves with it (matched by the note it wrote, which is
 * the only link it has), and the change is audited old → new.
 */
export async function rescheduleDelivery(quoteId: string, formData: FormData) {
  return asFulfilmentAction(async () => {
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote) refuse(QUOTE_GONE);
    const previous = quote.deliveryScheduledFor;
    if (!previous) refuse("Schedule the delivery before rescheduling it.");
    // No finance check here, on purpose: moving the day hands nothing over — a deal whose finance was declined after
    // booking must still be movable (pushed out while it is sorted). The handover itself refuses (quoteDelivery.ts).
    if (quote.deliveredAt) refuse("This delivery has already been completed.");
    const dateRaw = String(formData.get("date") ?? "").trim();
    if (!dateRaw) refuse("Choose the new delivery date.");
    const when = new Date(dateRaw);
    if (isNaN(when.getTime())) refuse("That delivery date is not valid.");
    if (when.getTime() === previous.getTime()) return { success: "That is already the delivery date" };
    // Conditional on the date we read, so two people rescheduling at once cannot
    // silently overwrite each other — the second is told to refresh.
    const updated = await prisma.quote.updateMany({
      where: { id: quoteId, tenantId, deliveredAt: null, deliveryScheduledFor: previous },
      data: { deliveryScheduledFor: when },
    });
    if (updated.count !== 1) refuse("The delivery changed while you were rescheduling it. Refresh and try again.");
    await prisma.activity.updateMany({
      where: {
        note: `Fulfilment of quote Q-${quote.number}.`,
        dueDate: previous,
        status: "planned",
        contactId: quote.contactId,
        leadId: quote.leadId,
      },
      data: { dueDate: when },
    });
    await logAudit({
      action: "fulfilment.delivery_rescheduled",
      summary: `Q-${quote.number} delivery moved from ${previous.toLocaleDateString("en-ZA")} to ${when.toLocaleDateString("en-ZA")}`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    // The same trigger, for the NEW day: the customer hears the date that now stands. Never rejects.
    await emitDeliveryScheduledJourneyEvent(quote, when, true);
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
    revalidatePath("/workshop-calendar");
  });
}

export type StagedDeliveryPhoto = { url: string };

export async function registerDeliveryPhotos(
  quoteId: string,
  staged: StagedDeliveryPhoto[],
): Promise<ActionResult> {
  const failureLog: { scope: string; context: string; tenantId?: string | null } = {
    scope: "delivery-photo-finalize",
    context: `quote=${quoteId}`,
  };
  return asFulfilmentAction(async () => {
    const tenantId = await actingTenantId();
    failureLog.tenantId = tenantId;
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    if (!(await isModuleEnabled("automotive"))) refuse("The automotive pack is switched off.");
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote?.tenantId) refuse(QUOTE_GONE);

    const urls = [...new Set(staged.map((item) => String(item.url ?? "").trim()).filter(Boolean))];
    if (urls.length === 0) refuse("Choose at least one photo.");
    if (urls.length > MAX_PHOTOS) refuse(`Upload up to ${MAX_PHOTOS} delivery photos at a time.`);

    // One definition, used to admit the photo AND to bound the cleanup below.
    // Two copies of this string would let the two checks drift apart.
    const ownPrefix = `uploads/${quote.tenantId}/delivery/${quote.id}/`;
    let saved = 0;
    let failed = 0;
    for (const [index, url] of urls.entries()) {
      try {
        const blob = await assertOwnedBlob(url, quote.tenantId);
        if (!blob.contentType.startsWith("image/")) throw new Error("Stored delivery evidence is not an image.");
        if (blob.size <= 0 || blob.size > MAX_FILE) throw new Error("Stored delivery photo is outside the 4 MB limit.");
        if (!blob.pathname.startsWith(ownPrefix)) {
          throw new Error("Stored delivery photo is not bound to this quote.");
        }
        await prisma.document.create({
          data: {
            tenantId: quote.tenantId,
            fileName: `Delivery photo — Q-${quote.number} — ${index + 1}`,
            storedName: url,
            mimeType: blob.contentType,
            sizeBytes: blob.size,
            contactId: quote.contactId,
            quoteId,
            tag: "delivery-photo",
            uploadedById: user.id,
          },
        });
        saved++;
      } catch (error) {
        failed++;
        await logError(
          "delivery-photo-finalize",
          error,
          `quote=${quoteId} photo=${index + 1}/${urls.length}`,
          { tenantId: quote.tenantId, alert: false },
        );
        // NOT deleteFile(url). The failure being handled here may be that the
        // URL belongs to ANOTHER workspace, and deleteFile has no tenant check —
        // it would delete with our own credentials, undoing the refusal that put
        // us in this catch. deleteOwnedBlob re-proves ownership and the record
        // binding first, and refuses instead of deleting when either fails.
        await deleteOwnedBlob(url, quote.tenantId, ownPrefix).catch(async (cleanupError) => {
          await logError("delivery-photo-cleanup", cleanupError, `quote=${quoteId} photo=${index + 1}`, {
            tenantId: quote.tenantId,
            alert: false,
          });
        });
      }
    }
    if (saved === 0) {
      refuse("The photos were uploaded but could not be filed. See Settings → System Log under delivery-photo-finalize.");
    }
    await logAudit({
      action: "fulfilment.photos",
      summary: `${saved} delivery photo${saved === 1 ? "" : "s"} added to Q-${quote.number}`,
      contactId: quote.contactId,
      leadId: quote.leadId,
      user,
    });
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
    return {
      success: failed
        ? `${saved} photo${saved === 1 ? "" : "s"} uploaded — ${failed} failed and were logged`
        : `${saved} photo${saved === 1 ? "" : "s"} uploaded`,
    };
  }, failureLog);
}

export async function uploadDeliveryPhotos(quoteId: string, formData: FormData) {
  // Server Actions do not inherit the page's tenant scope. Resolve the acting
  // workspace before any operation that can fail and share this mutable options
  // object with asActionResult, so the eventual ErrorLog row is visible in that
  // workspace rather than being filed as an unattributed platform error.
  const failureLog: { scope: string; context: string; tenantId?: string | null } = {
    scope: "delivery-photo-upload",
    context: `quote=${quoteId}`,
  };
  return asFulfilmentAction(async () => {
    const tenantId = await actingTenantId();
    failureLog.tenantId = tenantId;
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    if (!(await isModuleEnabled("automotive"))) refuse("The automotive pack is switched off.");
    const quote = await prisma.quote.findFirst({ where: { id: quoteId, tenantId } });
    if (!quote) refuse(QUOTE_GONE);
    const files = formData.getAll("files").filter(
      (file): file is File => typeof file === "object" && (file as File).size > 0
    );
    if (files.length === 0) refuse("Choose at least one photo.");

    const accepted = files.filter((file) => file.size <= MAX_FILE && file.type.startsWith("image/"));
    if (accepted.length === 0) {
      refuse("None of those files could be used — photos must be images under 4 MB.");
    }
    const payload = checkUploadPayload(accepted.slice(0, MAX_PHOTOS).map((file) => file.size), {
      maxPhotos: MAX_PHOTOS,
      maxPerFile: MAX_FILE,
    });
    if (!payload.ok) refuse(payload.reason);

    let saved = 0;
    let failed = 0;
    for (const [index, file] of accepted.slice(0, MAX_PHOTOS).entries()) {
      try {
        await attachStageDocument(quoteId, quote.contactId, "delivery-photo", `Delivery photo — Q-${quote.number} — ${file.name}`, file, user.id, quote.tenantId);
        saved++;
      } catch (error) {
        failed++;
        await logError(
          "delivery-photo-upload",
          error,
          `quote=${quoteId} photo=${index + 1}/${Math.min(accepted.length, MAX_PHOTOS)} type=${file.type || "unknown"} bytes=${file.size}`,
          { tenantId: quote.tenantId, alert: false },
        );
      }
    }
    if (saved === 0) {
      refuse("The photos could not be stored. The technical reason is now available in Settings → System Log under delivery-photo-upload.");
    }
    const rejected = files.length - accepted.length;
    const overCap = Math.max(0, accepted.length - MAX_PHOTOS);
    const skipped = rejected + overCap + failed;
    if (saved > 0) {
      await logAudit({
        action: "fulfilment.photos",
        summary: `${saved} delivery photo${saved !== 1 ? "s" : ""} added to Q-${quote.number}`,
        contactId: quote.contactId,
        leadId: quote.leadId,
        user,
      });
    }
    revalidatePath("/deliveries"); revalidatePath("/invoices");
    revalidatePath(`/quotes/${quoteId}`);
    return {
      success:
        skipped > 0
          ? `${saved} photo${saved === 1 ? "" : "s"} uploaded — ${skipped} skipped (not an image, over 4 MB, or past the ${MAX_PHOTOS}-photo limit)`
          : `${saved} photo${saved === 1 ? "" : "s"} uploaded`,
    };
  }, failureLog);
}

/**
 * The Deliveries board's "Mark delivered". Authorises, then hands over to the
 * ONE delivery (lib/quoteDelivery.ts → deliverQuote), which the stock page's
 * "Complete delivery" also uses — so the quote, its stock units and the
 * customer's vehicles end up the same whichever button was pressed.
 *
 * THIS IS AN EXPORTED SERVER ACTION, WHICH IS A PUBLIC POST ENDPOINT, AND ITS
 * ARGUMENTS COME FROM THE CLIENT. A stale form, or a hand-made request, can
 * call this directly, whatever the screen was showing.
 *
 * So it carries nothing that matters. The guided handover's gate, the checklist
 * runs and the customer's signature are decided in deliverQuote, against the
 * database, for every caller — read from the delivery note the customer signed
 * (lib/deliveryNoteSigning.ts). The runs used to be this action's third
 * argument and the signature a field of its form; neither exists any more. What
 * the form may add is an uploaded copy of the note and, where the customer did
 * not sign, who handed over and the built-in ticks.
 *
 * That paperwork is STAGED by the `collectEvidence` callback, which
 * deliverQuote runs only AFTER every gate. Staging uploads the blob only; the
 * Document rows are written inside the delivery transaction. If the delivery
 * fails after staging, each uploaded blob is deleted only when a fresh query
 * proves no Document row names it; otherwise — including a commit whose
 * acknowledgement was lost — it is kept, and the count is logged.
 */
export async function markDelivered(quoteId: string, formData: FormData): Promise<ActionResult> {
  return asFulfilmentAction(async () => {
    await requireModuleEnabled("automotive");
    const user = await requireQuoteAccess(quoteId, "deliveries.manage");
    const tenantId = await actingTenantId();

    // Read-only checks before handing over, so an oversized file is refused
    // before any gate or write.
    const file = pickFile(formData);
    if (file && file.size > MAX_FILE) refuse("That delivery note is larger than 4 MB.");

    return deliverQuote({
      quoteId,
      tenantId,
      user,
      // Files are STAGED, not filed: `stage` uploads the blob only. deliverQuote
      // creates the Document rows inside the delivery transaction and deletes
      // these blobs if the delivery fails, so a refused delivery keeps nothing.
      collectEvidence: async (quote, stage): Promise<DeliveryEvidence> => {
        if (file) {
          await stage({
            buffer: Buffer.from(await file.arrayBuffer()),
            originalName: file.name || "delivery-note.pdf",
            mimeType: file.type || "application/pdf",
            fileName: `Delivery note — Q-${quote.number} — ${file.name}`,
            tag: "delivery-note",
          });
        }

        // Used only where the customer did not sign (a delivery confirmed without
        // a signature, which has always been allowed where no guided handover is
        // set up). With a signed note, deliverQuote reads both from the note.
        const deliveredByName = String(formData.get("deliveredByName") ?? "").trim() || null;
        let deliveryChecklist: object | undefined;
        try {
          const parsed = JSON.parse(String(formData.get("checklist") ?? ""));
          if (parsed && typeof parsed === "object") deliveryChecklist = parsed;
        } catch {}
        return { deliveredByName, deliveryChecklist };
      },
    });
  });
}
