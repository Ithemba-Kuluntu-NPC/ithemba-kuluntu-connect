import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  handleSponsorshipAdmin,
  handleSponsorshipStatus,
} from "../src/lib/sponsorship-admin.server.ts";

const site = "https://ithembakuluntu.org";
const url = site + "/admin/sponsorships";
const statusUrl = site + "/api/sponsorship/status";
const config = {
  SPONSOR_ACCESS_ISSUER: "https://example.cloudflareaccess.com",
  SPONSOR_ACCESS_AUDIENCE: "application-id",
  SPONSOR_ADMIN_EMAILS: "staff@example.com",
};
const key = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
async function token(overrides = {}) {
  const content =
    encode({ alg: "RS256", kid: "test-key" }) +
    "." +
    encode({
      type: "app",
      iss: config.SPONSOR_ACCESS_ISSUER,
      aud: [config.SPONSOR_ACCESS_AUDIENCE],
      exp: Math.floor(Date.now() / 1000) + 120,
      email: "staff@example.com",
      ...overrides,
    });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.privateKey,
    new TextEncoder().encode(content),
  );
  return content + "." + Buffer.from(signature).toString("base64url");
}

async function setup(t: TestContext) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const filename of [
    "0003_sponsorship_submissions.sql",
    "0004_sponsorship_administration.sql",
  ]) {
    sqlite.exec(readFileSync(new URL("../migrations/" + filename, import.meta.url), "utf8"));
  }
  t.mock.method(globalThis, "fetch", async (destination: string) => {
    assert.equal(destination, config.SPONSOR_ACCESS_ISSUER + "/cdn-cgi/access/certs");
    return Response.json({ keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
  });
  const env = {
    ...config,
    DONATIONS_DB: {
      prepare(sql: string) {
        const query = sqlite.prepare(sql);
        // SQLite named ?1 parameters are supplied as an object by node:sqlite.
        const bound = (...values: string[]) => {
          const args = sql.includes("?1") ? [{ "?1": values[0] }] : values;
          return {
            all: async () => ({ results: query.all(...(args as [never])) }),
            first: async () => query.get(...(args as [never])) ?? null,
          };
        };
        return { ...bound(), bind: bound };
      },
    },
  };
  const valid = await token();
  const insert = (reference: string, consent: boolean, name = "Jo") =>
    sqlite
      .prepare("INSERT INTO sponsorship_submissions VALUES (?, ?, 'fingerprint', 'accepted', ?, ?)")
      .run(
        crypto.randomUUID(),
        reference,
        Date.now(),
        JSON.stringify({
          firstName: "Jo",
          lastName: "Private",
          email: "private@example.com",
          giftRecipientName: "<script>private</script>",
          publicDisplayName: name,
          publicNameConsent: consent,
        }),
      );
  const admin = (variant = valid, at = url) =>
    handleSponsorshipAdmin(
      new Request(at, {
        headers: {
          "Cf-Access-Jwt-Assertion": variant,
          "Cf-Access-Authenticated-User-Email": "staff@example.com",
        },
      }),
      env,
    );
  const post = (values: Record<string, string>, origin = site) =>
    handleSponsorshipAdmin(
      new Request(url, {
        method: "POST",
        headers: {
          Origin: origin,
          "Cf-Access-Jwt-Assertion": valid,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(values),
      }),
      env,
    );
  const publicStatus = () => handleSponsorshipStatus(new Request(statusUrl), env);
  return { admin, post, sqlite, insert, publicStatus };
}

test("Access rejects spoofed identity, bad signatures, unapproved staff, audience and expiry", async (t) => {
  const { admin, post } = await setup(t);
  const valid = await token();
  const forged = valid.replace(
    /\.([A-Za-z])(?=[^.]*$)/,
    (_, first) => "." + (first === "A" ? "B" : "A"),
  );
  for (const invalid of [
    "",
    forged,
    await token({ aud: ["other"] }),
    await token({ email: "outsider@example.com" }),
    await token({ exp: 1 }),
  ]) {
    assert.equal((await admin(invalid)).status, 403);
  }
  const authorized = await admin(valid);
  assert.equal(authorized.status, 200);
  assert.match(authorized.headers.get("Cache-Control") ?? "", /no-store/);
  assert.equal((await post({ action: "profile" }, "https://other.example")).status, 403);
  assert.equal((await admin(valid, "https://preview.workers.dev/admin/sponsorships")).status, 403);
});

const ref = "MPD-0000000000000001";
const profile = {
  action: "profile",
  id: "existing-dog",
  label: "Example Dog",
  kind: "dog",
  target: "3000",
  availability: "target",
  open: "yes",
};
const record = {
  action: "record",
  reference: ref,
  revision: "0",
  profile: "existing-dog",
  kind: "ongoing",
  start: "2020-01-01",
  monthly: "1500",
  confirm: "yes",
};
test("manual payment, partial funding, expiry, cancellation, certificate and stale writes", async (t) => {
  const { post, insert, sqlite, publicStatus } = await setup(t);
  insert(ref, true);
  assert.equal((await post(profile)).status, 303);
  assert.equal((await post({ ...record, confirm: "" })).status, 400);
  assert.equal((await post({ ...record, confirm: "yes", publish: "yes" })).status, 303);
  assert.deepEqual((await (await publicStatus()).json()).profiles[0], {
    profileId: "existing-dog",
    targetCents: 3000,
    fundedCents: 1500,
    remainingCents: 1500,
    fundingPercent: 50,
    available: true,
    sponsorNames: ["Jo"],
  });
  assert.equal((await post({ ...record, monthly: "3000" })).status, 409);
  assert.equal(
    (await post({ ...record, revision: "1", monthly: "4000", certificate: "yes" })).status,
    303,
  );
  assert.ok(
    sqlite.prepare("SELECT certificate_issued_on FROM sponsorship_records").get()
      ?.certificate_issued_on,
  );
  const full = (await (await publicStatus()).json()).profiles[0];
  assert.equal(full.fundedCents, 4000);
  assert.equal(full.remainingCents, 0);
  assert.equal(full.fundingPercent, 100);
  assert.equal(full.available, false);
  assert.equal(
    (await post({ ...record, revision: "2", kind: "gift", start: "2020-01-31", months: "1" }))
      .status,
    303,
  );
  assert.equal(
    sqlite.prepare("SELECT ends_on FROM sponsorship_records").get()?.ends_on,
    "2020-02-29",
  );
  assert.equal((await (await publicStatus()).json()).profiles[0].fundedCents, 0);
  assert.equal((await post({ ...record, revision: "3", start: "2099-01-01" })).status, 303);
  assert.equal((await (await publicStatus()).json()).profiles[0].fundedCents, 0);
  assert.equal((await post({ ...record, revision: "4", cancel: "yes" })).status, 303);
  assert.equal((await (await publicStatus()).json()).profiles[0].fundedCents, 0);
});

test("public status exposes only funding totals and explicitly consented names", async (t) => {
  const { post, insert, publicStatus, admin } = await setup(t);
  insert(ref, false, "Unconsented Name");
  const second = "MPD-0000000000000002";
  insert(second, true, "private@example.com");
  assert.equal((await post(profile)).status, 303);
  assert.equal((await post({ ...record, publish: "yes" })).status, 400);
  assert.equal((await post({ ...record, reference: second, publish: "yes" })).status, 400);
  assert.equal((await post(record)).status, 303);
  assert.equal((await post({ ...record, reference: second })).status, 303);
  const response = await publicStatus();
  const result = await response.text();
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "https://mypondodog.ithembakuluntu.org",
  );
  assert.doesNotMatch(result, /Unconsented|Private|private|MPD-|certificate|contact|script/);
  assert.deepEqual(JSON.parse(result).profiles[0].sponsorNames, []);
  const page = await admin(undefined, url + "?reference=" + ref);
  const html = await page.text();
  assert.match(html, /&lt;script&gt;private/);
  assert.doesNotMatch(html, /<script>/);
});

test("staff can import historical details without confirming payment", async (t) => {
  const { post, sqlite, publicStatus } = await setup(t);
  const imported = await post({
    action: "import",
    firstName: "Jo",
    lastName: "Example",
    email: "jo@example.com",
  });
  assert.equal(imported.status, 303);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS total FROM sponsorship_records").get()?.total, 0);
  assert.deepEqual((await (await publicStatus()).json()).profiles, []);
});
