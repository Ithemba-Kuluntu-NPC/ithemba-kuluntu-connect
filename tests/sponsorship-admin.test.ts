import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { hmac } from "../src/lib/stripe-security.server.ts";
import {
  handleSponsorshipAdmin,
  handleSponsorshipStatus,
} from "../src/lib/sponsorship-admin.server.ts";

const site = "https://ithembakuluntu.org";
const url = site + "/admin/sponsorships";
const statusUrl = site + "/api/sponsorship/status";
const config = {
  SPONSOR_AUTH_SECRET: "f".repeat(64),
  SPONSOR_ADMIN_EMAILS: "staff@example.com",
};
const testToken = "a".repeat(64);
const valid = "__Host-pondo-staff=" + testToken;
const clock = () => Math.floor(Date.now() / 1000);

async function setup(t: TestContext) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const filename of [
    "0003_sponsorship_submissions.sql",
    "0004_sponsorship_administration.sql",
    "0005_sponsorship_email_auth.sql",
  ]) {
    sqlite.exec(readFileSync(new URL("../migrations/" + filename, import.meta.url), "utf8"));
  }
  const previous = process.env.BREVO_API_KEY;
  process.env.BREVO_API_KEY = "mock-key";
  t.after(() => {
    if (previous === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = previous;
  });
  const messages: { to: { email: string }[]; textContent: string }[] = [];
  t.mock.method(globalThis, "fetch", async (destination: string, init: RequestInit) => {
    assert.equal(destination, "https://api.brevo.com/v3/smtp/email");
    messages.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 201 });
  });
  const env = {
    ...config,
    DONATIONS_DB: {
      async batch<T>(statements: { all<U>(): Promise<{ results: U[] }> }[]) {
        sqlite.exec("BEGIN");
        try {
          const results = [];
          for (const stmt of statements) results.push(await stmt.all<T>());
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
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
  const sessionHash = await hmac(
    config.SPONSOR_AUTH_SECRET,
    JSON.stringify(["pondo-auth-v1", "session", testToken]),
  );
  sqlite
    .prepare("INSERT INTO sponsorship_auth_sessions VALUES (?,?,?)")
    .run(sessionHash, "staff@example.com", clock() + 60);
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
        headers: { Cookie: variant, "Cf-Access-Authenticated-User-Email": "staff@example.com" },
      }),
      env,
    );
  const background: Promise<void>[] = [];
  const post = (values: Record<string, string>, origin = site, session = valid) =>
    handleSponsorshipAdmin(
      new Request(url, {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: session,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(values),
      }),
      env,
      (promise) => {
        background.push(promise);
      },
    );
  const publicStatus = () => handleSponsorshipStatus(new Request(statusUrl), env);
  return { admin, post, sqlite, insert, publicStatus, env, messages, background };
}

test("email auth rejects missing configuration, forged sessions and cross-origin writes", async (t) => {
  const { admin, post, env, sqlite } = await setup(t);
  assert.equal(
    (await handleSponsorshipAdmin(new Request(url), { ...env, SPONSOR_AUTH_SECRET: undefined }))
      .status,
    503,
  );
  assert.match(
    await (await admin("__Host-pondo-staff=" + "b".repeat(64))).text(),
    /Send sign-in code/,
  );
  assert.equal((await post({ action: "profile" }, site, "")).status, 403);
  assert.equal(
    (
      await post(
        { action: "request-code", email: "staff@example.com" },
        "https://other.example",
        "",
      )
    ).status,
    403,
  );
  assert.equal((await post({ action: "profile" }, "https://other.example")).status, 403);
  assert.equal((await admin(valid, "https://preview.workers.dev/admin/sponsorships")).status, 403);
  const signIn = await admin("");
  assert.equal(signIn.headers.get("Referrer-Policy"), "same-origin");
  assert.equal((await post({ action: "request-code" }, "null", "")).status, 403);
  assert.match(await (await admin()).text(), /Sponsorship registrations/);
  sqlite.prepare("UPDATE sponsorship_auth_sessions SET expires_at = 0").run();
  assert.match(await (await admin()).text(), /Send sign-in code/);
});

test("email auth gives indistinguishable requests, browser-bound single-use codes and revocable cookies", async (t) => {
  const { admin, post, sqlite, messages, background, env } = await setup(t);
  const unknown = await post({ action: "request-code", email: "outsider@example.com" }, site, "");
  const request = await post({ action: "request-code", email: "STAFF@example.com" }, site, "");
  assert.equal(await request.text(), await unknown.text());
  await Promise.all(background);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to[0].email, "staff@example.com");
  const code = messages[0].textContent.match(/\b\d{8}\b/)![0];
  const challenge = request.headers.getSetCookie()[0].split(";")[0];
  assert.doesNotMatch(
    JSON.stringify(sqlite.prepare("SELECT * FROM sponsorship_auth_codes").all()),
    new RegExp(code),
  );
  const verification = { action: "verify-code", code };
  assert.equal((await post(verification, site, "")).status, 200);
  assert.equal(
    (await post(verification, site, unknown.headers.getSetCookie()[0].split(";")[0])).status,
    200,
  );
  const responses = await Promise.all([
    post(verification, site, challenge),
    post(verification, site, challenge),
  ]);
  const successful = responses.filter((res) => res.status === 303);
  assert.equal(successful.length, 1);
  const props = successful[0].headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-pondo-staff="))!;
  assert.match(props, /Path=\/; Max-Age=28800; Secure; HttpOnly; SameSite=Strict/);
  const session = props.split(";")[0];
  assert.match(await (await admin(session)).text(), /Sponsorship registrations/);
  const removedStaff = await handleSponsorshipAdmin(
    new Request(url, { headers: { Cookie: session } }),
    {
      ...env,
      SPONSOR_ADMIN_EMAILS: "other@example.com",
    },
  );
  assert.match(await removedStaff.text(), /Send sign-in code/);
  assert.equal((await post({ action: "logout" }, "https://other.example", session)).status, 403);
  assert.equal((await post({ action: "logout" }, site, session)).status, 303);
  assert.match(await (await admin(session)).text(), /Send sign-in code/);
});

test("email auth limits sends and attempts and rejects expired codes", async (t) => {
  const { post, sqlite, messages, background } = await setup(t);
  const request = await post({ action: "request-code", email: "staff@example.com" }, site, "");
  await Promise.all(background);
  const limited = await post({ action: "request-code", email: "staff@example.com" }, site, "");
  await Promise.all(background);
  assert.equal(await request.text(), await limited.text());
  assert.equal(messages.length, 1);
  const challenge = request.headers.getSetCookie()[0].split(";")[0];
  const code = messages[0].textContent.match(/\b\d{8}\b/)![0];
  sqlite.prepare("UPDATE sponsorship_auth_codes SET expires_at = 0").run();
  assert.equal((await post({ action: "verify-code", code }, site, challenge)).status, 200);
  sqlite.prepare("UPDATE sponsorship_auth_codes SET expires_at = ?").run(clock() + 600);
  const wrong = code === "00000000" ? "11111111" : "00000000";
  for (let i = 0; i < 5; i++) {
    assert.equal((await post({ action: "verify-code", code: wrong }, site, challenge)).status, 200);
  }
  assert.equal((await post({ action: "verify-code", code }, site, challenge)).status, 200);
  assert.equal(
    sqlite.prepare("SELECT attempts_left FROM sponsorship_auth_codes").get()?.attempts_left,
    0,
  );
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
    sponsorCount: 1,
    anonymousSponsorCount: 0,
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

test("overview calculates private funding and displays registered sponsor names and actual contributions", async (t) => {
  const { admin, post, sqlite, insert, publicStatus } = await setup(t);
  for (const [id, label, kind, target] of [
    ["dog-a", "White Dog", "dog", "3000"],
    ["dog-b", "Puppy Pack", "pack", "7000"],
    ["family", "Pondo Dogs Family", "family", "1000"],
    ["dog-c", "Unfunded Dog", "dog", "2000"],
  ]) {
    assert.equal((await post({ ...profile, id, label, kind, target })).status, 303);
  }
  const create = async (number: number, overrides: Record<string, string>) => {
    const reference = "MPD-" + String(number).padStart(16, "0");
    insert(reference, true, "Published Alias");
    sqlite
      .prepare(
        "UPDATE sponsorship_submissions SET registration_json = json_set(registration_json, '$.firstName', 'Redacted', '$.lastName', 'Sponsor', '$.email', 'redacted@example.invalid') WHERE reference = ?",
      )
      .run(reference);
    assert.equal((await post({ ...record, reference, ...overrides })).status, 303);
    return reference;
  };
  const today = new Date().toISOString().slice(0, 10);
  await create(21, { profile: "dog-a", monthly: "4500", publish: "yes", certificate: "yes" });
  await create(22, { profile: "dog-b", monthly: "2000", kind: "gift", months: "2", start: today });
  await create(23, { profile: "family", monthly: "1000" });
  await create(24, {
    profile: "dog-c",
    monthly: "2200",
    kind: "gift",
    months: "1",
    start: "2020-01-01",
  });
  await create(25, { profile: "dog-c", monthly: "2200", start: "2099-01-01" });
  await create(26, { profile: "dog-c", monthly: "2200", cancel: "yes" });
  sqlite
    .prepare(
      "INSERT INTO sponsorship_submissions VALUES (?, ?, 'fingerprint', 'accepted', ?, NULL)",
    )
    .run(crypto.randomUUID(), "MPD-0000000000000027", Date.now());
  const dashboard = await admin();
  const html = await dashboard.text();
  assert.equal(dashboard.status, 200);
  assert.match(html, /€120\.00.*Total monthly funding target/);
  assert.match(html, /€65\.00.*Confirmed monthly funding/);
  assert.match(html, /€70\.00.*Remaining monthly funding required/);
  assert.match(html, /<strong>3<\/strong><span>Active sponsorships/);
  assert.match(html, /41\.66%/);
  assert.match(html, /1 of 3<\/strong> dog and pack profiles fully funded/);
  assert.match(html, /<strong>1<\/strong> registrations awaiting payment/);
  assert.match(html, /<strong>2<\/strong> active sponsorships with outstanding certificates/);
  assert.match(html, /€10\.00<\/strong> Family unrestricted monthly support/);
  assert.match(html, /Redacted Sponsor<\/td>[\s\S]*?White Dog<\/td><td>€45\.00/);
  assert.doesNotMatch(html, /Published Alias/);
  const payload = await (await publicStatus()).json();
  assert.deepEqual(
    payload.profiles.map(
      ({ profileId, fundedCents }: { profileId: string; fundedCents: number }) => [
        profileId,
        fundedCents,
      ],
    ),
    [
      ["dog-a", 4500],
      ["dog-b", 2000],
      ["dog-c", 0],
    ],
  );
  assert.doesNotMatch(JSON.stringify(payload), /Redacted|Funding overview|Family/);
  if (process.env.PONDO_SCREENSHOT_HTML) writeFileSync(process.env.PONDO_SCREENSHOT_HTML, html);
});

test("deletion requires staff, origin and confirmation, rolls back on failure and removes funding", async (t) => {
  const { admin, post, sqlite, insert, publicStatus } = await setup(t);
  insert(ref, true, "Visible Alias");
  assert.equal((await post(profile)).status, 303);
  assert.equal((await post({ ...record, publish: "yes", certificate: "yes" })).status, 303);
  const deletion = { action: "delete", reference: ref, revision: "1", confirmed: "yes" };
  assert.match(
    await (await admin(undefined, url + "?delete=" + ref)).text(),
    /Permanently delete[\s\S]*?Jo Private[\s\S]*?Example Dog[\s\S]*?public funding progress/,
  );
  assert.equal((await post(deletion, site, "")).status, 403);
  assert.equal((await post(deletion, "https://other.example")).status, 403);
  assert.equal((await post({ ...deletion, confirmed: "" })).status, 400);
  assert.equal((await post({ ...deletion, revision: "0" })).status, 409);
  sqlite.exec(
    "CREATE TRIGGER fail_delete BEFORE DELETE ON sponsorship_submissions BEGIN SELECT RAISE(ABORT, 'test only'); END",
  );
  assert.equal((await post(deletion)).status, 503);
  assert.equal((await (await publicStatus()).json()).profiles[0].fundedCents, 1500);
  sqlite.exec("DROP TRIGGER fail_delete");
  const historical = "MPD-0000000000000009";
  sqlite
    .prepare(
      "INSERT INTO sponsorship_submissions VALUES (?, ?, 'fingerprint', 'accepted', ?, NULL)",
    )
    .run(crypto.randomUUID(), historical, Date.now());
  const response = await post(deletion);
  assert.equal(response.status, 303);
  assert.match(
    await (await admin(undefined, site + response.headers.get("Location"))).text(),
    /Registration permanently deleted/,
  );
  assert.equal((await admin(undefined, url + "?reference=" + ref)).status, 404);
  const current = (await (await publicStatus()).json()).profiles[0];
  assert.equal(current.fundedCents, 0);
  assert.deepEqual(current.sponsorNames, []);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sponsorship_auth_sessions").get()?.n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sponsorship_submissions").get()?.n, 1);
  assert.equal((await post({ ...deletion, reference: historical, revision: "0" })).status, 303);
});

test("CSV export is private, BOM-prefixed, escaped and includes historical and managed data", async (t) => {
  const { admin, post, sqlite, insert } = await setup(t);
  insert(ref, true, "Alias");
  sqlite
    .prepare("UPDATE sponsorship_submissions SET registration_json = ? WHERE reference = ?")
    .run(
      JSON.stringify({
        firstName: " =1+1",
        lastName: 'Doe, "Jane"',
        email: "example@example.invalid",
        giftRecipientName: "Recipient",
        giftDurationMonths: 2,
        totalPaymentCents: 2000,
        publicNameConsent: true,
        publicDisplayName: "Alias",
        language: "de",
      }),
      ref,
    );
  assert.equal((await post(profile)).status, 303);
  assert.equal(
    (await post({ ...record, kind: "gift", months: "2", certificate: "yes" })).status,
    303,
  );
  sqlite
    .prepare(
      "INSERT INTO sponsorship_submissions VALUES (?, ?, 'fingerprint', 'accepted', ?, NULL)",
    )
    .run(crypto.randomUUID(), "MPD-0000000000000008", Date.now());
  const path = url + "?export=csv";
  const anonymous = await admin("", path);
  assert.match(await anonymous.text(), /Send sign-in code/);
  assert.equal(anonymous.headers.get("Content-Disposition"), null);
  const response = await admin(undefined, path);
  assert.match(
    response.headers.get("Content-Disposition") ?? "",
    /pondo-dogs-sponsorships-\d{4}-\d\d-\d\d\.csv/,
  );
  assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [239, 187, 191]);
  const csv = new TextDecoder().decode(bytes);
  assert.match(csv, /"' =1\+1","Doe, ""Jane""","example@example\.invalid"/);
  assert.match(
    csv,
    /"Example Dog","existing-dog","gift","15\.00","Recipient","2","30\.00","Confirmed","Expired"/,
  );
  assert.match(csv, /"Issued","\d{4}-\d\d-\d\d","Yes","Alias","de"/);
  assert.match(csv, /"MPD-0000000000000008","[^"]+","",""/);
  assert.doesNotMatch(csv, /fingerprint|mock-key|token_hash|staff@example.com/);
});

test("V8.4 sponsor counts resolve identity and consent per active profile without exposing private data", async (t) => {
  const { sqlite, post, publicStatus } = await setup(t);
  for (const id of ["lot-pup", "second-pack", "empty-pack", "family"]) {
    assert.equal(
      (await post({ ...profile, id, target: "9000", kind: id === "family" ? "family" : "pack" }))
        .status,
      303,
    );
  }
  async function register(
    number: number,
    email: string | null,
    name: string,
    publish: boolean,
    overrides: Record<string, string> = {},
  ) {
    const reference = "MPD-" + String(number).padStart(16, "0");
    const data =
      email === null
        ? null
        : JSON.stringify({
            email,
            firstName: "PrivateName",
            publicDisplayName: name,
            publicNameConsent: true,
          });
    sqlite
      .prepare("INSERT INTO sponsorship_submissions VALUES (?, ?, 'fingerprint', 'accepted', ?, ?)")
      .run(crypto.randomUUID(), reference, Date.now(), data);
    assert.equal(
      (
        await post({
          ...record,
          reference,
          profile: "lot-pup",
          ...(publish ? { publish: "yes" } : {}),
          ...overrides,
        })
      ).status,
      303,
    );
    return reference;
  }
  await register(30, " SAME@example.invalid ", "Shared", true);
  const duplicate = await register(31, "same@example.invalid", "Shared", true);
  await register(32, "different@example.invalid", "Shared", true);
  await register(33, "hidden@example.invalid", "Hidden Alias", false);
  await register(34, "invalid@example.invalid", "123", false);
  await register(35, null, "", false);
  await register(36, "future@example.invalid", "Future", true, { start: "2099-01-01" });
  await register(37, "expired@example.invalid", "Expired", true, { kind: "gift", months: "1" });
  await register(38, "same@example.invalid", "Shared", true, {
    profile: "second-pack",
    kind: "gift",
    months: "1",
    start: new Date().toISOString().slice(0, 10),
  });
  await register(39, "family@example.invalid", "Family Name", true, { profile: "family" });
  await register(40, "cancelled@example.invalid", "Cancelled", true, { cancel: "yes" });
  const read = async () => {
    const response = await publicStatus();
    assert.equal(response.status, 200);
    const json = await response.text();
    assert.doesNotMatch(
      json,
      /@|PrivateName|MPD-|Hidden Alias|Family Name|Future|Expired|Cancelled/,
    );
    const rows = JSON.parse(json).profiles;
    for (const row of rows) {
      assert.ok(Number.isInteger(row.sponsorCount) && Number.isInteger(row.anonymousSponsorCount));
      assert.equal(row.sponsorCount, row.sponsorNames.length + row.anonymousSponsorCount);
    }
    return new Map(rows.map((row) => [row.profileId, row]));
  };
  let rows = await read();
  const { sponsorNames, sponsorCount, anonymousSponsorCount, fundedCents, fundingPercent } =
    rows.get("lot-pup") as Record<string, unknown>;
  assert.deepEqual(
    { sponsorNames, sponsorCount, anonymousSponsorCount, fundedCents, fundingPercent },
    {
      sponsorNames: ["Shared", "Shared"],
      sponsorCount: 4,
      anonymousSponsorCount: 2,
      fundedCents: 9000,
      fundingPercent: 100,
    },
  );
  assert.equal(rows.has("family"), false);
  assert.equal((rows.get("second-pack") as { sponsorCount: number }).sponsorCount, 1);
  assert.equal((rows.get("empty-pack") as { sponsorCount: number }).sponsorCount, 0);
  sqlite
    .prepare(
      "UPDATE sponsorship_submissions SET registration_json = json_set(registration_json, '$.publicDisplayName', 'New Label') WHERE reference = ?",
    )
    .run(duplicate);
  assert.deepEqual(((await read()).get("lot-pup") as { sponsorNames: string[] }).sponsorNames, [
    "Shared",
  ]);
  sqlite
    .prepare(
      "UPDATE sponsorship_submissions SET registration_json = json_set(registration_json, '$.publicDisplayName', 'Shared', '$.publicNameConsent', json('false')) WHERE reference = ?",
    )
    .run(duplicate);
  rows = await read();
  assert.equal((rows.get("lot-pup") as { anonymousSponsorCount: number }).anonymousSponsorCount, 3);
  assert.equal(
    (await post({ action: "delete", reference: duplicate, revision: "1", confirmed: "yes" }))
      .status,
    303,
  );
  const after = (await read()).get("lot-pup") as { sponsorNames: string[]; fundedCents: number };
  assert.deepEqual(after.sponsorNames, ["Shared", "Shared"]);
  assert.equal(after.fundedCents, 7500);
});
