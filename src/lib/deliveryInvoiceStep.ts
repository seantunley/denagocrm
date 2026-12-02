import { getWorkspaceSetting } from "./settings";
import { actingTenantId } from "./actingTenant";

/**
 * Does this workspace invoice on the Deliveries board before taking the deposit?
 *
 * Off = it invoices outside the CRM, so an accepted quote goes straight to "awaiting deposit" — the deposit and
 * its proof of payment are still recorded against the deal (Sean, 2026-12-02). Absent or unreadable = on, which
 * is how every workspace worked before the switch.
 */
export const INVOICE_STEP_KEY = "DELIVERY_INVOICE_STEP";

export async function invoiceStepOn(tenantId: string | null | undefined): Promise<boolean> {
  if (!tenantId) return true;
  return (await getWorkspaceSetting(tenantId, INVOICE_STEP_KEY).catch(() => null)) !== "off";
}

/** The same, for the workspace the request is acting in. */
export async function actingInvoiceStepOn(): Promise<boolean> {
  return invoiceStepOn(await actingTenantId().catch(() => null));
}
