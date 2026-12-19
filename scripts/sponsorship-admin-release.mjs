import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
const account = "794969a4f7a2e41ac24852f2c006a8ef";
const database = "67acffe7-2412-44ce-817d-1d7f316d9392";
const cfBase = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const worker = "/workers/scripts/tanstack-start-app";
const d1 = "/d1/database/" + database;
const site = "https://ithembakuluntu.org";
const microsite = "https://mypondodog.ithembakuluntu.org";
const migration = "0004_sponsorship_administration.sql";
const expectedTables = ["sponsorship_profiles", "sponsorship_records"];
const workerToken = process.env.WORKER_CONNECTION;
const { accountId, apiToken } = JSON.parse(process.env.D1_CONNECTION ?? "{}");
let stage = "authorization";
let promoted;
async function cf(path, token, payload) {
  const res = await fetch(cfBase + path, {
    method: payload ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(payload && { body: JSON.stringify(payload) }),
  });
  if (!res.ok) throw new Error(`Cloudflare HTTP ${res.status}`);
  const data = await res.json();
  assert.equal(data.success, true);
  return data.result;
}
async function sql(query) {
  const result = await cf(d1 + "/query", apiToken, { sql: query });
  assert.ok(result.every((statement) => statement.success));
  return result[0].results;
}
const bindings = (version) => [...version.resources.bindings].sort((a, b) => a.name.localeCompare(b.name));
async function active() {
  const result = await cf(worker + "/deployments", workerToken);
  return [...(result.deployments ?? result)].sort((a,b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0].versions;
}
async function tracking() {
  return (await sql("SELECT name FROM d1_migrations ORDER BY id")).map(({name}) => name);
}
async function migrate() {
  stage = "database identity";
  const target = await cf(d1, apiToken);
  assert.equal(target.uuid, database);
  assert.equal(target.name, "ithemba-donations-live");
  stage = "migration baseline";
  const before = await tracking();
  assert.ok(before.includes("0001_donations.sql") && before.includes("0002_paypal.sql") && before.includes("0003_sponsorship_submissions.sql"));
  const schema = () => sql("SELECT type,name,sql FROM sqlite_master WHERE tbl_name NOT IN ('sponsorship_submissions','sponsorship_profiles','sponsorship_records') ORDER BY type,name");
  const schemaBefore = await schema();
  const source = await readFile(new URL("../migrations/" + migration, import.meta.url), "utf8");
  assert.equal(createHash("sha256").update(source).digest("hex"), "1b663b4552d6b61ace841dc0aa99268335c7cc69872363aadd666e58193767c0");
  if (!before.includes(migration)) {
    const prior = await sql("PRAGMA table_info('sponsorship_submissions')");
    assert.ok(!prior.some(({name}) => name === "registration_json"));
    stage = "apply only migration 0004";
    await sql(`${source}\nINSERT INTO d1_migrations(name) VALUES ('${migration}');`);
  }
  stage = "migration verification";
  assert.deepEqual(await tracking(), before.includes(migration) ? before : [...before, migration]);
  assert.deepEqual(await schema(), schemaBefore);
  assert.ok((await sql("PRAGMA table_info('sponsorship_submissions')")).some(({name}) => name === "registration_json"));
  assert.deepEqual((await sql("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sponsorship_profiles','sponsorship_records') ORDER BY name")).map(({name}) => name), expectedTables);
  console.log("::notice::Migration 0003 confirmed and 0004 recorded on ithemba-donations-live. Existing donation schema unchanged.");
}
async function inspectAccess() {
  try {
    const apps = await cf("/access/apps?per_page=100", workerToken);
    const matching = apps.filter((app) => [app.domain, ...(app.self_hosted_domains ?? [])]
      .some((domain) => typeof domain === "string" && domain.startsWith("ithembakuluntu.org/admin/sponsorships")));
    console.log(`::notice::Access applications matching the admin path: ${matching.length}.`);
  } catch (error) {
    console.log(`::notice::Existing Worker deployment credential cannot inspect Access applications (${/^Cloudflare HTTP \d+$/.test(error.message) ? error.message : "unavailable"}).`);
  }
  const settings = await cf(worker + "/settings", workerToken);
  const names = new Set(settings.bindings.map(({name}) => name));
  const required = ["SPONSOR_ACCESS_ISSUER", "SPONSOR_ACCESS_AUDIENCE", "SPONSOR_ADMIN_EMAILS"];
  console.log(`::notice::Worker admin bindings: ${required.map((name) => `${name}=${names.has(name) ? "present" : "missing"}`).join(", ")}.`);
}
const call = (path, opts = {}) => fetch(site + path, { ...opts, redirect: "manual", signal: AbortSignal.timeout(15_000) });
async function deploy() {
  stage = "verify merged source";
  const github = "https://api.github.com/repos/Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect";
  async function get(path) {
    const res = await fetch(github + path, { headers: {Authorization: `Bearer ${process.env.REPO_TOKEN}`}, signal: AbortSignal.timeout(15_000) });
    assert.ok(res.ok);
    return res.json();
  }
  const pr = await get("/pulls/38");
  const main = await get("/commits/main");
  const built = await get("/commits/b2e75a9ad67799f8e3ea5f44089913143fec403a");
  assert.equal(pr.merged, true);
  assert.equal(main.sha, pr.merge_commit_sha);
  assert.equal(main.commit.tree.sha, built.commit.tree.sha);
  stage = "verify production migration";
  assert.ok((await tracking()).includes(migration));
  stage = "compare live and candidate bindings";
  const prior = await active();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].percentage, 100);
  const candidate = "2d776efa-4f0b-40d3-becc-b6c77b7e2c06";
  const existing = await cf(worker + "/versions/" + prior[0].version_id, workerToken);
  const next = await cf(worker + "/versions/" + candidate, workerToken);
  assert.deepEqual(bindings(existing), bindings(next));
  assert.deepEqual(existing.resources.script_runtime, next.resources.script_runtime);
  const names = new Map(bindings(next).map((b) => [b.name, b]));
  assert.equal(names.get("DONATIONS_DB")?.id, database);
  for (const secret of ["BREVO_API_KEY", "TURNSTILE_SECRET_KEY"]) assert.equal(names.get(secret)?.type, "secret_text");
  const status = await call("/api/sponsorship/status");
  if (status.status !== 200) {
    assert.ok([404, 405].includes(status.status));
    stage = "promote verified merged Worker version";
    assert.deepEqual(await active(), prior);
    await cf(worker + "/deployments", workerToken, {
      strategy: "percentage", versions: [{version_id: candidate, percentage: 100}],
    });
    promoted = { prior, candidate };
    assert.deepEqual(await active(), [{version_id: candidate, percentage: 100}]);
  }
  console.log(`::notice::Production Worker ${(await active())[0].version_id} verified at 100% traffic.`);
}
async function smoke() {
  stage = "public status";
  let response;
  for (let attempt = 0; attempt < 6; attempt++) {
    response = await call("/api/sponsorship/status", { headers: { Origin: microsite } });
    if (response.status === 200) break;
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), microsite);
  const body = await response.json();
  assert.equal(body.currency, "EUR");
  assert.ok(Array.isArray(body.profiles));
  console.log(`::notice::Public status passed (${body.profiles.length} configured profiles).`);
  stage = "unauthorised admin access";
  for (const path of ["/admin/sponsorships", "/admin/sponsorships/"]) {
    const r = await call(path);
    assert.ok([302, 303, 307, 401, 403, 404].includes(r.status));
    if (path === "/admin/sponsorships") assert.notEqual(r.status, 404);
  }
  console.log("::notice::Unauthorised admin access denied or challenged.");
  stage = "existing registration";
  const preflight = await call("/api/sponsorship", { method: "OPTIONS", headers: { Origin: microsite, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), microsite);
  const bad = await call("/api/sponsorship", { method:"POST", headers:{Origin:microsite,"Content-Type":"application/json"}, body:"{}" });
  assert.equal(bad.status, 400);
  console.log("::notice::Existing signup preflight and empty-payload rejection passed; no registration or email.");
  stage = "donation paths";
  assert.equal((await call("/donate")).status, 200);
  for (const [path,mode] of [["/api/donations/config","live"],["/api/paypal/config","production"]]) {
    const r = await call(path); assert.equal(r.status, 200); assert.equal((await r.json()).mode, mode);
  }
  console.log("::notice::Donation page, Stripe live config and PayPal production config passed.");
}
try {
  assert.equal(process.env.GITHUB_REPOSITORY, "Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect");
  assert.equal(process.env.GITHUB_REF, "refs/heads/codex/sponsorship-admin-release");
  assert.ok(accountId === account && apiToken?.length > 20 && workerToken?.length > 20);
  if (process.argv[2] === "migrate") {
    await migrate();
    stage = "Worker authentication configuration inventory";
    await inspectAccess();
  } else if (process.argv[2] === "deploy") {
    await deploy();
    await smoke();
  } else assert.fail();
} catch (e) {
  const status = /^Cloudflare HTTP \d+$/.test(e.message) ? ` (${e.message})` : "";
  console.error(`::error::Release step failed at ${stage}${status}.`);
  if (promoted) {
    try {
      assert.deepEqual(await active(), [{version_id: promoted.candidate, percentage: 100}]);
      await cf(worker + "/deployments", workerToken, { strategy: "percentage", versions: promoted.prior });
      assert.deepEqual(await active(), promoted.prior);
      console.error("::error::Restored the prior Worker version after release verification failed.");
    } catch {
      console.error("::error::Rollback could not be confirmed; inspect active production version.");
    }
  }
  process.exitCode = 1;
}
