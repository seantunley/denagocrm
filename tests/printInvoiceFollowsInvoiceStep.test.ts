import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { quotePrintLinks } from "../src/lib/quotePrintLinks";

// #1256 (Sean, 2026-12-02): with the invoice step off the workspace invoices outside the CRM, yet "Print invoice"
// was still offered beside "Print sales agreement".

test("the links: Print invoice only while the workspace invoices in the CRM; the agreement either way", () => {
  const accepted = { id: "q1", status: "accepted" };
  assert.deepEqual(quotePrintLinks(accepted, true).map((l) => l.label), ["Print invoice", "Print sales agreement"]);
  assert.deepEqual(quotePrintLinks(accepted, false).map((l) => l.label), ["Print sales agreement"]);
  assert.deepEqual(quotePrintLinks({ id: "q2", status: "sent" }, true), [], "nothing to print before acceptance");
});

const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("every place that offers the invoice reads the workspace's switch", () => {
  // The helper's every caller passes it (the parameter is required, so a missed one doesn't compile).
  assert.equal(src("src/app/(app)/deliveries/page.tsx").match(/quotePrintLinks\(quote, invoiceStep\)/g)?.length, 2, "board: desktop and phone");
  assert.match(src("src/app/(app)/leads/[id]/page.tsx"), /quotePrintLinks\(q, invoiceStep\)/);
  assert.match(src("src/app/(app)/quotes/page.tsx"), /quotePrintLinks\(quote, invoiceStep\)/);
  assert.match(src("src/components/quotes/QuoteEditorDialog.tsx"), /quotePrintLinks\(\{ id: savedQuote\.id, status: currentStatus \}, defaults\.invoiceStep\)/);
  for (const file of ["src/app/(app)/quotes/page.tsx", "src/app/api/quick-create/route.ts"]) {
    assert.doesNotMatch(src(file), /editorDefaults\([^)]*\.name\)/, `${file}: the editor's defaults carry the switch`);
  }
  // The two links that don't go through the helper.
  assert.match(src("src/app/(app)/deals/[id]/page.tsx"), /\.\.\.\(invoiceStep \? \[\{ key: `\$\{dealQuote\.id\}-i`, href: `\/quotes\/\$\{dealQuote\.id\}\/invoice`/);
  assert.match(src("src/app/(app)/invoices/page.tsx"), /\{invoiceStep \? \(\s*<a href=\{`\/quotes\/\$\{quote\.id\}\/invoice`\}/);
});
