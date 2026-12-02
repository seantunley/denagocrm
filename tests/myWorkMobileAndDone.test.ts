import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { activityHref } from "../src/lib/myWork/rules";

// Review of #1233 (code from #1232): Done today linked a finished task to its lead without asking whether the person
// may open it, and the phone's My Work cards had none of the desktop row's controls.

const src = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("a finished task links only to what its doer may open: the lead, else the contact, else Activities", () => {
  const mayOpen = (ids: string[]) => new Set(ids);
  const task = { leadId: "lead-of-someone-else", contactId: "their-contact" };
  assert.equal(activityHref(task, mayOpen([]), mayOpen(["their-contact"])), "/contacts/their-contact", "the lead is not theirs: the contact");
  assert.equal(activityHref(task, mayOpen([]), mayOpen([])), "/activities", "neither: Activities, never a refusal");
  assert.equal(activityHref(task, mayOpen(["lead-of-someone-else"]), mayOpen([])), "/leads/lead-of-someone-else");
  assert.equal(activityHref(task, null, null), "/leads/lead-of-someone-else", "null = may open all");
});

test("Done today uses the planned list's own rule", () => {
  const extras = src("src/lib/myWork/extras.ts");
  const done = extras.slice(extras.indexOf("export async function myDoneToday"), extras.indexOf("export type TeamRow"));
  assert.match(done, /select: \{ id: true, summary: true, doneAt: true, leadId: true, contactId: true \}/);
  assert.match(done, /const \{ leads, contacts \} = await openableRecords\(user, activities\);/);
  assert.match(done, /href: activityHref\(a, leads, contacts\)/);
  assert.doesNotMatch(done, /`\/leads\/\$\{a\.leadId\}`/, "no unchecked lead link");
  assert.match(src("src/lib/myWork/load.ts"), /export async function openableRecords\(/);
});

test("the phone's My Work cards carry the desktop row's controls", () => {
  const page = src("src/app/(app)/work/page.tsx");
  const mobile = page.slice(page.indexOf("mobile={"), page.indexOf("desktop={"));
  assert.match(mobile, /<WorkItemMenu itemKey=\{workKey\(item\)\} dismissable=\{item\.kind === "suggestion" && DISMISSABLE_SOURCES\.has\(item\.source\.type\)\} fingerprint=\{fingerprintOf\(item\)\} \/>/);
  assert.match(mobile, /item\.kind === "suggestion" && \(/, "the Suggested marker");
  // #1233's evidence link, on the phone as on the desktop.
  assert.match(mobile, /\{item\.evidence && \(\s*<Link href=\{item\.evidence\.href\}/);
});
