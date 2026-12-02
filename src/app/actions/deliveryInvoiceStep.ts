"use server";

import { revalidatePath } from "next/cache";
import { asActionResult, refuse } from "@/lib/actionResult";
import { withActingStaffScope } from "@/lib/actingScope";
import { actingTenantId } from "@/lib/actingTenant";
import { requireTenantOwner } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { putWorkspaceSetting } from "@/lib/settings";
import { INVOICE_STEP_KEY } from "@/lib/deliveryInvoiceStep";

/** Settings → Quotes: whether the Deliveries board has an invoice step. The workspace owner's call, for their own workspace. */
export async function saveInvoiceStep(formData: FormData) {
  return asActionResult(() =>
    withActingStaffScope(async () => {
      const user = await requireTenantOwner();
      const value = String(formData.get("invoiceStep") ?? "");
      if (value !== "on" && value !== "off") refuse("Choose On or Off.");
      const tenantId = await actingTenantId();
      await putWorkspaceSetting(tenantId, INVOICE_STEP_KEY, value);
      await logAudit({
        action: "settings.invoice_step",
        summary: value === "off" ? "Deliveries invoice step switched off — deposits are recorded without an invoice" : "Deliveries invoice step switched on",
        user,
      });
      revalidatePath("/settings");
      revalidatePath("/deliveries");
    }),
  );
}
