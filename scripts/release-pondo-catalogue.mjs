import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const account = "794969a4f7a2e41ac24852f2c006a8ef";
const database = "67acffe7-2412-44ce-817d-1d7f316d9392";
const head = "b45e8699641cb7316d09f1a24f39e8c6625ed4c1";
const repo = "Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect";
const worker = "/workers/scripts/tanstack-start-app";
const d1 = "/d1/database/" + database;
const { accountId, apiToken } = JSON.parse(process.env.D1_CONNECTION ?? "{}");
const workerToken = process.env.WORKER_CONNECTION;
let stage = "authorization";

async function api(url, token, payload) {
  const response = await fetch(url, {
    method: payload ? "POST" : "GET",
    redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(payload && { body: JSON.stringify(payload) }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
const gh = (path) => api(`https://api.github.com/repos/${repo}` + path, process.env.REPO_TOKEN);
async function cf(path, token = workerToken, payload) {
  const data = await api(`https://api.cloudflare.com/client/v4/accounts/${account}` + path, token, payload);
  assert.equal(data.success, true);
  return data.result;
}
async function sql(query) {
  const result = await cf(d1 + "/query", apiToken, { sql: query });
  assert.ok(result.every((statement) => statement.success));
  return result[0].results;
}
async function active() {
  const result = await cf(worker + "/deployments");
  return [...(result.deployments ?? result)].sort((a,b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0].versions;
}
const bindings = (version) => [...version.resources.bindings].sort((a,b) => a.name.localeCompare(b.name));
const publicStatus = () => fetch("https://ithembakuluntu.org/api/sponsorship/status", {
  redirect: "error", signal: AbortSignal.timeout(20_000),
});
function builtVersion(checks) {
  const status = checks.check_runs.find((check) => check.app.slug === "cloudflare-workers-and-pages" &&
    check.name === "Workers Builds: tanstack-start-app" && check.conclusion === "success");
  return status?.output?.summary?.match(/Version ID: ([a-f0-9-]{36})/)?.[1];
}

try {
  assert.equal(process.env.GITHUB_REPOSITORY, repo);
  assert.equal(process.env.GITHUB_REF, "refs/heads/codex/pondo-catalogue-release");
  assert.ok(accountId === account && apiToken?.length > 20 && workerToken?.length > 20);
  stage = "verify immutable seed and production D1";
  const seed = await readFile(new URL("../config/My-Pondo-Dog-profile-seed.sql", import.meta.url), "utf8");
  assert.equal(createHash("sha256").update(seed).digest("hex"), "0ba8bee9cc6c2cc10016008945f2f271a25287b4dd3cdfb234bb723209549582");
  const target = await cf(d1, apiToken);
  assert.equal(target.uuid, database);
  assert.equal(target.name, "ithemba-donations-live");
  assert.equal((await sql("SELECT name FROM d1_migrations WHERE name IN ('0003_sponsorship_submissions.sql','0004_sponsorship_administration.sql')")).length, 2);

  const columns = "id,label,kind,target_cents,accepts_sponsors,availability";
  const local = new DatabaseSync(":memory:");
  local.exec(`CREATE TABLE sponsorship_profiles (id TEXT PRIMARY KEY,label TEXT,kind TEXT,target_cents INTEGER,accepts_sponsors INTEGER,availability TEXT);`);
  local.exec(seed);
  const expected = new Map(local.prepare(`SELECT ${columns} FROM sponsorship_profiles ORDER BY id`).all().map((row) => [row.id, { ...row }]));
  assert.equal(expected.size, 19);
  assert.equal(expected.get("family").kind, "family");
  local.close();

  stage = "confirm seed preserves existing profiles";
  const original = await sql(`SELECT ${columns} FROM sponsorship_profiles ORDER BY id`);
  for (const row of original) {
    if (expected.has(row.id)) assert.deepEqual(row, expected.get(row.id), `Existing profile differs: ${row.id}`);
  }

  stage = "verify Cloudflare build source";
  const [main, reviewed, pr, checks] = await Promise.all([gh("/commits/main"), gh("/commits/" + head), gh("/pulls/39"), gh("/commits/" + head + "/check-runs")]);
  assert.equal(pr.merged, true);
  assert.equal(pr.head.sha, head);
  assert.equal(pr.merge_commit_sha, main.sha);
  assert.equal(reviewed.commit.tree.sha, main.commit.tree.sha);
  const candidate = process.env.UPLOADED_VERSION || builtVersion(checks);
  assert.match(candidate ?? "", /^[a-f0-9-]{36}$/);
  stage = "preserve existing Worker bindings and deploy exclusion";
  const prior = await active();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].percentage, 100);
  const mainBuild = prior[0].version_id === candidate ? candidate :
    builtVersion(await gh("/commits/" + main.sha + "/check-runs"));
  const alreadyReleased = prior[0].version_id === candidate || prior[0].version_id === mainBuild;
  const liveVersion = alreadyReleased ? prior[0].version_id : candidate;
  const [existing,next] = await Promise.all([
    cf(worker + "/versions/" + prior[0].version_id),
    cf(worker + "/versions/" + liveVersion),
  ]);
  assert.deepEqual(bindings(next), bindings(existing));
  assert.deepEqual(next.resources.script_runtime, existing.resources.script_runtime);
  const names = new Map(bindings(next).map((binding) => [binding.name, binding]));
  assert.equal(names.get("DONATIONS_DB")?.id, database);
  for (const name of ["BREVO_API_KEY", "TURNSTILE_SECRET_KEY"]) assert.equal(names.get(name)?.type, "secret_text");
  if (!alreadyReleased) {
    assert.deepEqual(await active(), prior);
    await cf(worker + "/deployments", workerToken, {
      strategy: "percentage", versions: [{version_id: liveVersion, percentage: 100}],
    });
  }
  assert.deepEqual(await active(), [{version_id: liveVersion, percentage: 100}]);
  console.log(`::notice::Family funding exclusion Worker ${liveVersion} serves 100% of production traffic.`);

  stage = "confirm released endpoint before seeding";
  const before = await publicStatus();
  assert.equal(before.status, 200);
  assert.ok((await before.json()).profiles.every(({profileId}) => profileId !== "family"));
  stage = "apply attached profile seed";
  await sql(seed);
  const actual = await sql(`SELECT ${columns} FROM sponsorship_profiles ORDER BY id`);
  const byId = new Map(actual.map((row) => [row.id, row]));
  for (const row of original) assert.deepEqual(byId.get(row.id), row);
  for (const [id, row] of expected) assert.deepEqual(byId.get(id), row);
  console.log("::notice::Attached V8.1 seed applied: all 19 exact profiles verified in D1, including Family; existing profile records preserved.");

  stage = "verify published targets, availability and Family exclusion";
  const funding = await sql(`SELECT profile_id, SUM(monthly_cents) AS funded FROM sponsorship_records
    WHERE cancelled_on IS NULL AND starts_on <= date('now') AND (ends_on IS NULL OR ends_on > date('now')) GROUP BY profile_id`);
  const totals = new Map(funding.map(({profile_id, funded}) => [profile_id, funded]));
  let publicRows;
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await publicStatus();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.currency, "EUR");
    publicRows = new Map(body.profiles.map((row) => [row.profileId, row]));
    if (!publicRows.has("family") && [...expected.keys()].every((id) => id === "family" || publicRows.has(id))) break;
    await delay(2_000);
  }
  for (const row of actual) {
    const publicRow = publicRows.get(row.id);
    if (row.kind === "family") {
      assert.equal(publicRow, undefined);
      continue;
    }
    const funded = totals.get(row.id) ?? 0;
    assert.equal(publicRow.targetCents, row.target_cents);
    assert.equal(publicRow.fundedCents, funded);
    assert.equal(publicRow.remainingCents, Math.max(0, row.target_cents - funded));
    assert.equal(publicRow.available, Boolean(row.accepts_sponsors && (row.availability === "open" || funded < row.target_cents)));
  }
  console.log(`::notice::Public API verified all 18 catalogue dog and pack profiles with exact targets and computed availability (${publicRows.size} total public profiles). Family is excluded.`);
} catch (error) {
  const status = /^HTTP \d+$/.test(error.message) ? ` (${error.message})` : "";
  console.error(`::error::Release could not be confirmed at ${stage}${status}.`);
  process.exitCode = 1;
}
