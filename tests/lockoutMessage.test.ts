import assert from "node:assert/strict";
import { test } from "node:test";
import { lockoutMessage } from "../src/lib/lockoutMessage";

test("a lockout says when it ends", () => {
  const now = Date.parse("2026-12-02T14:45:56Z");
  const msg = lockoutMessage("Too many failed attempts.", "2026-12-02T14:51:56Z", now);
  assert.match(msg, /^Too many failed attempts\. You can try again at .+ \(in 6 minutes\)\.$/);
  assert.match(lockoutMessage("Too many failed attempts.", "2026-12-02T14:46:20Z", now), /\(in 1 minute\)/);
});

test("any other error is shown as it is", () => {
  assert.equal(lockoutMessage("Invalid email or password."), "Invalid email or password.");
  assert.equal(lockoutMessage("Too many failed attempts.", "not a date"), "Too many failed attempts.");
});
