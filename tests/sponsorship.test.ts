import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, mock } from "node:test";
import { handleSponsorshipRequest } from "../src/lib/sponsorship.server.ts";

const origin = "https://mypondodog.ithembakuluntu.org";
const url = "https://ithembakuluntu.org/api/sponsorship";

function setup() {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of [
    "0003_sponsorship_submissions.sql",
    "0004_sponsorship_administration.sql",
  ]) {
    sqlite.exec(readFileSync(new URL("../migrations/" + migration, import.meta.url), "utf8"));
  }
  const env = {
    DONATIONS_DB: {
      prepare(sql: string) {
        const statement = sqlite.prepare(sql);
        return {
          bind: (...values: string[]) => ({
            first: async () => statement.get(...values) ?? null,
            run: async () => statement.run(...values),
          }),
        };
      },
    },
  };
  const form = {
    submissionId: crypto.randomUUID(),
    firstName: "Sam <script>",
    lastName: "Example",
    email: "sam@example.com",
    selectionType: "dog",
    selectionName: "Example Dog",
    profileId: "example-dog",
    monthlyContributionCents: 1500,
    sponsorshipType: "gift",
    giftRecipientName: "Jo Example",
    giftDurationMonths: 6,
    totalPaymentCents: 9000,
    publicNameConsent: true,
    publicDisplayName: "Sam",
    privacyAcknowledged: true,
    language: "EN",
    turnstileToken: "mock-token",
  };
  const post = (payload: unknown = form, from = origin) =>
    handleSponsorshipRequest(
      new Request(url, {
        method: "POST",
        headers: { Origin: from, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      env,
    );
  return { sqlite, post, form, env };
}

function upstream(t: import("node:test").TestContext) {
  const previous = {
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
  };
  process.env.BREVO_API_KEY = "mock-brevo";
  process.env.TURNSTILE_SECRET_KEY = "mock-turnstile";
  t.after(() => {
    for (const name of Object.keys(previous) as (keyof typeof previous)[]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    mock.restoreAll();
  });
  const config = {
    hostname: new URL(origin).hostname,
    action: "sponsorship",
    verified: true,
    status: 201,
  };
  const messages: Record<string, unknown>[] = [];
  let pause = Promise.resolve();
  let started = () => {};
  mock.method(globalThis, "fetch", async (destination: string, init: RequestInit) => {
    if (destination === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      assert.equal((init.body as FormData).get("secret"), "mock-turnstile");
      return Response.json({
        success: config.verified,
        hostname: config.hostname,
        action: config.action,
      });
    }
    assert.equal(destination, "https://api.brevo.com/v3/smtp/email");
    messages.push(JSON.parse(String(init.body)));
    started();
    await pause;
    return Response.json({}, { status: config.status });
  });
  return {
    config,
    messages,
    blockSend: () => {
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release = () => {};
      pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { entered, release };
    },
  };
}

test("accepted gift sends escaped email and a replay returns the same reference", async (t) => {
  const { post, form, sqlite } = setup();
  t.after(() => sqlite.close());
  const { messages } = upstream(t);
  const result = await post();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), origin);
  const receipt = await result.json();
  assert.match(receipt.reference, /^MPD-[A-F0-9]{16}$/);
  assert.deepEqual(await (await post()).json(), receipt);
  const conflict = await post({ ...form, firstName: "Different" });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { ok: false, error: "submission_conflict" });
  const stored = sqlite.prepare("SELECT registration_json FROM sponsorship_submissions").get();
  assert.equal(typeof stored?.registration_json, "string");
  assert.equal(JSON.parse(String(stored?.registration_json)).email, "sam@example.com");
  assert.doesNotMatch(String(stored?.registration_json), /turnstileToken|mock-token/);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].sender, {
    name: "iThemba Kuluntu",
    email: "info@ithembakuluntu.org",
  });
  assert.deepEqual(messages[0].to, [{ name: "iThemba Kuluntu", email: "info@ithembakuluntu.org" }]);
  assert.deepEqual(messages[0].replyTo, { name: "Sam <script> Example", email: "sam@example.com" });
  assert.match(String(messages[0].htmlContent), /&lt;script&gt;/);
  assert.match(String(messages[0].textContent), /EUR 90\.00/);
  assert.ok(String(messages[0].textContent).includes(receipt.reference));
});

test("validates strict fields and caps the streamed JSON body before sending", async (t) => {
  const { post, form, sqlite } = setup();
  t.after(() => sqlite.close());
  const { messages } = upstream(t);
  for (const invalid of [
    { monthlyContributionCents: 999 },
    { totalPaymentCents: 9001 },
    { giftRecipientName: "" },
    { privacyAcknowledged: false },
    { publicNameConsent: false },
    { language: "FR" },
    { sponsorshipType: "ongoing" },
    { unexpected: true },
    { profileId: "dog\n" },
  ])
    assert.equal((await post({ ...form, ...invalid })).status, 400);
  assert.equal((await post({ ...form, firstName: "x".repeat(8200) })).status, 413);
  assert.equal(messages.length, 0);
});

test("rejects failed Turnstile validation, wrong action and wrong hostname", async (t) => {
  const { post, sqlite } = setup();
  t.after(() => sqlite.close());
  const { config, messages } = upstream(t);
  config.verified = false;
  assert.equal((await post()).status, 403);
  config.verified = true;
  config.action = "contact";
  assert.equal((await post()).status, 403);
  config.action = "sponsorship";
  config.hostname = "ithembakuluntu.org";
  assert.equal((await post()).status, 403);
  assert.equal(messages.length, 0);
});

test("only the microsite receives CORS headers and POST preflight", async (t) => {
  const { env, post, form, sqlite } = setup();
  t.after(() => sqlite.close());
  const options = (from: string, method = "POST") =>
    handleSponsorshipRequest(
      new Request(url, {
        method: "OPTIONS",
        headers: {
          Origin: from,
          "Access-Control-Request-Method": method,
          "Access-Control-Request-Headers": "content-type",
        },
      }),
      env,
    );
  const allowed = await options(origin);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(allowed.headers.get("Access-Control-Allow-Methods"), "POST");
  assert.equal(allowed.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  assert.equal(allowed.headers.get("Access-Control-Allow-Credentials"), null);
  assert.equal((await options(origin, "PUT")).status, 403);
  for (const response of [
    await options("https://evil.example"),
    await post(form, "https://ithembakuluntu.org"),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  }
});

test("concurrent submits have only one Brevo send and acceptance is persisted", async (t) => {
  const { post, sqlite } = setup();
  t.after(() => sqlite.close());
  const { messages, blockSend } = upstream(t);
  const { entered, release } = blockSend();
  const first = post();
  await entered;
  try {
    const duplicate = await post();
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { ok: false, error: "submission_pending" });
    assert.equal(messages.length, 1);
  } finally {
    release();
  }
  assert.deepEqual(await (await first).json(), await (await post()).json());
});

test("explicit Brevo rejection can be retried, while uncertain delivery cannot be resent", async (t) => {
  const { post, form, sqlite } = setup();
  t.after(() => sqlite.close());
  const { config, messages } = upstream(t);
  config.status = 429;
  const rejected = await post();
  assert.equal(rejected.status, 503);
  assert.deepEqual(await rejected.json(), { ok: false, error: "service" });
  config.status = 201;
  assert.equal((await post()).status, 200);
  const another = { ...form, submissionId: crypto.randomUUID() };
  config.status = 502;
  assert.equal((await post(another)).status, 503);
  assert.equal((await post(another)).status, 409);
  assert.equal(messages.length, 3);
});
