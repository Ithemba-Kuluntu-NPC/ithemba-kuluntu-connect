import assert from "node:assert/strict";
const account = "794969a4f7a2e41ac24852f2c006a8ef";
const database = "67acffe7-2412-44ce-817d-1d7f316d9392";
const candidate = "2413d08e-f9f2-43d4-a5f5-f5d230f82e16";
const origin = "https://ithembakuluntu.org";
const microsite = "https://mypondodog.ithembakuluntu.org";
const script = "/workers/scripts/tanstack-start-app";
const api = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const token = process.env.WORKER_CONNECTION;
const d1 = JSON.parse(process.env.D1_CONNECTION ?? "{}");
let stage = "authorization";
async function cf(path, credential, body) {
  const response = await fetch(api + path, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  if (!json.success) throw new Error("request rejected");
  return json.result;
}
async function active() {
  const result = await cf(script + "/deployments", token);
  const entries = result.deployments ?? result;
  return [...entries].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0].versions;
}
async function endpoint() {
  return fetch(origin + "/api/sponsorship", {
    method: "OPTIONS", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { Origin: microsite, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
  });
}
const hasSponsorship = (response) =>
  response.status === 204 && response.headers.get("access-control-allow-origin") === microsite;
const bindings = (version) => [...version.resources.bindings].sort((a, b) => a.name.localeCompare(b.name));
try {
  assert.equal(process.env.GITHUB_REPOSITORY, "Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect");
  assert.equal(process.env.GITHUB_REF, "refs/heads/codex/sponsorship-release-operations");
  assert.ok(token?.length > 20 && d1.accountId === account && d1.apiToken?.length > 20);
  if (process.argv.includes("--audit")) {
    stage = "production version audit";
    const versions = await active();
    assert.equal(versions.length, 1);
    assert.equal(versions[0].percentage, 100);
    assert.match(versions[0].version_id, /^[a-f0-9-]{36}$/);
    assert.ok(hasSponsorship(await endpoint()));
    console.log(`::notice::Production Worker version ${versions[0].version_id} serves 100% of traffic and responds to sponsorship preflight.`);
    process.exit(0);
  }
  stage = "automatic deployment probe";
  if (hasSponsorship(await endpoint())) {
    console.log("Production already serves sponsorship. No deployment needed.");
  } else {
    stage = "merged tree verification";
    const sha = "4064619a4df5ab1b5c3ba82765caf94419b79652";
    const response = await fetch(`https://api.github.com/repos/Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect/commits/main`, {
      headers: { Authorization: `Bearer ${process.env.REPO_TOKEN}` }, signal: AbortSignal.timeout(15_000),
    });
    assert.ok(response.ok);
    const main = await response.json();
    assert.equal(main.sha, sha);
    assert.equal(main.commit.tree.sha, "bb0bf81d61fa3e4ae631ec256f0ffda9e2c04dbf");
    stage = "migration verification";
    const recorded = await cf(`/d1/database/${database}/query`, d1.apiToken, {
      sql: "SELECT name FROM d1_migrations WHERE name = '0003_sponsorship_submissions.sql'",
    });
    assert.equal(recorded[0].results[0].name, "0003_sponsorship_submissions.sql");
    stage = "active version and candidate comparison";
    const before = await active();
    assert.equal(before.length, 1);
    assert.equal(before[0].percentage, 100);
    assert.notEqual(before[0].version_id, candidate);
    const current = await cf(script + "/versions/" + before[0].version_id, token);
    const next = await cf(script + "/versions/" + candidate, token);
    assert.equal(next.id, candidate);
    const existing = bindings(current);
    const incoming = bindings(next);
    assert.deepEqual(incoming, existing);
    assert.equal(incoming.find(({ name }) => name === "DONATIONS_DB")?.id, database);
    for (const name of ["BREVO_API_KEY", "TURNSTILE_SECRET_KEY"]) {
      assert.equal(incoming.find((binding) => binding.name === name)?.type, "secret_text");
    }
    assert.deepEqual(next.resources.script_runtime, current.resources.script_runtime);
    stage = "deployment";
    assert.deepEqual(await active(), before);
    const preflight = await endpoint();
    if (hasSponsorship(preflight)) {
      console.log("Production started serving sponsorship during verification.");
    } else {
      assert.ok([200, 404, 405].includes(preflight.status));
      await cf(script + "/deployments", token, {
        strategy: "percentage", versions: [{ version_id: candidate, percentage: 100 }],
      });
      stage = "deployment verification";
      assert.deepEqual(await active(), [{ version_id: candidate, percentage: 100 }]);
      console.log(`Activated verified Worker version ${candidate}. Previous version ${before[0].version_id}.`);
    }
  }
} catch (error) {
  const status = /^HTTP \d+$/.test(error.message) ? ` (${error.message})` : "";
  console.error(`::error::Release operation could not be confirmed at stage: ${stage}${status}`);
  process.exitCode = 1;
}
