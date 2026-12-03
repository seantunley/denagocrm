/**
 * The calendar's "Meetings, test drives & blocked time" filter: appointments
 * and blocked time only. A choice in the type filter; the calendar itself opens
 * on All activities (#1262).
 */
export const CALENDAR_DEFAULT_VIEW = "default";

const DEFAULT_TYPES = new Set(["meeting", "test_drive"]);

export function inDefaultCalendarView(event: { type: string; availabilityBlock: boolean }): boolean {
  return event.availabilityBlock || DEFAULT_TYPES.has(event.type);
}
