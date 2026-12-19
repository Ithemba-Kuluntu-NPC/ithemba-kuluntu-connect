import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
const account = "794969a4f7a2e41ac24852f2c006a8ef";
const database = "67acffe7-2412-44ce-817d-1d7f316d9392";
const cfBase = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const worker = "/workers/scripts/tanstack-start-app";
const d1 = "/d1/database/" + database;
const site = "https://ithembakuluntu.org";
const microsite = "https://mypondodog.ithembakuluntu.org";
const migration = "0005_sponsorship_email_auth.sql";
const head = "5fbf8913c31ccdbaf15da4a7c71708e5a91fd381";
const expectedTables = ["sponsorship_auth_codes", "sponsorship_auth_limits", "sponsorship_auth_sessions"];
const workerToken = process.env.WORKER_CONNECTION;
const { accountId, apiToken } = JSON.parse(process.env.D1_CONNECTION ?? "{}");
let stage = "authorization";
let promoted;
async function cf(path, token, payload, method = payload ? "POST" : "GET") {
  const res = await fetch(cfBase + path, {
    method, redirect: "error", signal: AbortSignal.timeout(30_000),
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
  assert.ok(before.includes("0003_sponsorship_submissions.sql") && before.includes("0004_sponsorship_administration.sql"));
  const schema = () => sql("SELECT type,name,sql FROM sqlite_master WHERE tbl_name NOT IN ('sponsorship_auth_codes','sponsorship_auth_limits','sponsorship_auth_sessions') ORDER BY type,name");
  const catalogue = () => sql("SELECT * FROM sponsorship_profiles ORDER BY id");
  const schemaBefore = await schema();
  const profilesBefore = await catalogue();
  assert.equal(profilesBefore.length, 19);
  const source = await readFile(new URL("../migrations/" + migration, import.meta.url), "utf8");
  assert.equal(createHash("sha256").update(source).digest("hex"), "2486d5ce3472efba5e829199d4b860ca4060b5265b6c30cf8e811a905d9cdc99");
  if (!before.includes(migration)) {
    stage = "apply only migration 0005";
    await sql(`${source}\nINSERT INTO d1_migrations(name) VALUES ('${migration}');`);
  }
  stage = "migration verification";
  assert.deepEqual(await tracking(), before.includes(migration) ? before : [...before, migration]);
  assert.deepEqual(await schema(), schemaBefore);
  assert.deepEqual(await catalogue(), profilesBefore);
  assert.deepEqual((await sql("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sponsorship_auth_codes','sponsorship_auth_limits','sponsorship_auth_sessions') ORDER BY name")).map(({name}) => name), expectedTables);
  console.log("::notice::Migration 0005 recorded after 0004. Existing schema and all 19 catalogue records match the pre-migration snapshot.");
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
  const pr = await get("/pulls/40");
  const main = await get("/commits/main");
  const built = await get("/commits/" + head);
  assert.equal(pr.merged, true);
  assert.equal(pr.head.sha, head);
  assert.equal(main.sha, pr.merge_commit_sha);
  assert.equal(main.commit.tree.sha, built.commit.tree.sha);
  stage = "verify production migration";
  assert.ok((await tracking()).includes(migration));
  stage = "compare live and candidate bindings";
  const prior = await active();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].percentage, 100);
  const versionFrom = (checks) => checks.check_runs.find((check) =>
    check.app.slug === "cloudflare-workers-and-pages" && check.name === "Workers Builds: tanstack-start-app" &&
    check.conclusion === "success")?.output?.summary?.match(/Version ID: ([a-f0-9-]{36})/)?.[1];
  const candidate = versionFrom(await get("/commits/" + head + "/check-runs"));
  assert.ok(candidate);
  const mainVersion = versionFrom(await get("/commits/" + main.sha + "/check-runs"));
  const alreadyActive = prior[0].version_id === candidate || prior[0].version_id === mainVersion;
  const nextId = alreadyActive ? prior[0].version_id : candidate;
  const existing = await cf(worker + "/versions/" + prior[0].version_id, workerToken);
  const next = await cf(worker + "/versions/" + nextId, workerToken);
  assert.deepEqual(bindings(existing), bindings(next));
  assert.deepEqual(existing.resources.script_runtime, next.resources.script_runtime);
  const names = new Map(bindings(next).map((b) => [b.name, b]));
  assert.equal(names.get("DONATIONS_DB")?.id, database);
  for (const secret of ["BREVO_API_KEY", "TURNSTILE_SECRET_KEY"]) assert.equal(names.get(secret)?.type, "secret_text");
  if (!alreadyActive) {
    stage = "promote verified merged Worker version";
    assert.deepEqual(await active(), prior);
    await cf(worker + "/deployments", workerToken, {
      strategy: "percentage", versions: [{version_id: nextId, percentage: 100}],
    });
    promoted = { prior, candidate: nextId };
    assert.deepEqual(await active(), [{version_id: nextId, percentage: 100}]);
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
  assert.equal(body.profiles.length, 18);
  assert.ok(body.profiles.every((profile) => profile.profileId !== "family"));
  stage = "anonymous admin route and CSRF checks";
  let anonymous;
  for (let i = 0; i < 5; i++) {
    const r = await call("/admin/sponsorships");
    anonymous = await r.text();
    if (r.status === 200 && anonymous.includes("Send sign-in code")) break;
    if (i < 4) await new Promise((resolve) => setTimeout(resolve, 2500));
    else assert.fail();
  }
  assert.ok(!anonymous.includes("Sponsorship registrations"));
  const denied = await call("/admin/sponsorships", {method:"POST", headers:{
    Origin: microsite, "Content-Type":"application/x-www-form-urlencoded",
  }, body: "action=logout"});
  assert.equal(denied.status, 403);
  const noMail = await call("/admin/sponsorships", {method:"POST", headers:{
    Origin: site, "Content-Type":"application/x-www-form-urlencoded",
  }, body: "action=request-code"});
  assert.equal(noMail.status, 200);
  assert.match(await noMail.text(), /If your address is eligible/);
  assert.match(noMail.headers.get("set-cookie") ?? "", /__Host-pondo-code=.*Secure; HttpOnly; SameSite=Strict/);
  console.log("::notice::Admin login available. Anonymous requests reveal no data, cross-origin writes are rejected, and an empty address receives the generic response without email.");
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
async function provisionAuthentication() {
  const key = "SPONSOR_AUTH_SECRET";
  const allowlist = "SPONSOR_ADMIN_EMAILS";
  const before = await active();
  const original = await cf(worker + "/versions/" + before[0].version_id, workerToken);
  const previousBindings = bindings(original);
  if (!previousBindings.some(({name}) => name === key)) {
    assert.deepEqual(await active(), before);
    await cf(worker + "/secrets", workerToken, {
      name: key, text: randomBytes(32).toString("hex"), type: "secret_text",
    }, "PUT");
  }
  await cf(worker + "/secrets", workerToken, {
    name: allowlist, text: "info@ithembakuluntu.org", type: "secret_text",
  }, "PUT");
  const current = await active();
  assert.equal(current.length, 1);
  assert.equal(current[0].percentage, 100);
  if (promoted) promoted.candidate = current[0].version_id;
  const version = await cf(worker + "/versions/" + current[0].version_id, workerToken);
  const available = bindings(version);
  const unrelated = ({name}) => name !== key && name !== allowlist;
  assert.deepEqual(available.filter(unrelated), previousBindings.filter(unrelated));
  assert.deepEqual(version.resources.script_runtime, original.resources.script_runtime);
  for (const name of [key, allowlist]) assert.ok(available.some((b) => b.name === name && b.type === "secret_text"));
  console.log(`::notice::Production Worker ${current[0].version_id} serves 100% of traffic with the dedicated auth secret and sole authorised staff address configured.`);
}

try {
  assert.equal(process.env.GITHUB_REPOSITORY, "Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect");
  assert.equal(process.env.GITHUB_REF, "refs/heads/codex/pondo-email-auth-release");
  assert.ok(accountId === account && apiToken?.length > 20 && workerToken?.length > 20);
  if (process.argv[2] === "migrate") {
    await migrate();

  } else if (process.argv[2] === "deploy") {
    await deploy();
    stage = "Worker authentication provisioning";
    await provisionAuthentication();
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
