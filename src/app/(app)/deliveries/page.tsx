import Link from "next/link";
import { SaveForm, SaveButton } from "@/components/SaveForm";
import { Truck, FileText, Wallet, CalendarClock, PackageCheck, ArrowRight, CheckCircle2, PanelRightOpen } from "lucide-react";
import DirectPhotoUploader from "@/components/DirectPhotoUploader";
import { prisma } from "@/lib/db";
import {
  markInvoiced,
  markDepositPaid,
  scheduleDelivery,
  rescheduleDelivery,
  replaceInvoice,
  replaceProofOfPayment,
  correctDepositAmount,
} from "@/app/actions/fulfilment";
import ModalTrigger from "@/components/Modal";
import ProofOfDelivery from "@/components/ProofOfDelivery";
import { currencySymbol, formatDate, formatZAR, type MoneyFormat } from "@/lib/format";
import { withCurrency } from "@/lib/currencyRules";
import { loadBillToFleets, quoteBillTo } from "@/lib/quoteBillTo";
import { quotePrintLinks } from "@/lib/quotePrintLinks";
import { quotePricing } from "@/lib/pricing";
import { WorkspaceHero } from "@/components/workspace-hero";
import {
  getAccessibleQuoteIds,
  hasPermission,
  requireAnyPermission,
} from "@/lib/permissions";
import {
  DesktopOnly,
  MobileOnly,
  MobileSection,
  MobileStatPair,
  MobileWorkspaceHeader,
} from "@/components/mobile-workspace";
import ChecklistCard from "@/components/checklists/ChecklistCard";
import GuidedDeliveryCompletion from "@/components/checklists/GuidedDeliveryCompletion";
import { deliveryHandoverReadiness, handoverRunSelection } from "@/lib/checklists/deliveryHandover";
import { runsForHost, templatesForHostRecord } from "@/lib/checklists/store";
import { deliveryNoteState } from "@/lib/deliveryNoteSigning";
import { deliveryNoteSigning, type DeliveryNoteSigning } from "@/components/signing/deliveryNoteSigning";
import { getRegionalSettings, resolveIntegrationField } from "@/lib/settings";
import XeroInvoiceControl from "@/components/XeroInvoiceControl";
import { xeroOwnsPayments, xeroStatusLabel } from "@/lib/xeroInvoice";
import { paymentsComeFromXero } from "@/lib/xero";
import { isModuleEnabled } from "@/lib/modules/enabled";
import { actingTenantId } from "@/lib/actingTenant";
import { actingInvoiceStepOn } from "@/lib/deliveryInvoiceStep";
import { getCompanyProfile } from "@/lib/companyProfile";
import VendorDeliveries from "@/components/deliveries/VendorDeliveries";
import { StockChip, StockWaitCardActions, WaitingOnStockStrip, type StripRow } from "@/components/deliveries/StockWait";
import { prepDaysFor, stockWaitsFor } from "@/lib/stockWaitLoader";
import { johannesburgDateKey } from "@/lib/activityDay";

export const metadata = { title: "Deliveries" };

/**
 * The columns are what stands between the sale and the handover (Sean, 2026-11-11:
 * "too much stuff is happening around that deliveries board"): money first —
 * invoiced AND deposit in, as one step — then the date, then the day itself. Each
 * card shows ONE next step; everything else is behind its Details button. The full
 * money picture (totals, paid, owing, Xero) is the Invoices page.
 */
type Col = "payment" | "schedule" | "deliver" | "delivered";

const columns: {
  key: Col;
  title: string;
  hint: string;
  accent: string;
  icon: React.ReactNode;
}[] = [
  { key: "payment", title: "Awaiting payment", hint: "Invoice it, then the deposit", accent: "#f59e0b", icon: <Wallet className="size-3.5" /> },
  { key: "schedule", title: "Ready to schedule", hint: "Paid — pick the delivery date", accent: "#a855f7", icon: <CalendarClock className="size-3.5" /> },
  { key: "deliver", title: "Scheduled", hint: "Hand it over on the day", accent: "#10b981", icon: <PackageCheck className="size-3.5" /> },
  { key: "delivered", title: "Delivered this month", hint: "Handed over — kept here until the month ends", accent: "#64748b", icon: <CheckCircle2 className="size-3.5" /> },
];

export default async function DeliveriesPage() {
  const user = await requireAnyPermission("deliveries.view", "deliveries.manage");
  const [quoteIds, canManage] = await Promise.all([
    getAccessibleQuoteIds(user),
    hasPermission(user, "deliveries.manage"),
  ]);
  const quotes = await prisma.quote.findMany({
    where: {
      status: "accepted",
      deliveredAt: null,
      supersededAt: null,
      ...(quoteIds === null ? {} : { id: { in: quoteIds } }),
    },
    // fees included: the board showed the line-items subtotal, so a quote with a
    // delivery charge appeared here for LESS than the customer was quoted.
    include: { contact: true, lead: { include: { product: true } }, items: true, fees: true },
    orderBy: { updatedAt: "asc" },
  });
  /**
   * Which column a quote belongs in.
   *
   * DECLARED HERE, ABOVE ITS FIRST USE, AND THAT IS THE WHOLE POINT.
   *
   * It used to live further down, next to the other render helpers, while the
   * checklist prefetch below called it. `const` is not hoisted — the binding
   * exists but is in the temporal dead zone until its declaration runs — so
   * `/deliveries` threw `ReferenceError: Cannot access 'colOf' before
   * initialization` on EVERY request, and the page never rendered for anyone.
   *
   * It read as an intermittent fault only because the error page gives an opaque
   * digest, so two attempts looked like two mysteries rather than one certainty.
   * The prefetch was added with the guided delivery checklists (#562); the
   * helper had always been below it, and nothing before that had reached up.
   */
  // Off = this workspace invoices outside the CRM: a card waits on its deposit only (deliveryInvoiceStep.ts).
  const invoiceStep = await actingInvoiceStepOn();
  const colOf = (quote: (typeof quotes)[number]): Col =>
    quote.deliveredAt ? "delivered" : (invoiceStep && !quote.invoicedAt) || !quote.depositPaidAt ? "payment" : !quote.deliveryScheduledFor ? "schedule" : "deliver";

  // Handed over since the 1st — the board's last column, so a delivery doesn't vanish the moment it's done.
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const delivered = await prisma.quote.findMany({
    where: {
      status: "accepted",
      deliveredAt: { gte: monthStart },
      supersededAt: null,
      ...(quoteIds === null ? {} : { id: { in: quoteIds } }),
    },
    include: { contact: true, lead: { include: { product: true } }, items: true, fees: true },
    orderBy: { deliveredAt: "desc" },
  });

  const checklistByQuote = new Map<string, {
    templates: Awaited<ReturnType<typeof templatesForHostRecord>>;
    runs: Awaited<ReturnType<typeof runsForHost>>;
    /** Whether the customer has signed this delivery's note yet. */
    signing: DeliveryNoteSigning;
  }>();
  if (canManage) {
    await Promise.all(quotes.filter((quote) => colOf(quote) === "deliver").map(async (quote) => {
      const [templates, runs, note] = await Promise.all([
        templatesForHostRecord("quote.delivery", quote.id),
        runsForHost("quote.delivery", quote.id),
        deliveryNoteState(quote.id),
      ]);
      checklistByQuote.set(quote.id, { templates, runs, signing: deliveryNoteSigning(note) });
    }));
  }
  // One batched, tenant-scoped lookup for the board — see lib/quoteBillTo.ts.
  const onBoard = [...quotes, ...delivered];
  const fleetsById = await loadBillToFleets(prisma, onBoard.map((quote) => quote.fleetId));
  const moneyFmt = await getRegionalSettings();
  const docs = await prisma.document.findMany({
    where: { quoteId: { in: onBoard.map((quote) => quote.id) }, deletedAt: null },
    select: { quoteId: true, tag: true },
  });
  const photoCount = (quoteId: string) =>
    docs.filter((document) => document.quoteId === quoteId && document.tag === "delivery-photo").length;
  const hasDoc = (quoteId: string, tag: string) =>
    docs.some((document) => document.quoteId === quoteId && document.tag === tag);

  // Stock-readiness signal: which allocated unit (if any) is furthest from handover.
  // Non-disruptive — the quote-fulfilment flow is unchanged; this just links the two.
  const stockUnits = await prisma.stockUnit.findMany({
    where: { soldQuoteId: { in: quotes.map((quote) => quote.id) }, deletedAt: null },
    select: { id: true, soldQuoteId: true, status: true },
  });
  const STOCK_RANK: Record<string, number> = { allocated: 0, pdi: 1, ready_for_delivery: 2, delivered: 3, sold: 3 };
  const stockByQuote = new Map<string, { status: string; unitId: string; count: number }>();
  for (const unit of stockUnits) {
    if (!unit.soldQuoteId) continue;
    const existing = stockByQuote.get(unit.soldQuoteId);
    if (!existing) stockByQuote.set(unit.soldQuoteId, { status: unit.status, unitId: unit.id, count: 1 });
    else {
      existing.count += 1;
      if ((STOCK_RANK[unit.status] ?? 0) < (STOCK_RANK[existing.status] ?? 0)) {
        existing.status = unit.status;
        existing.unitId = unit.id;
      }
    }
  }
  const STOCK_CHIP: Record<string, { label: string; cls: string }> = {
    allocated: { label: "Stock allocated", cls: "border-blue-500/30 bg-blue-500/10 text-blue-300" },
    pdi: { label: "In PDI", cls: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
    ready_for_delivery: { label: "Ready to hand over", cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
    delivered: { label: "Handed over", cls: "border-border bg-muted/40 text-muted-foreground" },
    sold: { label: "Handed over", cls: "border-border bg-muted/40 text-muted-foreground" },
  };

  // Delivery bookings with a transport supplier, from "Schedule delivery" on (Suppliers module only).
  const bookable = (await isModuleEnabled("suppliers")) ? quotes.filter((quote) => colOf(quote) === "schedule" || colOf(quote) === "deliver") : [];
  const tenantId = await actingTenantId();
  // "Send to Xero" appears once this workspace has connected a Xero organisation (Settings → Integrations).
  const xeroConnected = canManage && Boolean(await resolveIntegrationField(tenantId, "xero", "XERO_TENANT_ID"));
  // Payments come from Xero (2026-11-11): an invoice in Xero takes its deposit from there.
  const paymentsFromXero = await paymentsComeFromXero(tenantId);
  // Waiting on stock (lib/stockWait.ts): a paid deal whose stock isn't in sits in the collapsed strip, not a column.
  const [stockWaits, prepDays, stockSuppliers] = await Promise.all([
    stockWaitsFor(quotes),
    prepDaysFor(tenantId),
    isModuleEnabled("suppliers").then((on) =>
      on ? prisma.vendor.findMany({ where: { tenantId, deletedAt: null, kind: { not: "transport" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : null),
  ]);
  const todayStart = new Date(`${johannesburgDateKey(new Date())}T00:00:00+02:00`);
  const onStrip = (quote: (typeof quotes)[number]) => colOf(quote) === "schedule" && stockWaits.has(quote.id);
  const stripRows: StripRow[] = quotes.filter(onStrip).map((quote) => ({
    id: quote.id,
    number: quote.number,
    who: quoteBillTo(quote, fleetsById.get(quote.fleetId ?? "") ?? null).name || "—",
    model: quote.lead?.product?.name ?? quote.items[0]?.description ?? "Vehicle",
    wait: stockWaits.get(quote.id)!,
  }));
  const [bookings, transport, company] = bookable.length
    ? await Promise.all([
        prisma.vendorDelivery.findMany({
          where: { tenantId, quoteId: { in: bookable.map((quote) => quote.id) } },
          orderBy: { scheduledFor: "asc" },
          select: { id: true, quoteId: true, status: true, scheduledFor: true, sentTo: true, vendor: { select: { name: true } } },
        }),
        prisma.vendor.findMany({ where: { tenantId, kind: "transport", deletedAt: null }, select: { id: true, name: true, email: true }, orderBy: { name: "asc" } }),
        getCompanyProfile(),
      ])
    : [[], [], null];
  const deliveryBookings = (quote: (typeof quotes)[number]) => {
    if (!bookable.includes(quote)) return null;
    const delivery = quote.fees.filter((fee) => fee.kind === "delivery").reduce((sum, fee) => sum + fee.amountCents, 0);
    return (
      <VendorDeliveries
        target={{ quoteId: quote.id }}
        bookings={bookings.filter((booking) => booking.quoteId === quote.id)}
        vendors={transport}
        defaults={{
          date: quote.deliveryScheduledFor?.toISOString().slice(0, 10) ?? "",
          from: company?.address ?? "",
          to: quoteBillTo(quote, fleetsById.get(quote.fleetId ?? "") ?? null).address,
        }}
        charge={delivery > 0 ? formatZAR(delivery, withCurrency(moneyFmt, quote.currency)) : null}
        canManage={canManage}
      />
    );
  };

  const count = (key: Col) => quotes.filter((quote) => colOf(quote) === key && !onStrip(quote)).length;
  // The phone's queue: everything in progress except what the strip holds.
  const queue = quotes.filter((quote) => !onStrip(quote));
  const quoteTotal = (quote: (typeof quotes)[number]) =>
    quotePricing(quote.items, quote.fees, {
      taxInclusive: quote.taxInclusive,
      depositType: quote.depositType,
      depositValue: quote.depositValue,
    }).totalCents;
  const pipelineValue = quotes.reduce((sum, quote) => sum + quoteTotal(quote), 0);

  const chip = "inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground";
  return (
    <>
      <MobileOnly className="space-y-4">
        <MobileWorkspaceHeader
          title="Deliveries"
          description="Run the guided handover, review the delivery note and capture the customer signature on this device."
          action={<Link href="/quotes" className="btn-secondary btn-sm"><FileText className="size-4" />Quotes</Link>}
        />
        <MobileStatPair items={[
          { label: "Active handovers", value: quotes.length },
          { label: "Ready / scheduled", value: count("schedule") + count("deliver") },
        ]} />
        <WaitingOnStockStrip rows={stripRows} todayStart={todayStart} prepDays={prepDays} suppliers={stockSuppliers} canManage={canManage} />
        {/* Waiting on stock is in the strip above, not here as well (review of #1248) — the desktop columns' rule. */}
        <MobileSection title="Handover queue" detail={`${queue.length} vehicle${queue.length === 1 ? "" : "s"}`}>
          {queue.length === 0 ? (
            <div className="rounded-2xl border border-border bg-card py-10 text-center text-sm text-muted-foreground">
              {stripRows.length ? "Nothing else in progress — the rest are waiting on stock." : "No handovers in progress."}
            </div>
          ) : (
            <div className="space-y-2.5">
              {queue.map((quote) => {
                const model = quote.lead?.product?.name ?? quote.items[0]?.description ?? "Vehicle";
                const who = quoteBillTo(quote, fleetsById.get(quote.fleetId ?? "") ?? null).name || "Customer";
                const stageKey = colOf(quote);
                const stage = columns.find((column) => column.key === stageKey);
                const photos = photoCount(quote.id);
                const checklist = checklistByQuote.get(quote.id);
                const handover = checklist ? deliveryHandoverReadiness(checklist.templates, checklist.runs) : null;
                const handoverRuns = checklist ? handoverRunSelection(checklist.templates, checklist.runs) : [];
                return (
                  <article key={quote.id} className="rounded-2xl border border-border bg-card p-3.5">
                    <div className="flex items-start gap-3">
                      <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-emerald-400/10 text-emerald-300"><Truck className="size-4" /></span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0"><Link href={`/quotes/${quote.id}`} className="text-sm font-semibold text-primary">Q-{quote.number} · {who}</Link><p className="mt-0.5 truncate text-xs text-muted-foreground">{model}</p></div>
                          <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-[10px] font-medium text-muted-foreground">{stage?.title}</span>
                        </div>
                        <p className="mt-2 text-[11px] text-muted-foreground">{photos} handover photo{photos === 1 ? "" : "s"}{quote.deliveryScheduledFor ? ` · ${formatDate(quote.deliveryScheduledFor)}` : ""}{quote.depositPaidCents != null ? ` · deposit ${formatZAR(quote.depositPaidCents, withCurrency(moneyFmt, quote.currency))}` : ""}</p>
                        {/* The same stock warning and controls as the desktop card (review of #1248): a booked
                            delivery the stock would miss is red here too, and a manager can set or clear the wait. */}
                        <div className="mt-1.5"><StockChip wait={stockWaits.get(quote.id)} scheduledFor={quote.deliveryScheduledFor} todayStart={todayStart} /></div>
                        {canManage && <StockWaitCardActions quoteId={quote.id} number={quote.number} wait={stockWaits.get(quote.id)} suppliers={stockSuppliers} />}
                        {/* The phone is the handover tool: money and paperwork sit behind Details. */}
                        <ModalTrigger
                          label={<span className="inline-flex items-center gap-1"><PanelRightOpen className="size-3.5" /> Details</span>}
                          title={`Q-${quote.number} · ${who}`}
                          buttonClass="mt-1.5 text-xs text-primary hover:underline"
                        >
                          <div className="space-y-4">
                            {/* Same tab on mobile, like the delivery note: keeps PWA back navigation. */}
                            <div className="flex flex-wrap gap-x-3 gap-y-1">
                              {quotePrintLinks(quote, invoiceStep).map((link) => (
                                <a key={link.href} href={link.href} className="text-xs text-primary hover:underline">
                                  {link.label}
                                </a>
                              ))}
                            </div>
                            {canManage && <FulfilmentCorrections quote={quote} moneyFmt={withCurrency(moneyFmt, quote.currency)} />}
                            {xeroConnected && <XeroInvoiceControl quote={quote} crmTotalCents={quoteTotal(quote)} />}
                            {deliveryBookings(quote)}
                          </div>
                        </ModalTrigger>
                      </div>
                    </div>
                    {canManage && (
                      <div className="mt-3 space-y-3">
                        {stageKey === "deliver" && checklist && (
                          <>
                            <ChecklistCard
                              tenantId={quote.tenantId ?? ""}
                              userId={user.id}
                              hostType="quote.delivery"
                              hostId={quote.id}
                              templates={checklist.templates}
                              runs={checklist.runs}
                            />
                            {handover?.configured ? (
                              handover.ready ? (
                                <GuidedDeliveryCompletion quoteId={quote.id} runIds={handoverRuns} signing={checklist.signing} />
                              ) : (
                                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200">
                                  Complete the guided handover above to unlock delivery-note review and customer signing.
                                </p>
                              )
                            ) : (
                              <div>
                                <ProofOfDelivery quoteId={quote.id} signing={checklist.signing} />
                                <p className="mt-1 text-[10px] text-muted-foreground/70">
                                  No guided delivery checklist is configured, so the standard proof-of-delivery flow is available.
                                </p>
                              </div>
                            )}
                          </>
                        )}
                        <DirectPhotoUploader
                          kind="delivery"
                          recordId={quote.id}
                          tenantId={quote.tenantId ?? ""}
                          label={handover?.configured ? "Add additional handover photos" : "Add handover photos"}
                        />
                      </div>
                    )}
                    {(stageKey === "schedule" || stageKey === "deliver") && (
                      <div className="mt-3 border-t border-border/60 pt-3">
                        <Link
                          href={`/quotes/${quote.id}/delivery-note`}
                          className="btn-secondary btn-sm w-full justify-center"
                        >
                          <FileText className="size-4" />
                          Review delivery note
                        </Link>
                        {/*
                          THE LINK ONLY. Signing lives in the block above, which
                          is the one that knows whether a guided handover is
                          configured — and, when it is, will not sign until every
                          checklist is complete.

                          This section arrived from main carrying its own
                          <ProofOfDelivery>. Keeping it here would have put two
                          signing controls on the same card, and the second one
                          did not consult the checklist at all: a delivery with a
                          guided handover configured could have been signed off
                          straight past it.
                        */}
                        <p className="mt-1.5 text-[10px] text-muted-foreground/70">
                          {canManage
                            ? stageKey === "deliver"
                              ? "Review the note, then complete the handover above to capture the driver and customer signature."
                              : "Customer signing becomes available here once the delivery is scheduled."
                            : "Delivery note is available for review."}
                        </p>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </MobileSection>
      </MobileOnly>

      <DesktopOnly className="space-y-6">
      <WorkspaceHero
        icon={Truck}
        eyebrow="Fulfilment operations"
        title="Deliveries"
        description={
          canManage
            ? "From sale to handover: get paid, pick the date, hand it over. Each card shows its next step — Details has the rest."
            : "Read-only visibility of vehicles moving through to handover."
        }
        actions={
          <div className="flex gap-2">
            <Link href="/invoices" className="btn-secondary btn-sm"><Wallet className="size-4" /> Invoices</Link>
            <Link href="/quotes" className="btn-secondary btn-sm"><FileText className="size-4" /> Open quotes</Link>
          </div>
        }
        stats={[
          { label: "Active handovers", value: quotes.length, detail: formatZAR(Math.round(pipelineValue), moneyFmt), icon: Truck },
          { label: "Awaiting payment", value: count("payment"), detail: invoiceStep ? "Invoice and deposit" : "Deposit", icon: Wallet, tone: count("payment") ? "warning" : "default" },
          { label: "Ready to schedule", value: count("schedule"), detail: "Paid — needs a date", icon: CalendarClock, tone: "primary" },
          { label: "Scheduled", value: count("deliver"), detail: `${delivered.length} delivered this month`, icon: PackageCheck, tone: "success" },
        ]}
      />

      <WaitingOnStockStrip rows={stripRows} todayStart={todayStart} prepDays={prepDays} suppliers={stockSuppliers} canManage={canManage} />

      {onBoard.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-10 text-center shadow-sm">
          <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full border border-border bg-muted/40 text-muted-foreground">
            <Truck className="size-6" aria-hidden="true" />
          </div>
          <h2 className="text-base font-semibold text-foreground">No handovers in progress</h2>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-muted-foreground">
            A quote lands on this board the moment it&apos;s <strong className="font-medium text-foreground">accepted</strong> — then
            moves through payment → scheduling → handover, and sits in “Delivered this month” once it&apos;s handed over.
            You have no accepted quotes waiting for delivery yet.
          </p>
          <Link
            href="/quotes"
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            Go to quotes
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
          <p className="mt-3 text-xs text-muted-foreground/70">
            Accept a quote (or have the customer sign it) and it&apos;ll appear in “Awaiting payment”.
          </p>
        </div>
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
          {columns.map((column) => {
            const cards = onBoard.filter((quote) => colOf(quote) === column.key && !onStrip(quote));
            return (
              <section key={column.key} className="overflow-hidden rounded-2xl border border-border bg-card/40">
                <header className="relative border-b border-border bg-card/80 px-3.5 py-3">
                  <span className="absolute inset-x-0 top-0 h-0.5" style={{ backgroundColor: column.accent }} />
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="grid size-6 place-items-center rounded-md" style={{ backgroundColor: `${column.accent}22`, color: column.accent }}>
                        {column.icon}
                      </span>
                      <h2 className="text-sm font-semibold text-foreground">{column.title}</h2>
                    </div>
                    <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-muted-foreground">
                      {cards.length}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground/80">
                    {column.key === "payment" && !invoiceStep ? "Record the deposit — invoicing is done outside the CRM (Settings → Quotes)" : column.hint}
                  </p>
                </header>

                <div className="min-h-[8rem] space-y-3 bg-background/20 p-2.5">
                  {cards.length === 0 && (
                    <p className="px-1 py-6 text-center text-xs text-muted-foreground/50">Nothing here.</p>
                  )}
                  {cards.map((quote) => {
                    const total = quoteTotal(quote);
                    const model = quote.lead?.product?.name ?? quote.items[0]?.description ?? "—";
                    // The account the delivery is for, resolved the same way the
                    // delivery note resolves it — a board naming the manager
                    // while the paperwork names the lodge is two answers.
                    const who = quoteBillTo(quote, fleetsById.get(quote.fleetId ?? "") ?? null).name || "—";
                    const photos = photoCount(quote.id);
                    const checklist = checklistByQuote.get(quote.id);
                    const handover = checklist ? deliveryHandoverReadiness(checklist.templates, checklist.runs) : null;
                const handoverRuns = checklist ? handoverRunSelection(checklist.templates, checklist.runs) : [];
                    return (
                      <div key={quote.id} className="rounded-xl border border-border bg-card p-3 shadow-sm transition-colors hover:border-primary/30">
                        <div className="flex items-baseline justify-between gap-2">
                          <Link href={`/quotes/${quote.id}`} className="text-sm font-semibold text-primary hover:underline">
                            Q-{quote.number}
                          </Link>
                          <span className="text-xs font-semibold tabular-nums text-emerald-300">{formatZAR(Math.round(total), moneyFmt)}</span>
                        </div>
                        <p className="mt-0.5 text-sm text-foreground">
                          {quote.contact ? (
                            <Link href={`/contacts/${quote.contact.id}`} className="hover:underline">{who}</Link>
                          ) : (
                            who
                          )}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">{model}</p>

                        {/* STATUS — chips only. */}
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {quote.xeroInvoiceId ? (
                            <span className={chip}><FileText className="size-2.5" /> Xero {quote.xeroInvoiceNumber ?? "invoice"} · {xeroStatusLabel(quote.xeroStatus)}</span>
                          ) : quote.invoicedAt || hasDoc(quote.id, "invoice") ? (
                            <span className={chip}><FileText className="size-2.5" /> Invoiced</span>
                          ) : invoiceStep ? (
                            <span className={chip}><FileText className="size-2.5" /> Not invoiced</span>
                          ) : null}
                          {quote.depositPaidAt ? (
                            <span className={chip}><Wallet className="size-2.5" /> Deposit{quote.depositPaidCents != null ? ` · ${formatZAR(quote.depositPaidCents, withCurrency(moneyFmt, quote.currency))}` : ""}</span>
                          ) : quote.invoicedAt || !invoiceStep ? (
                            <span className={chip}><Wallet className="size-2.5" /> Deposit due</span>
                          ) : null}
                          {photos > 0 && <span className={chip}>📷 {photos}</span>}
                          <StockChip wait={stockWaits.get(quote.id)} scheduledFor={quote.deliveryScheduledFor} todayStart={todayStart} />
                          {quote.deliveryScheduledFor && !quote.deliveredAt && (
                            <span className={chip}><Truck className="size-2.5" /> {formatDate(quote.deliveryScheduledFor)}</span>
                          )}
                          {quote.deliveredAt && <span className={chip}><CheckCircle2 className="size-2.5" /> Delivered {formatDate(quote.deliveredAt)}</span>}
                          {stockByQuote.has(quote.id) && (() => {
                            const s = stockByQuote.get(quote.id)!;
                            const meta = STOCK_CHIP[s.status] ?? { label: s.status.replaceAll("_", " "), cls: "border-border bg-muted/40 text-muted-foreground" };
                            return (
                              <Link
                                href={`/stock/${s.unitId}`}
                                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${meta.cls}`}
                                title="Allocated stock — open the unit"
                              >
                                <PackageCheck className="size-2.5" /> {meta.label}{s.count > 1 ? ` · ${s.count} units` : ""}
                              </Link>
                            );
                          })()}
                        </div>

                        {/* THE NEXT STEP — one per card. With Xero connected, sending the
                            invoice IS the invoice step, and Refresh brings the deposit back
                            from Xero; uploads stay for workspaces without Xero. */}
                        {canManage && column.key === "payment" && !quote.invoicedAt && invoiceStep && (
                          xeroConnected && quote.invoiceNumber && !quote.xeroExcludedAt ? (
                            <XeroInvoiceControl quote={quote} crmTotalCents={total} />
                          ) : (
                            <SaveForm success="Invoice recorded" resetOnSuccess={false} action={markInvoiced.bind(null, quote.id)} className="mt-2.5 space-y-1.5">
                              <input type="file" name="file" required accept=".pdf,image/*" className="block w-full text-xs text-muted-foreground file:btn-secondary file:btn-sm file:mr-2 file:border-0" />
                              <SaveButton className="btn-primary btn-sm w-full">Mark invoiced</SaveButton>
                            </SaveForm>
                          )
                        )}
                        {canManage && column.key === "payment" && (quote.invoicedAt || !invoiceStep) && (
                          xeroConnected && quote.xeroInvoiceId ? (
                            <div>
                              <XeroInvoiceControl quote={quote} crmTotalCents={total} />
                              {xeroOwnsPayments(quote, paymentsFromXero) ? (
                                <p className="mt-1 text-[10px] text-muted-foreground/80">Record the payment in Xero, then press Refresh — the first payment becomes the deposit.</p>
                              ) : (
                              <ModalTrigger label="Record the deposit by hand" title={`Deposit — Q-${quote.number}`} buttonClass="mt-1 text-[11px] text-primary hover:underline">
                                <SaveForm success="Deposit recorded" resetOnSuccess={false} action={markDepositPaid.bind(null, quote.id)} className="space-y-2">
                                  <input name="amount" inputMode="decimal" required placeholder={`Amount received (${currencySymbol(withCurrency(moneyFmt, quote.currency))})`} aria-label={`Deposit amount received in ${withCurrency(moneyFmt, quote.currency).currency}`} className="input" />
                                  <input type="file" name="file" required accept=".pdf,image/*" className="block w-full text-xs text-muted-foreground file:btn-secondary file:btn-sm file:mr-2 file:border-0" />
                                  <SaveButton className="btn-primary btn-sm">Deposit paid</SaveButton>
                                </SaveForm>
                              </ModalTrigger>
                              )}
                            </div>
                          ) : (
                            <SaveForm success="Deposit recorded" resetOnSuccess={false} action={markDepositPaid.bind(null, quote.id)} className="mt-2.5 space-y-1.5">
                              <input name="amount" inputMode="decimal" required placeholder={`Amount received (${currencySymbol(withCurrency(moneyFmt, quote.currency))})`} aria-label={`Deposit amount received in ${withCurrency(moneyFmt, quote.currency).currency}`} className="input text-xs py-1.5" />
                              <input type="file" name="file" required accept=".pdf,image/*" className="block w-full text-xs text-muted-foreground file:btn-secondary file:btn-sm file:mr-2 file:border-0" />
                              <SaveButton className="btn-primary btn-sm w-full">Deposit paid</SaveButton>
                            </SaveForm>
                          )
                        )}
                        {canManage && column.key === "schedule" && (
                          <SaveForm success="Delivery scheduled" resetOnSuccess={false} action={scheduleDelivery.bind(null, quote.id)} className="mt-2.5 space-y-1.5">
                            <input type="date" name="date" required className="input text-xs py-1.5" />
                            <input type="file" name="file" accept=".pdf,image/*" className="block w-full text-xs text-muted-foreground file:btn-secondary file:btn-sm file:mr-2 file:border-0" />
                            <SaveButton className="btn-primary btn-sm w-full">Schedule delivery</SaveButton>
                          </SaveForm>
                        )}
                        {canManage && column.key !== "delivered" && (
                          <StockWaitCardActions quoteId={quote.id} number={quote.number} wait={stockWaits.get(quote.id)} suppliers={stockSuppliers} />
                        )}

                        {/* DETAILS — everything that isn't the next step. Every card is an
                            accepted quote that passed getAccessibleQuoteIds — the gate the
                            invoice/agreement print routes apply. */}
                        <ModalTrigger
                          label={<span className="inline-flex items-center gap-1"><PanelRightOpen className="size-3.5" /> Details</span>}
                          title={`Q-${quote.number} · ${who}`}
                          buttonClass="mt-2 text-xs text-primary hover:underline"
                        >
                          <div className="space-y-4">
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                              {quotePrintLinks(quote, invoiceStep).map((link) => (
                                <a key={link.href} href={link.href} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">
                                  🧾 {link.label}
                                </a>
                              ))}
                              {(column.key === "schedule" || column.key === "deliver" || column.key === "delivered") && (
                                <a href={`/quotes/${quote.id}/delivery-note`} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">
                                  🧾 Print delivery note
                                </a>
                              )}
                            </div>
                            {canManage && column.key !== "delivered" && <FulfilmentCorrections quote={quote} moneyFmt={withCurrency(moneyFmt, quote.currency)} />}
                            {xeroConnected && column.key !== "payment" && <XeroInvoiceControl quote={quote} crmTotalCents={total} />}
                            {deliveryBookings(quote)}
                          </div>
                        </ModalTrigger>

                        {canManage && column.key === "deliver" && (
                          <ModalTrigger
                            label={<span className="inline-flex items-center gap-1.5"><PackageCheck className="size-4" /> Open handover</span>}
                            title={`Handover — Q-${quote.number} · ${who}`}
                            buttonClass="btn-primary btn-sm mt-2.5 w-full justify-center"
                          >
                          <div className="space-y-3">
                            {checklist && (
                              <ChecklistCard
                                tenantId={quote.tenantId ?? ""}
                                userId={user.id}
                                hostType="quote.delivery"
                                hostId={quote.id}
                                templates={checklist.templates}
                                runs={checklist.runs}
                              />
                            )}
                            {handover?.configured ? (
                              handover.ready ? (
                                <GuidedDeliveryCompletion quoteId={quote.id} runIds={handoverRuns} signing={checklist?.signing ?? { kind: "none" }} />
                              ) : (
                                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[10px] text-amber-200">
                                  Complete the guided handover before customer signing is unlocked.
                                </p>
                              )
                            ) : (
                              <div>
                                <ProofOfDelivery quoteId={quote.id} signing={checklist?.signing ?? { kind: "none" }} />
                                <p className="mt-1 text-[10px] text-muted-foreground/70">
                                  No guided delivery checklist is configured; using the standard proof-of-delivery flow.
                                </p>
                              </div>
                            )}
                            <DirectPhotoUploader
                              kind="delivery"
                              recordId={quote.id}
                              tenantId={quote.tenantId ?? ""}
                              label={handover?.configured ? "Add additional delivery photos" : "Add delivery photos"}
                            />
                          </div>
                          </ModalTrigger>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
      </DesktopOnly>
    </>
  );
}

/**
 * Corrections — a wrong invoice, proof of payment, deposit amount or delivery
 * date is fixable where it was entered. ONE component for the desktop board and
 * the mobile queue, so the two cannot offer different fixes. Rendered only for
 * `deliveries.manage`; every action re-checks that server-side.
 */
function FulfilmentCorrections({ quote, moneyFmt }: {
  moneyFmt: MoneyFormat;
  quote: {
    id: string;
    number: number;
    invoicedAt: Date | null;
    depositPaidAt: Date | null;
    depositPaidCents: number | null;
    deliveryScheduledFor: Date | null;
  };
}) {
  if (!quote.invoicedAt && !quote.depositPaidAt && !quote.deliveryScheduledFor) return null;
  const fileInput = "block w-full text-xs text-muted-foreground file:btn-secondary file:btn-sm file:mr-2 file:border-0";
  return (
    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
      {quote.invoicedAt && (
        <ModalTrigger label="Replace invoice" title={`Replace the invoice — Q-${quote.number}`} buttonClass="text-primary hover:underline">
          <SaveForm success="Invoice replaced" resetOnSuccess={false} action={replaceInvoice.bind(null, quote.id)} className="space-y-3">
            <p className="text-xs text-muted-foreground">The current invoice is kept in the quote&apos;s document history, marked as replaced.</p>
            <input type="file" name="file" required accept=".pdf,image/*" className={fileInput} />
            <SaveButton className="btn-primary btn-sm">Upload replacement</SaveButton>
          </SaveForm>
        </ModalTrigger>
      )}
      {quote.depositPaidAt && (
        <ModalTrigger label="Correct deposit" title={`Deposit — Q-${quote.number}`} buttonClass="text-primary hover:underline">
          <div className="space-y-5">
            <SaveForm success="Deposit amount updated" resetOnSuccess={false} action={correctDepositAmount.bind(null, quote.id)} className="space-y-2">
              <label className="label">Amount received ({currencySymbol(moneyFmt)})</label>
              <input name="amount" inputMode="decimal" required className="input" defaultValue={quote.depositPaidCents != null ? (quote.depositPaidCents / 100).toFixed(2) : ""} placeholder="0.00" />
              <SaveButton className="btn-primary btn-sm">Save amount</SaveButton>
            </SaveForm>
            <SaveForm success="Proof of payment replaced" resetOnSuccess={false} action={replaceProofOfPayment.bind(null, quote.id)} className="space-y-2 border-t border-border pt-4">
              <label className="label">Replace proof of payment</label>
              <p className="text-xs text-muted-foreground">The current file is kept in the quote&apos;s document history, marked as replaced.</p>
              <input type="file" name="file" required accept=".pdf,image/*" className={fileInput} />
              <SaveButton className="btn-secondary btn-sm">Upload replacement</SaveButton>
            </SaveForm>
          </div>
        </ModalTrigger>
      )}
      {quote.deliveryScheduledFor && (
        <ModalTrigger label="Reschedule" title={`Reschedule delivery — Q-${quote.number}`} buttonClass="text-primary hover:underline">
          <SaveForm success="Delivery rescheduled" resetOnSuccess={false} action={rescheduleDelivery.bind(null, quote.id)} className="space-y-3">
            <p className="text-xs text-muted-foreground">Currently {formatDate(quote.deliveryScheduledFor)}. The workshop calendar entry moves with it.</p>
            <input type="date" name="date" required className="input" />
            <SaveButton className="btn-primary btn-sm">Move delivery</SaveButton>
          </SaveForm>
        </ModalTrigger>
      )}
    </div>
  );
}
