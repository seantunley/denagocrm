import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getActiveTenantId, getCurrentUser } from "@/lib/auth";
import { NO_REGIONS, workspaceRegions } from "@/lib/regions";
import { getAccessibleContactIds, getAccessibleVehicleIds, hasPermission, hasAnyPermission } from "@/lib/permissions";
import { contactName } from "@/lib/format";
import { editorDefaults, quoteFromLeadDefaults } from "@/lib/quoteFromLead";
import { getCompanyProfile } from "@/lib/companyProfile";
import { actingInvoiceStepOn } from "@/lib/deliveryInvoiceStep";
import { isModuleEnabled } from "@/lib/modules/enabled";
import { listActingTenantStaff } from "@/lib/tenantActor";
import { fleetPicker } from "@/lib/fleetDirectory";
import { NO_FLEET_PICKER } from "@/lib/fleetTypes";
import { withActingStaffScope } from "@/lib/actingScope";
import { listEntryStages } from "@/lib/pipelines";

/** Option lists for the Quick Actions create dialogs — one cached payload. */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  return withActingStaffScope(async () => {
  const kind = new URL(request.url).searchParams.get("kind");
  // Quote creation deliberately has its own dependency slice. The former shared
  // payload also loaded stages, staff, vehicles and fleet data; a failure in any
  // unrelated module made the quote editor unusable.
  if (kind === "quote") {
    const [commerceOn, canCreateQuote, contactIds] = await Promise.all([
      isModuleEnabled("commerce"),
      hasPermission(user, "quotes.create"),
      getAccessibleContactIds(user),
    ]);
    if (!commerceOn || !canCreateQuote) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const scoped = (ids: string[] | null) => (ids === null ? {} : { id: { in: ids } });
    const [products, contacts, quoteDefaults] = await Promise.all([
      prisma.product.findMany({
        where: { active: true },
        include: { colors: true },
        orderBy: { name: "asc" },
      }),
      prisma.contact.findMany({
        where: scoped(contactIds),
        orderBy: { firstName: "asc" },
        take: 500,
      }),
      quoteFromLeadDefaults(),
    ]);
    return NextResponse.json({
      products: products.map((product) => ({
        id: product.id,
        name: product.name,
        basePriceCents: product.basePriceCents,
        colors: product.colors.map((color) => color.name),
      })),
      contacts: contacts.map((contact) => ({ id: contact.id, label: contactName(contact) })),
      quoteDefaults: editorDefaults(quoteDefaults, (await getCompanyProfile()).name, await actingInvoiceStepOn()),
      stages: [],
      users: [],
      vehicles: [],
      fleetPicker: NO_FLEET_PICKER,
      regions: NO_REGIONS,
    });
  }

  const [
    automotiveOn,
    commerceOn,
    rawCanCreateLead,
    rawCanCreateContact,
    rawCanCreateQuote,
    rawCanManageVehicles,
    rawJobcards,
    canViewVehicles,
    rawCanScheduleActivity,
    contactIds,
    vehicleIds,
  ] = await Promise.all([
    isModuleEnabled("automotive"),
    isModuleEnabled("commerce"),
    hasPermission(user, "leads.create"),
    hasPermission(user, "contacts.create"),
    hasPermission(user, "quotes.create"),
    hasPermission(user, "vehicles.manage"),
    hasPermission(user, "jobcards.manage"),
    hasAnyPermission(user, "vehicles.view_all", "vehicles.view_owned"),
    hasPermission(user, "activities.manage"),
    !kind || ["lead", "vehicle", "calendar", "jobcard"].includes(kind)
      ? getAccessibleContactIds(user)
      : Promise.resolve([]),
    !kind || kind === "jobcard"
      ? getAccessibleVehicleIds(user)
      : Promise.resolve([]),
  ]);

  // A dialog asks only for its own dependencies. Besides reducing the payload,
  // this means a broken or disabled unrelated module cannot take every Quick
  // Create sheet down with it. No kind preserves the legacy full payload for
  // older callers during rollout.
  const canCreateLead = rawCanCreateLead && (!kind || kind === "lead");
  const canCreateContact = rawCanCreateContact && (!kind || kind === "contact");
  const canCreateQuote = rawCanCreateQuote && (!kind || kind === "quote");
  const canManageVehicles = rawCanManageVehicles && (!kind || kind === "vehicle");
  const canManageJobcards = rawJobcards && canViewVehicles && (!kind || kind === "jobcard");
  const canScheduleActivity = rawCanScheduleActivity && (!kind || kind === "calendar" || kind === "availability");
  if (
    !canCreateLead && !canCreateContact && !canCreateQuote &&
    !canManageVehicles && !canManageJobcards && !canScheduleActivity
  ) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Job cards too: a job can be for a customer with no vehicle.
  const needsContacts = canCreateLead || canCreateQuote || canManageVehicles || canManageJobcards || (canScheduleActivity && kind !== "availability");
  const needsProducts = canCreateLead || canCreateQuote || canManageVehicles;
  const needsUsers = canCreateLead || canCreateContact || canScheduleActivity;
  const needsVehicles = canManageJobcards;
  const scoped = (ids: string[] | null) => (ids === null ? {} : { id: { in: ids } });

  const [products, stages, contacts, users, vehicles, picker, quoteDefaults] = await Promise.all([
    commerceOn && needsProducts
      ? prisma.product.findMany({
          where: { active: true },
          include: { colors: true },
          orderBy: { name: "asc" },
        })
      : Promise.resolve([]),
    canCreateLead
      ? listEntryStages()
      : Promise.resolve({ stages: [], defaultPipelineId: null }),
    needsContacts
      ? prisma.contact.findMany({ where: scoped(contactIds), orderBy: { firstName: "asc" }, take: 500 })
      : Promise.resolve([]),
    needsUsers ? listActingTenantStaff() : Promise.resolve([]),
    automotiveOn && needsVehicles
      ? prisma.vehicle.findMany({
          where: scoped(vehicleIds),
          include: { contact: true },
          orderBy: { model: "asc" },
          take: 500,
        })
      : Promise.resolve([]),
    // Only the contact dialog offers a fleet, and the list is tenant-scoped
    // inside fleetPicker — never a bare fleet.findMany — and withheld entirely
    // from a user without the fleets permission.
    canCreateContact ? fleetPicker() : Promise.resolve(NO_FLEET_PICKER),
    !kind ? quoteFromLeadDefaults() : Promise.resolve(null),
  ]);

  return NextResponse.json({
    products: products.map((p) => ({
      id: p.id,
      name: p.name,
      basePriceCents: p.basePriceCents,
      colors: p.colors.map((c) => c.name),
    })),
    stages: stages.stages,
    defaultPipelineId: stages.defaultPipelineId,
    contacts: contacts.map((c) => ({ id: c.id, label: contactName(c) })),
    users,
    fleetPicker: picker,
    regions: canCreateContact ? await workspaceRegions(await getActiveTenantId()) : NO_REGIONS,
    quoteDefaults: quoteDefaults ? editorDefaults(quoteDefaults, (await getCompanyProfile()).name, await actingInvoiceStepOn()) : null,
    vehicles: vehicles.map((v) => ({ id: v.id, label: `${v.model} — ${contactName(v.contact)}` })),
  });
  });
}
