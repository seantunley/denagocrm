import Link from "next/link";
import { SaveForm, SaveButton } from "@/components/SaveForm";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import {
  markLost,
  reopenLead,
  deleteLead,
  linkLeadToContact,
  updateLead,
} from "@/app/actions/leads";
import LeadForm from "@/components/LeadForm";
import NurtureForm from "@/components/NurtureForm";
import { nurtureReasonLabel } from "@/lib/leadNurture";
import { createQuoteFromLead } from "@/app/actions/quotes";
import CustomerComposer from "@/components/CustomerComposer";
import CustomerLogForm from "@/components/CustomerLogForm";
import LeadWorkspaceContext from "@/components/LeadWorkspaceContext";
import { isCustom, midSentence } from "@/lib/recordLabels";
import { getRecordLabels } from "@/lib/recordLabelsServer";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { dealTimelineWhere } from "@/lib/customerTimeline";
import SecureLinksPanel from "@/components/SecureLinksPanel";
import ActivityPanel from "@/components/ActivityPanel";
import VoiceDebriefButton from "@/components/VoiceDebriefButton";
import EmailComposer from "@/components/EmailComposer";
import { composerQuotes } from "@/lib/composerQuotes";
import { getCompanyProfile } from "@/lib/companyProfile";
import { composerReplyToDefault } from "@/lib/replyToDefault";
import LeadTimeline from "@/components/LeadTimeline";
import { auditDetailFor } from "@/lib/auditDetailQuery";
import ConfirmDelete from "@/components/ConfirmDelete";
import AddToContactsButton from "@/components/AddToContactsButton";
import WatchButton from "@/components/WatchButton";
import { watchState } from "@/lib/collaboration";
import MarkWonButton from "@/components/MarkWonDialog";
import QuoteRowActions from "@/components/quotes/QuoteRowActions";
import { CUSTOMER_RECORD_WRITE_PERMISSIONS, hasAnyPermission, hasPermission } from "@/lib/permissions";
import CustomFieldsCard from "@/components/custom-fields/CustomFieldsCard";
import MarkLeadViewed from "@/components/MarkLeadViewed";
import WhatsAppPanel from "@/components/WhatsAppPanel";
import Tabs, { TabLink } from "@/components/Tabs";
import ModalTrigger from "@/components/Modal";
import ResearchTabPanel from "@/components/ResearchTabPanel";
import { isAiConfigured, isResearchConfigured } from "@/lib/ai";
import { isWhatsAppConfigured } from "@/lib/whatsapp";
import { requireUser } from "@/lib/auth";
import { listActingTenantStaff } from "@/lib/tenantActor";
import { brandForTenant, teamSignoff } from "@/lib/tenantBrand";
import { getActiveTenantId } from "@/lib/auth";
import { isSmtpConfigured, renderTemplate, leadVars } from "@/lib/email";
import { getRegionalSettings } from "@/lib/settings";
import { withCurrency } from "@/lib/currencyRules";
import { contactName, formatDate, formatDateTime, formatZAR } from "@/lib/format";
import { payableTotalCents } from "@/lib/pricing";
import { getAccessibleContactIds, getAccessibleQuoteIds } from "@/lib/permissions";
import { quotePrintLinks } from "@/lib/quotePrintLinks";
import { actingInvoiceStepOn } from "@/lib/deliveryInvoiceStep";
import { isModuleEnabled } from "@/lib/modules/enabled";
import { dealFinanceHouses, loadLeadFinances, loadUnattachedFinances } from "@/lib/dealFinance";
import { financeStatusShort, financeTone } from "@/lib/dealFinanceRules";
import DealFinancePanel from "@/components/deals/DealFinancePanel";
import { UPCOMING_TEST_DRIVE_STATUSES } from "@/lib/testDriveBooking";
import { EntityDetailShell, PhoneActions, WideActions } from "@/components/entity-detail-shell";
import { StatusPill } from "@/components/visual-system";
import { LeadScoreBadge } from "@/components/LeadScoreBadge";
import { scoreLeads } from "@/lib/leadScoreLoader";
import { leadAttribution, isAdClick } from "@/lib/attribution";
import { Car, FileText, Mail, Phone, MoreHorizontal } from "lucide-react";
import ContactPicker from "@/components/ContactPicker";

const RESEARCH_SUBJECT = "🔎 AI research";

/**
 * The Research button's server action runs in this page's function. Research on
 * the ChatGPT subscription measured 50–80 seconds (Sol, high reasoning, ~10 web
 * searches), so the limit is stated rather than left to a platform default.
 */
export const maxDuration = 300;

export default async function LeadDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; schedule?: string; edit?: string }>;
}) {
  const { id } = await params;
  const { tab, schedule, edit } = await searchParams;
  const user = await requireUser();
  const labels = await getRecordLabels();
  // The composer's Reply-To default: this person plus the mailbox IMAP reads, so
  // a customer's reply reaches both their inbox and this record's timeline. Never
  // throws — an empty string just opens the field blank.
  const replyToDefault = await composerReplyToDefault(user.email);
  const lead = await prisma.lead.findUnique({
    where: { id },
    include: {
      stage: true,
      product: true,
      contact: true,
      assignedTo: true,
      createdBy: true,
      quotes: { where: { deletedAt: null }, include: { items: true, fees: { orderBy: { sortOrder: "asc" } } }, orderBy: { createdAt: "desc" } },
      researchNotes: { orderBy: { createdAt: "desc" } },
    },
  });
  if (!lead) notFound();
  const automotiveOn = await isModuleEnabled("automotive");
  const [canCancelQuotes, canDuplicateQuotes, canBookTestDrive, canEditLead, accessibleContactIds, leadScore] = await Promise.all([
    hasPermission(user, "quotes.change_status"),
    hasPermission(user, "quotes.create"),
    hasPermission(user, "activities.manage"),
    hasPermission(user, "leads.edit"),
    getAccessibleContactIds(user),
    // The same loader the Today queue ranks by, so the badge here and the
    // position there can never disagree. A closed deal scores 0 — skip the reads.
    lead.status === "open" ? scoreLeads([lead]).then((scores) => scores.get(lead.id)) : undefined,
  ]);
  // ONE TIMELINE (lib/customerTimeline.ts): this deal's entries AND the
  // customer's that sit on no deal — an email written from the customer's page,
  // an inbox reply. They used to be invisible here. The customer's are included
  // only when this person may open that customer; another deal's stay with it.
  const timelineWhere = dealTimelineWhere({
    id: lead.id,
    contactId: lead.contactId && (accessibleContactIds === null || accessibleContactIds.includes(lead.contactId)) ? lead.contactId : null,
  });
  const [timelineComms, activities] = await Promise.all([
    prisma.communication.findMany({ where: timelineWhere, include: { user: true }, orderBy: { occurredAt: "desc" } }),
    prisma.activity.findMany({
      where: timelineWhere,
      include: {
        assignedTo: true,
        attendees: { select: { userId: true, user: { select: { name: true } } }, orderBy: { createdAt: "asc" } },
      },
      orderBy: { dueDate: "asc" },
    }),
  ]);
  const alreadyViewed = !!lead.viewedAt;
  // Finance through an outside finance house (Finance module): only on a deal with a finance house among its suppliers.
  // Per QUOTE: each of the deal's quotes has its own (only one is accepted) — shown only for the quotes this person may
  // see, like the Quotes tab (review of #1150).
  // Invoice / agreement links only for quotes the print routes would open:
  // requireQuoteReadAccess is quote view permission + getAccessibleQuoteIds.
  const printableQuoteIds = await getAccessibleQuoteIds(user);
  const [quoteFinances, financeHouses, unattachedFinances] = lead.tenantId && (await isModuleEnabled("finance"))
    ? await Promise.all([
        loadLeadFinances(lead.tenantId, lead.id, printableQuoteIds),
        dealFinanceHouses(lead.tenantId, lead.id),
        loadUnattachedFinances(lead.tenantId, lead.id),
      ])
    : [[], [], []];
  const financed = quoteFinances.some((q) => q.finance) || unattachedFinances.length > 0;
  // This lead's next test drive whose indemnity is still outstanding — it is
  // signed on a screen from the booking, so the lead points there.
  const testDriveToSign = automotiveOn && canBookTestDrive
    ? await prisma.testDriveBooking.findFirst({
        where: { leadId: lead.id, deletedAt: null, status: { in: UPCOMING_TEST_DRIVE_STATUSES }, indemnityStatus: "pending" },
        orderBy: { scheduledStart: "asc" },
        select: { id: true },
      })
    : null;
  const [contacts, users, templates, smtpConfigured, audit, waConfigured, libraryDocuments, products, stages] = await Promise.all([
    // The customer pickers. `null` means unrestricted; `[]` means nothing
    // accessible and must stay an impossible match, not an absent filter.
    prisma.contact.findMany({
      where: accessibleContactIds ? { id: { in: accessibleContactIds } } : {},
      orderBy: { firstName: "asc" },
      take: 500,
    }),
    // Feeds BOTH pickers on this page — the lead's "Assigned to" in the edit
    // modal and the activity assignee in the Activities tab. `User` is a global
    // model, so `prisma.user.findMany` was listing every user on the platform in
    // both of them.
    listActingTenantStaff(),
    prisma.emailTemplate.findMany({ orderBy: { name: "asc" } }),
    isSmtpConfigured(),
    prisma.auditLog.findMany({
      where: { leadId: lead.id },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    isWhatsAppConfigured(),
    prisma.libraryDocument.findMany({
      orderBy: { name: "asc" },
      include: { versions: { orderBy: { version: "desc" }, take: 1 } },
    }),
    prisma.product.findMany({
      where: { active: true },
      include: { colors: true },
      orderBy: { name: "asc" },
    }),
    prisma.pipelineStage.findMany({ orderBy: { order: "asc" } }),
  ]);
  const libraryDocs = libraryDocuments
    .filter((d) => d.versions[0])
    .map((d) => ({ id: d.versions[0].id, label: `${d.name} (v${d.versions[0].version})`, fileName: d.versions[0].fileName, sizeBytes: d.versions[0].sizeBytes }));
  const vars = leadVars(lead, teamSignoff(await brandForTenant(await getActiveTenantId())), await getRegionalSettings());
  const renderedTemplates = templates.map((t) => ({
    id: t.id,
    name: t.name,
    subject: renderTemplate(t.subject, vars),
    body: renderTemplate(t.body, vars),
  }));
  const path = `/leads/${lead.id}`;
  const aiOn = await isAiConfigured();
  // Research also runs on a connected ChatGPT subscription, which the email
  // draft check (aiOn) does not use.
  const researchOn = await isResearchConfigured();

  // Research is stored on the lead itself (Research tab). Legacy research
  // notes (pre-migration) are still filtered out of the comms timeline.
  const comms = timelineComms
    .filter((c) => c.subject !== RESEARCH_SUBJECT)
    // Said where it came from: an entry filed on the customer, not on this deal.
    .map((c) => (c.leadId ? c : { ...c, ownerLabel: "on the customer's record" }));

  // Marketing attribution the website captured with the enquiry (ad click / UTMs).
  const attribution = leadAttribution(lead.raw);
  const fromAd = isAdClick(attribution);
  const canPrintQuote = (quoteId: string) => printableQuoteIds === null || printableQuoteIds.includes(quoteId);
  // Off = this workspace invoices outside the CRM: no "Print invoice" on its quotes (deliveryInvoiceStep.ts).
  const invoiceStep = await actingInvoiceStepOn();

  const visibleQuotes = lead.quotes.filter((quote) => canPrintQuote(quote.id));
  const latestQuote = visibleQuotes.find((quote) => !quote.supersededAt);
  const readableContact = lead.contact && (accessibleContactIds === null || accessibleContactIds.includes(lead.contact.id)) ? lead.contact : null;
  const customerEmail = lead.email || readableContact?.email || "";
  const customerPhone = lead.phone || readableContact?.whatsapp || readableContact?.phone || null;
  const nextActivity = activities.find((activity) => activity.status === "planned") ?? null;
  const [canCreateQuote, canMarkWon, canMarkLost, canReopen, canDeleteLead, canLinkContact, canWriteRecord, canReplyWhatsApp] = await Promise.all([
    hasPermission(user, "quotes.create"), hasPermission(user, "leads.mark_won"), hasPermission(user, "leads.mark_lost"),
    hasPermission(user, "leads.reopen"), hasPermission(user, "leads.delete"), hasPermission(user, "leads.link_contact"),
    // What sendEmailAction and addCommunication require, and what sendWhatsAppMessage requires.
    hasAnyPermission(user, ...CUSTOMER_RECORD_WRITE_PERMISSIONS), hasPermission(user, "inbox.reply"),
  ]);
  const [canChangeStage, canAssign] = await Promise.all([hasPermission(user, "leads.change_stage"), hasPermission(user, "leads.assign")]);
  // The lead's value and its quotes are in the LEAD's currency (multicurrency module; a quote on a
  // lead always takes it, and the lead's is fixed once quoted).
  const moneyFmt = withCurrency(await getRegionalSettings(), lead.currency);
  const context = <LeadWorkspaceContext
    moneyFmt={moneyFmt}
    nextActivity={nextActivity} canSchedule={canBookTestDrive}
    customer={{ name: readableContact ? contactName(readableContact) : lead.name, href: readableContact ? `/contacts/${readableContact.id}` : undefined }}
    product={lead.product?.name} color={lead.color} quantity={lead.quantity} valueCents={lead.valueCents}
    stage={lead.status === "open" ? lead.stage.name : lead.status} owner={lead.assignedTo?.name}
    latestQuote={latestQuote ? { number: latestQuote.number, status: latestQuote.status, totalCents: payableTotalCents(latestQuote) } : null}
    secureLinks={<SecureLinksPanel leadId={lead.id} />}
    dealLabel={labels.deal.one}
  />;

  const watch = lead.tenantId ? await watchState(lead.tenantId, user.id, { type: "lead", id: lead.id }) : { watching: false, count: 0 };
  // The header's secondary actions: in the row from `sm` up, inside More on a phone (entity-detail-shell.tsx).
  const watchAction = <WatchButton type="lead" id={lead.id} {...watch} />;
  const openActions = lead.status === "open" && (
    <>
      {/* Gap audit #24: book from the lead itself; the form opens with the
          lead (and its customer, when linked) already chosen. */}
      {automotiveOn && canBookTestDrive && (
        <Link
          href={`/test-drives?book=1&leadId=${lead.id}${lead.contactId ? `&contactId=${lead.contactId}` : ""}`}
          className="btn-secondary"
        >
          Book test drive
        </Link>
      )}
      {canMarkWon && <MarkWonButton leadId={lead.id} leadName={lead.name} />}
    </>
  );

  return (
    <>
      <MarkLeadViewed leadId={lead.id} viewed={alreadyViewed} />
      <EntityDetailShell
        backHref="/leads"
        backLabel={labels.lead.many}
        eyebrow={isCustom(labels, "lead") ? labels.lead.one : "Sales opportunity"}
        title={lead.title}
        status={<>
          <StatusPill tone={lead.status === "won" ? "success" : lead.status === "lost" ? "danger" : "info"}>{lead.status === "open" ? lead.stage.name : lead.status}</StatusPill>
          {quoteFinances.map(({ quote, finance }) => finance && quote.inPlay && (
            <TabLink key={quote.id} tab="finance"><StatusPill tone={financeTone(finance.status)}>Finance Q-{quote.number}: {financeStatusShort(finance.status)}</StatusPill></TabLink>
          ))}
          {leadScore && leadScore.score > 0 && (
            <Link href="/today?view=all" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground" title={leadScore.reasons.join(" · ")}>
              <LeadScoreBadge score={leadScore.score} />
              {leadScore.reasons[0]}
            </Link>
          )}
        </>}
        description={<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {readableContact ? <Link href={`/contacts/${readableContact.id}`} className="font-medium hover:text-primary">{contactName(readableContact)}</Link> : <span>{lead.name}</span>}
          {customerEmail && <a href={`mailto:${customerEmail}`} className="inline-flex min-w-0 items-center gap-1.5 break-all hover:text-primary"><Mail className="size-3.5 shrink-0" />{customerEmail}</a>}
          {customerPhone && <a href={`tel:${customerPhone}`} className="inline-flex items-center gap-1.5 hover:text-primary"><Phone className="size-3.5" />{customerPhone}</a>}
        </div>}
        meta={<div className="flex flex-wrap gap-x-3 gap-y-1"><span>Owner: {lead.assignedTo?.name ?? "Unassigned"}</span><span>Added {formatDate(lead.createdAt)} · {lead.source}</span></div>}
        actions={<>
          {/* On a phone only Create quote and More fit on one row; the rest fold into More (PhoneActions below). */}
          <WideActions>{watchAction}</WideActions>
          {lead.status === "open" && canCreateQuote && <SaveForm success="Quote created" resetOnSuccess={false} action={createQuoteFromLead.bind(null, lead.id)}>
            <SaveButton className="btn-primary"><FileText className="size-4" />Create quote</SaveButton>
          </SaveForm>}
          <WideActions>{openActions}</WideActions>
          <Popover><PopoverTrigger asChild><button type="button" className="btn-secondary" aria-label="More deal actions"><MoreHorizontal className="size-4" />More</button></PopoverTrigger><PopoverContent align="end" className="flex w-56 flex-col gap-2 p-2">
            <PhoneActions>{watchAction}{openActions}</PhoneActions>
            <TabLink tab="details" className="btn-secondary">View deal details</TabLink>
            {lead.status === "open" && canChangeStage && canBookTestDrive && <ModalTrigger label="Move to nurture" title={`Future interest · ${lead.name}`} buttonClass="btn-secondary"><NurtureForm leadId={lead.id} users={users.map((u) => ({ id: u.id, name: u.name }))} ownerId={lead.assignedToId} canAssign={canAssign} /></ModalTrigger>}
            {lead.status === "nurture" && <Link href="/leads/nurture" className="btn-secondary">Review / reactivate</Link>}
            {["open", "nurture"].includes(lead.status) && canMarkLost && (
              <ModalTrigger
                label="Mark lost"
                title={`Why was “${lead.title}” lost?`}
                buttonClass="btn-secondary text-red-400"
              >
                <SaveForm success="Marked lost" resetOnSuccess={false} action={markLost.bind(null, lead.id)} className="card space-y-4">
                  <div>
                    <label className="label">Reason lost *</label>
                    <input
                      name="lostReason"
                      className="input"
                      required
                      autoFocus
                      placeholder="e.g. Bought elsewhere · too expensive · no response"
                    />
                  </div>
                  <SaveButton className="btn-danger">Mark lost</SaveButton>
                </SaveForm>
              </ModalTrigger>
            )}
          {["won", "lost"].includes(lead.status) && canReopen && (
            <SaveForm success="Lead reopened" resetOnSuccess={false} action={reopenLead.bind(null, lead.id)}>
              <SaveButton className="btn-secondary">Reopen</SaveButton>
            </SaveForm>
          )}
          {/* Signed on a screen, from the test drive it is for — when one is coming up. */}
          {testDriveToSign && (
            <Link
              href={`/test-drives/${testDriveToSign.id}`}
              className="btn-secondary"
              title="Open the test drive to sign its indemnity on this device"
            >
              <Car className="size-4" />Sign indemnity
            </Link>
          )}
          {/* A test-drive indemnity: automotive workspaces only. */}
          {automotiveOn && (
            <Link
              href={`/leads/${lead.id}/indemnity`}
              target="_blank"
              className="btn-secondary"
              title="Print a test-drive indemnity for this customer to sign"
            >
              <Car className="size-4" />Indemnity
            </Link>
          )}
          {canDeleteLead && <ConfirmDelete
            triggerClass="btn-secondary text-red-400"
            action={deleteLead.bind(null, lead.id)}
            title={`Delete ${midSentence(labels.lead.one)} “${lead.title}”?`}
            description="The lead moves to the Trash and can be restored for 60 days."
          />}
          </PopoverContent></Popover>
        </>}
      >

      {lead.status === "nurture" && <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4 text-sm">
        <p className="font-semibold">In nurture · {lead.nurtureInterest}</p>
        <p className="mt-1 text-muted-foreground">{nurtureReasonLabel(lead.nurtureReason)} · Review {formatDate(lead.nurtureReviewAt)}</p>
        <p className="mt-2">{lead.nurtureTrigger}</p>
        <Link href="/leads/nurture" className="mt-2 inline-block text-primary hover:underline">Review or reactivate this opportunity →</Link>
      </div>}
      {automotiveOn && lead.status === "won" && (
        <div className="card bg-emerald-500/10 border-emerald-500/30 flex items-center justify-between gap-4 flex-wrap">
          <p className="text-sm text-emerald-300">
            🎉 {labels.deal.one} won{readableContact ? ` — customer: ${contactName(readableContact)}` : ""}.
            Register the vehicle to start tracking services.
          </p>
          <Link
            href={`/vehicles/new?contactId=${lead.contactId ?? ""}&productId=${
              lead.productId ?? ""
            }&color=${encodeURIComponent(lead.color ?? "")}`}
            className="btn-primary btn-sm"
          >
            + Register vehicle
          </Link>
        </div>
      )}

      <div className="min-w-0">
          <Tabs
            // Every section is a tab in its own right — none hidden behind a "More" list (Sean, 2026-10-18).
            initialKey={tab ?? (edit === "1" ? "details" : "comms")}
            tabs={[
              {
                key: "comms",
                label: "Communications",
                count: comms.length,
                content: (
        <LeadTimeline
          // Each channel only for someone the server lets use it: email, notes and calls need contacts.edit or
          // leads.edit (CUSTOMER_RECORD_WRITE_PERMISSIONS); WhatsApp needs inbox.reply (review of #894).
          workspace={{ context, replyable: canWriteRecord, composer: <CustomerComposer
                email={canWriteRecord && <EmailComposer key={lead.id} compactTrigger
                      defaultTo={customerEmail}
                      templates={renderedTemplates}
                      smtpConfigured={smtpConfigured}
                      leadId={lead.id}
                      revalidate={path}
                      libraryDocs={libraryDocs}
                      quotes={composerQuotes(visibleQuotes, canCancelQuotes, (await getCompanyProfile()).name)}
                      aiConfigured={aiOn}
                      defaultReplyTo={replyToDefault}
                    />}
                whatsapp={canReplyWhatsApp && <WhatsAppPanel composerOnly phone={customerPhone} leadId={lead.id} configured={waConfigured} revalidate={path} messages={[]} />}
                note={canWriteRecord && <CustomerLogForm mode="note" leadId={lead.id} revalidate={path} />}
                call={canWriteRecord && <CustomerLogForm mode="call" leadId={lead.id} revalidate={path} />}
              /> }}
          leadId={lead.id}
          revalidate={path}
          audit={audit}
          auditDetail={await auditDetailFor(audit)}
          communications={comms}
          activities={activities}
          creationNote={
            lead.notes
              ? {
                  text: lead.notes,
                  when: lead.createdAt,
                  who: lead.createdBy?.name ?? `via ${lead.source}`,
                }
              : null
          }
        />
                ),
              },
              {
                key: "details",
                label: "Details",
                content: (
                  <>
                    <div className="card">
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="font-semibold">Details</h2>
                        {/* THE lead editor. The old /leads/[id]/edit page was a second
                            copy of this form and now opens this one (?edit=1). */}
                        {canEditLead && <ModalTrigger
                          label="✎ Edit details"
                          title={`Edit “${lead.title}”`}
                          buttonClass="btn-secondary btn-sm"
                          defaultOpen={edit === "1"}
                        >
                          <LeadForm
                            action={updateLead.bind(null, lead.id)}
                            products={products.map((p) => ({
                              id: p.id,
                              name: p.name,
                              basePriceCents: p.basePriceCents,
                              colors: p.colors.map((c) => c.name),
                            }))}
                            stages={stages.map((s) => ({ id: s.id, name: s.name }))}
                            contacts={contacts.map((c) => ({ id: c.id, label: contactName(c) }))}
                            users={users.map((u) => ({ id: u.id, name: u.name }))}
                            defaults={lead}
                            submitLabel="Save changes"
                          />
                        </ModalTrigger>}
                      </div>
                      <dl className="space-y-2 text-sm max-w-xl">
                        {[
                          ["Customer", lead.name],
                          ["Email", lead.email],
                          ["Phone", lead.phone],
                          ["Product", lead.product?.name],
                          ["Colour", lead.color],
                          ["Quantity", lead.quantity > 1 ? String(lead.quantity) : null],
                          ["Value", lead.valueCents ? formatZAR(lead.valueCents, moneyFmt) : null],
                          ["Assigned to", lead.assignedTo?.name],
                          ["Source", lead.source],
                          ["Lost reason", lead.lostReason],
                        ].map(([label, value]) =>
                          value ? (
                            <div key={label as string} className="flex justify-between gap-4">
                              <dt className="text-slate-400 shrink-0">{label}</dt>
                              <dd className="text-right font-medium">{value as string}</dd>
                            </div>
                          ) : null
                        )}
                      </dl>
                    </div>

                    {attribution && (
                      <div className="card">
                        <div className="flex items-center justify-between mb-3">
                          <h2 className="font-semibold">Marketing origin</h2>
                          {fromAd && (
                            <span className="badge bg-blue-500/15 text-blue-300">Google Ads click</span>
                          )}
                        </div>
                        <dl className="space-y-2 text-sm max-w-xl">
                          {[
                            ["Source", attribution.utm_source],
                            ["Medium", attribution.utm_medium],
                            ["Campaign", attribution.utm_campaign],
                            ["Keyword", attribution.utm_term],
                            ["Ad variant", attribution.utm_content],
                            ["Landing page", attribution.landingPage],
                            ["Referrer", attribution.referrer],
                            ["Captured", attribution.capturedAt ? formatDateTime(new Date(attribution.capturedAt)) : null],
                          ].map(([label, value]) =>
                            value ? (
                              <div key={label as string} className="flex justify-between gap-4">
                                <dt className="text-slate-400 shrink-0">{label}</dt>
                                <dd className="text-right font-medium break-all">{value as string}</dd>
                              </div>
                            ) : null
                          )}
                          {attribution.gclid && (
                            <div className="flex justify-between gap-4">
                              <dt className="text-slate-400 shrink-0">GCLID</dt>
                              <dd
                                className="text-right font-mono text-xs text-slate-500 break-all"
                                title="Google click ID — used by the Ads conversion export when this lead is won"
                              >
                                {attribution.gclid}
                              </dd>
                            </div>
                          )}
                        </dl>
                      </div>
                    )}

                    {lead.raw && (
                      <details className="card">
                        <summary className="font-semibold cursor-pointer text-sm">
                          Raw intake payload
                        </summary>
                        <pre className="text-xs text-slate-400 mt-3 overflow-x-auto whitespace-pre-wrap">
                          {JSON.stringify(JSON.parse(lead.raw), null, 2)}
                        </pre>
                      </details>
                    )}

                    <CustomFieldsCard entity="lead" recordId={lead.id} />
                  </>
                ),
              },
              {
                key: "customer",
                label: "Customer",
                content: (
                  <div className="card max-w-xl">
                    <h2 className="font-semibold mb-3">Customer</h2>
                    {!lead.contact && canLinkContact && (
                      // The one-click path for a new customer. Before this, creating a
                      // customer from a lead was only on the leads LIST, so from the lead
                      // itself the only option was linking someone who already existed.
                      <div className="mb-4 rounded-lg border border-orange-500/30 bg-orange-500/[0.06] p-3">
                        <p className="mb-2 text-sm">
                          Not a customer yet. Create one from this lead&apos;s name, email and phone
                          (an existing customer with the same email or phone is linked instead).
                        </p>
                        <AddToContactsButton leadId={lead.id} label="Create customer from this lead" />
                      </div>
                    )}
                    {readableContact && (
                      <Link
                        href={`/contacts/${readableContact!.id}`}
                        className="text-sm font-medium text-orange-400 hover:underline block mb-3"
                      >
                        {contactName(readableContact!)} →
                      </Link>
                    )}
                    {canLinkContact && <SaveForm success="Linked to contact" resetOnSuccess={false} action={linkLeadToContact.bind(null, lead.id)} className="space-y-2">
                      <label className="label">
                        {lead.contact ? "Change linked customer" : "Link to customer"}
                      </label>
                      <ContactPicker
                        name="contactId"
                        options={contacts.map((c) => ({ id: c.id, label: contactName(c) }))}
                        defaultValue={lead.contactId ?? ""}
                        required
                      />
                      <SaveButton className="btn-secondary btn-sm w-full">Save customer link</SaveButton>
                    </SaveForm>}
                  </div>
                ),
              },
              {
                key: "activities",
                label: "Activities",
                count: activities.filter((a) => a.status === "planned").length,
                content: (
                  <div className="space-y-3">
                    {canBookTestDrive && <VoiceDebriefButton leadId={lead.id} />}
                    <ActivityPanel
                      activities={activities}
                      users={users}
                      currentUserId={user.id}
                      leadId={lead.id}
                      revalidate={path}
                      startOpen={tab === "activities" && schedule === "1"}
                    />
                  </div>
                ),
              },
              {
                key: "quotes",
                label: "Quotes",
                count: visibleQuotes.length,
                content: (
                  <div className="card">
                    <div className="flex items-center justify-between mb-3">
                      <h2 className="font-semibold">Quotes</h2>
                      {lead.status === "open" && canCreateQuote && (
                        <SaveForm success="Quote created" resetOnSuccess={false} action={createQuoteFromLead.bind(null, lead.id)}>
                          <SaveButton className="btn-secondary btn-sm">+ Create quote</SaveButton>
                        </SaveForm>
                      )}
                    </div>
                    {visibleQuotes.length === 0 ? (
                      <p className="text-sm text-slate-400">No quotes yet.</p>
                    ) : (
                      <ul className="space-y-2">
                        {visibleQuotes.map((q) => {
                          const total = payableTotalCents(q);
                          return (
                            <li key={q.id} className="flex flex-wrap items-center gap-2 border-b border-border py-3 text-sm last:border-0">
                              <Link href={`/quotes/${q.id}`} className="text-orange-400 hover:underline font-medium">
                                Q-{q.number}
                              </Link>
                              <span className="flex-1 text-slate-400">{formatZAR(Math.round(total), moneyFmt)}</span>
                              <span
                                className={`badge ${
                                  q.supersededAt
                                    ? "bg-slate-800 text-slate-500"
                                    : q.status === "accepted"
                                    ? "bg-emerald-500/15 text-emerald-300"
                                    : q.status === "declined"
                                    ? "bg-red-500/15 text-red-300"
                                    : q.status === "sent"
                                    ? "bg-blue-500/15 text-blue-300"
                                    : "bg-slate-800 text-slate-300"
                                }`}
                              >
                                {q.supersededAt ? "superseded" : q.status}
                              </span>
                              {canPrintQuote(q.id) && (
                                <Link href={`/deals/${q.id}`} className="text-xs font-medium text-primary hover:underline">{labels.deal.one} workspace</Link>
                              )}
                              {!q.supersededAt && canPrintQuote(q.id) && quotePrintLinks(q, invoiceStep).map((link) => (
                                <a key={link.href} href={link.href} target="_blank" rel="noreferrer" className="text-xs text-orange-400 hover:underline">
                                  {link.label}
                                </a>
                              ))}
                              {!q.supersededAt && (
                                <QuoteRowActions quoteId={q.id} number={q.number} status={q.status} signed={Boolean(q.signedAt)} emailed={Boolean(q.emailedAt)} canSend={canCancelQuotes} canCancel={canCancelQuotes} canDuplicate={canDuplicateQuotes} />
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ),
              },
              // Only where finance is relevant: a finance house is on the deal, or a quote on it is already financed.
              // One panel per quote — each quote has its own finance.
              ...(financed || financeHouses.length > 0 ? [{
                key: "finance",
                label: "Finance",
                content: (
                  <div className="space-y-4">
                    {quoteFinances.map(({ quote, finance }) => (
                      <DealFinancePanel key={quote.id} quote={quote} finance={finance} financeHouses={financeHouses} canEdit={canEditLead} now={new Date()} />
                    ))}
                    {quoteFinances.length === 0 && (
                      <p className="text-sm text-muted-foreground">Finance is kept per quote — make the quote first, then start its finance here.</p>
                    )}
                    {/* From before finance was per quote, on a deal with no quote then (review of #1150): kept, counts for nothing. */}
                    {unattachedFinances.map((f) => (
                      <div key={f.id} className="rounded-lg border border-dashed p-3 text-sm">
                        <p className="font-medium">Earlier finance · {f.vendor.name}: {financeStatusShort(f.status)}{f.reference ? ` · ref ${f.reference}` : ""}</p>
                        {f.note && <p className="mt-1 text-muted-foreground">{f.note}</p>}
                        <p className="mt-1 text-xs text-muted-foreground">Recorded before finance was kept per quote, so it isn&apos;t on a quote. Kept for the record — it isn&apos;t chased and holds nothing back. Start the finance on the quote that&apos;s going ahead.</p>
                      </div>
                    ))}
                  </div>
                ),
              }] : []),
              {
                key: "research",
                label: "Research",
                count: lead.researchNotes.length,
                content: (
                  <ResearchTabPanel
                    notes={lead.researchNotes}
                    leadId={lead.id}
                    configured={researchOn}
                    subjectLabel="lead"
                  />
                ),
              },
            ]}
          />
      </div>
      </EntityDetailShell>
    </>
  );
}
