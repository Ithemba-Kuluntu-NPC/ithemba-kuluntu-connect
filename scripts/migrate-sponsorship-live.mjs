import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
const accountId = "794969a4f7a2e41ac24852f2c006a8ef";
const databaseId = "67acffe7-2412-44ce-817d-1d7f316d9392";
const name = "0003_sponsorship_submissions.sql";
const expected = ["submission_id", "reference", "fingerprint", "state", "created_at"];
let stage = "authorization";
try {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.GITHUB_REPOSITORY, "Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect");
  assert.equal(process.env.GITHUB_REF, "refs/heads/codex/sponsorship-release-operations");
  const { accountId: configuredAccount, apiToken } = JSON.parse(process.env.D1_CONNECTION ?? "null");
  assert.ok(configuredAccount === accountId && typeof apiToken === "string" && apiToken.length > 20);
  const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
  assert.equal(createHash("sha256").update(sql).digest("hex"),
    "fef23d0a16ebbb630132e39a074a24c706e4547edc71062b23dde6f397a85f76");
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}`;
  async function request(query) {
    const response = await fetch(base + (query ? "/query" : ""), {
      method: query ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      ...(query && { body: JSON.stringify({ sql: query }) }),
    });
    assert.ok(response.ok, `Cloudflare HTTP ${response.status}`);
    const result = await response.json();
    assert.equal(result.success, true);
    if (query) assert.ok(result.result.every((statement) => statement.success));
    return result.result;
  }
  async function rows(query) {
    return (await request(query))[0].results;
  }
  stage = "target";
  const target = await request();
  assert.equal(target.uuid, databaseId);
  assert.equal(target.name, "ithemba-donations-live");
  const readTracking = () => rows("SELECT name FROM d1_migrations ORDER BY id");
  const readSchema = () => rows("SELECT type, name, sql FROM sqlite_master WHERE tbl_name <> 'sponsorship_submissions' ORDER BY type, name");
  stage = "baseline";
  const tracking = (await readTracking()).map(({ name }) => name);
  assert.ok(tracking.includes("0001_donations.sql") && tracking.includes("0002_paypal.sql"));
  const before = await readSchema();
  for (const table of ["donations", "donation_events", "donation_rate_limits", "paypal_attempts", "paypal_payments"]) {
    assert.ok(before.some((item) => item.type === "table" && item.name === table));
  }
  const columns = async () => (await rows("PRAGMA table_info('sponsorship_submissions')")).map(({ name }) => name);
  const priorColumns = await columns();
  if (priorColumns.length) assert.deepEqual(priorColumns, expected);
  stage = "apply";
  await request(`${sql}\nINSERT OR IGNORE INTO d1_migrations(name) VALUES ('${name}');`);
  stage = "verify";
  assert.deepEqual(await columns(), expected);
  assert.deepEqual(await readSchema(), before);
  assert.deepEqual((await readTracking()).map(({ name }) => name), tracking.includes(name) ? tracking : [...tracking, name]);
  console.log("Migration 0003 recorded on ithemba-donations-live. Existing donation and PayPal schema verified. Only the sponsorship table and migration ledger were written.");
} catch {
  console.error(`Sponsorship migration could not be confirmed at stage: ${stage}`);
  process.exitCode = 1;
}
