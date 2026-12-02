import assert from "node:assert/strict";
import { test } from "node:test";
import { LOGO_HEIGHTS, SHOWCASE_COMPACT_HEADER_HEIGHT, showcaseLogoHeight } from "../src/lib/doceditor/showcaseRender";

// The header band has a fixed height and the signature lines below it are placed from that height,
// so every logo size must fit INSIDE the band (Fourbuy, 2026-12-02: "the logo needs to be bigger").
test("every logo size fits inside its band, so the header never grows", () => {
  for (const [full, compact] of Object.values(LOGO_HEIGHTS)) {
    assert.ok(full <= 118 - 40, `${full}px fits the 118px band`);
    assert.ok(compact <= SHOWCASE_COMPACT_HEADER_HEIGHT - 24, `${compact}px fits the compact band`);
  }
});

test("standard is today's size; a tagline caps the logo so both fit", () => {
  assert.equal(showcaseLogoHeight({ tagline: "" }), 46, "no setting = exactly as before");
  assert.equal(showcaseLogoHeight({ tagline: "", compact: true }), 30);
  assert.equal(showcaseLogoHeight({ tagline: "", logoSize: "xlarge" }), 76);
  assert.equal(showcaseLogoHeight({ tagline: "PREMIUM", logoSize: "xlarge" }), 56, "46 + 22px of tagline ≤ 78");
  assert.equal(showcaseLogoHeight({ tagline: "PREMIUM", logoSize: "xlarge", style: "classic" }), 76, "classic has no tagline under the logo");
  assert.equal(showcaseLogoHeight({ tagline: "", logoSize: "large", compact: true }), 38);
});
