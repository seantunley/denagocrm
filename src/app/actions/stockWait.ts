"use server";

import { revalidatePath } from "next/cache";
import { asActionResult, refuse } from "@/lib/actionResult";
import { withActingStaffScope } from "@/lib/actingScope";
import { actingTenantId } from "@/lib/actingTenant";
import { prisma } from "@/lib/db";
import { requireTenantOwner } from "@/lib/auth";
import { requireQuoteAccess } from "@/lib/permissions";
import { requireModuleEnabled, isModuleEnabled } from "@/lib/modules/enabled";
import { logAudit } from "@/lib/audit";
import { putWorkspaceSetting } from "@/lib/settings";
import { formatDate } from "@/lib/format";
import { PREP_DAYS_KEY, PREP_DAY_CHOICES } from "@/lib/stockWait";
import { QUOTE_GONE } from "@/lib/quoteDelivery";

function refresh(quoteId: string) {
  revalidatePath("/deliveries");
  revalidatePath(`/quotes/${quoteId}`);
}

/**
 * "Waiting on stock" — set it, or change its date (stockWait.ts). The expected date may be left empty when the
 * supplier hasn't given one. With the Suppliers module on, the supplier is one of this workspace's suppliers.
 */
export async function markWaitingOnStock(quoteId: string, formData: FormData) {
  return asActionResult(() =>
    withActingStaffScope(async () => {
      await requireModuleEnabled("automotive");
      const user = await requireQuoteAccess(quoteId, "deliveries.manage");
      const tenantId = await actingTenantId();
      const quote = await prisma.quote.findFirst({
        where: { id: quoteId, tenantId, deletedAt: null },
        select: { id: true, number: true, status: true, deliveredAt: true, stockWaitingSince: true, contactId: true, leadId: true },
      });
      if (!quote) refuse(QUOTE_GONE);
      if (quote.status !== "accepted") refuse("Only an accepted quote is on the Deliveries board.");
      if (quote.deliveredAt) refuse("This one has already been delivered.");

      const dateRaw = String(formData.get("expectedAt") ?? "").trim();
      const expectedAt = dateRaw ? new Date(dateRaw) : null;
      if (expectedAt && isNaN(expectedAt.getTime())) refuse("That expected date is not valid.");

      let supplier: string | null = null;
      const vendorId = String(formData.get("vendorId") ?? "").trim();
      if (vendorId) {
        if (!(await isModuleEnabled("suppliers"))) refuse("Suppliers are switched off for this workspace.");
        const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, tenantId, deletedAt: null }, select: { name: true } });
        if (!vendor) refuse("Choose one of your suppliers.");
        supplier = vendor.name;
      } else {
        supplier = String(formData.get("supplier") ?? "").trim().slice(0, 120) || null;
      }
      const reference = String(formData.get("reference") ?? "").trim().slice(0, 80) || null;

      const updated = await prisma.quote.updateMany({
        where: { id: quoteId, tenantId, deliveredAt: null },
        data: { stockWaitingSince: quote.stockWaitingSince ?? new Date(), stockExpectedAt: expectedAt, stockSupplier: supplier, stockReference: reference },
      });
      if (updated.count !== 1) refuse(QUOTE_GONE);
      const when = expectedAt ? `expected ${formatDate(expectedAt)}` : "no date from the supplier yet";
      await logAudit({
        action: quote.stockWaitingSince ? "fulfilment.stock_eta_changed" : "fulfilment.waiting_on_stock",
        summary: `Q-${quote.number} ${quote.stockWaitingSince ? "stock date updated" : "waiting on stock"} — ${when}${supplier ? ` from ${supplier}` : ""}${reference ? ` (order ${reference})` : ""}`,
        contactId: quote.contactId,
        leadId: quote.leadId,
        user,
      });
      refresh(quoteId);
    }),
  );
}

/** "Stock's in": the by-hand wait ends, and the deal moves on to Ready to schedule (or stays booked). */
export async function stockIsIn(quoteId: string) {
  return asActionResult(() =>
    withActingStaffScope(async () => {
      await requireModuleEnabled("automotive");
      const user = await requireQuoteAccess(quoteId, "deliveries.manage");
      const tenantId = await actingTenantId();
      const quote = await prisma.quote.findFirst({
        where: { id: quoteId, tenantId, deletedAt: null },
        select: { number: true, stockWaitingSince: true, contactId: true, leadId: true },
      });
      if (!quote) refuse(QUOTE_GONE);
      if (!quote.stockWaitingSince) refuse("This deal isn't marked as waiting on stock.");
      await prisma.quote.updateMany({
        where: { id: quoteId, tenantId },
        data: { stockWaitingSince: null, stockExpectedAt: null, stockSupplier: null, stockReference: null },
      });
      await logAudit({ action: "fulfilment.stock_in", summary: `Q-${quote.number} stock is in`, contactId: quote.contactId, leadId: quote.leadId, user });
      refresh(quoteId);
    }),
  );
}

/** Settings → Quotes: prep days between the stock arriving and the earliest sensible delivery. Owner, per workspace. */
export async function savePrepDays(formData: FormData) {
  return asActionResult(() =>
    withActingStaffScope(async () => {
      const user = await requireTenantOwner();
      const days = Number(formData.get("prepDays"));
      if (!(PREP_DAY_CHOICES as readonly number[]).includes(days)) refuse("Choose the number of prep days.");
      const tenantId = await actingTenantId();
      await putWorkspaceSetting(tenantId, PREP_DAYS_KEY, String(days));
      await logAudit({ action: "settings.delivery_prep_days", summary: `Delivery prep days set to ${days}`, user });
      revalidatePath("/settings");
      revalidatePath("/deliveries");
    }),
  );
}
