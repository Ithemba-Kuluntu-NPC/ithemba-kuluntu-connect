import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
process.on("uncaughtException", (error) => {
  const line = error.stack?.split("\n").find((entry) => entry.includes("check-sponsorship-live.mjs:"));
  const location = line?.match(/check-sponsorship-live\.mjs:(\d+)/)?.[1] ?? "";
  console.error(`::error file=scripts/check-sponsorship-live.mjs,line=${location}::Production smoke check failed`);
  process.exitCode = 1;
});
const base = "https://ithembakuluntu.org";
const microsite = "https://mypondodog.ithembakuluntu.org";
const sponsor = "/api/sponsorship";
const call = (path, options) => fetch(base + path, {
  ...options, redirect: "error", signal: AbortSignal.timeout(15_000),
});
const options = (origin) => call(sponsor, {
  method: "OPTIONS", headers: {
    Origin: origin,
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "content-type",
  },
});
for (let attempt = 0; ; attempt++) {
  const preflight = await options(microsite);
  if (preflight.status === 204 && preflight.headers.get("access-control-allow-origin") === microsite) break;
  assert.ok(attempt < 23, `Expected production sponsorship preflight, received HTTP ${preflight.status}`);
  await delay(15_000);
}
console.log("Production sponsorship preflight returned 204 for the microsite.");
const denied = await options(base);
assert.equal(denied.status, 403);
assert.equal(denied.headers.get("access-control-allow-origin"), null);
const post = (path, data) => call(path, {
  method: "POST", headers: { Origin: microsite, "Content-Type": "application/json" },
  body: JSON.stringify(data),
});
const invalid = await post(sponsor, {});
assert.equal(invalid.status, 400);
assert.equal(invalid.headers.get("access-control-allow-origin"), microsite);
assert.deepEqual(await invalid.json(), { ok: false, error: "validation" });
const invalidToken = await post(sponsor, {
  submissionId: crypto.randomUUID(), firstName: "Smoke", lastName: "Check",
  email: "smoke@example.invalid", selectionType: "family", selectionName: "Pondo Dogs Family",
  profileId: "family", monthlyContributionCents: 1000, sponsorshipType: "ongoing",
  privacyAcknowledged: true, language: "EN", turnstileToken: "intentionally-invalid-token",
});
assert.equal(invalidToken.status, 403);
assert.deepEqual(await invalidToken.json(), { ok: false, error: "security" });
console.log("Production declined a disallowed origin, malformed data, and an invalid Turnstile token.");
for (const path of ["/api/contact", "/api/newsletter"]) {
  const response = await post(path, {});
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
}
assert.equal((await call("/donate")).status, 200);
const stripe = await call("/api/donations/config");
assert.equal(stripe.status, 200);
assert.equal((await stripe.json()).mode, "live");
const paypal = await call("/api/paypal/config");
assert.equal(paypal.status, 200);
assert.equal((await paypal.json()).mode, "production");
console.log("Contact and newsletter origin checks and donation page, Stripe and PayPal config smoke checks passed.");
