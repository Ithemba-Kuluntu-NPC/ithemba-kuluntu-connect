import assert from "node:assert/strict";
const account = "794969a4f7a2e41ac24852f2c006a8ef";
const database = "67acffe7-2412-44ce-817d-1d7f316d9392";
const cfBase = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const worker = "/workers/scripts/tanstack-start-app";
const site = "https://ithembakuluntu.org";
const microsite = "https://mypondodog.ithembakuluntu.org";
const head = "b8a3ed994847c97c6412abc6cc5e83f5924df650";
const workerToken = process.env.WORKER_CONNECTION;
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
const bindings = (version) => [...version.resources.bindings].sort((a, b) => a.name.localeCompare(b.name));
async function active() {
  const result = await cf(worker + "/deployments", workerToken);
  return [...(result.deployments ?? result)].sort((a,b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0].versions;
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
  const pr = await get("/pulls/45");
  const main = await get("/commits/main");
  const built = await get("/commits/" + head);
  assert.equal(pr.merged, true);
  assert.equal(pr.head.sha, head);
  assert.equal(main.sha, pr.merge_commit_sha);
  assert.equal(main.commit.tree.sha, built.commit.tree.sha);
  stage = "compare live and candidate bindings";
  const prior = await active();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].percentage, 100);
  const versionFrom = (checks) => checks.check_runs.find((check) =>
    check.app.slug === "cloudflare-workers-and-pages" && check.name === "Workers Builds: tanstack-start-app" &&
    check.conclusion === "success")?.output?.summary?.match(/Version ID: ([a-f0-9-]{36})/)?.[1];
  const candidate = process.env.UPLOADED_VERSION || versionFrom(await get("/commits/" + head + "/check-runs"));
  assert.match(candidate ?? "", /^[a-f0-9-]{36}$/);
  const mainVersion = versionFrom(await get("/commits/" + main.sha + "/check-runs"));
  const alreadyActive = prior[0].version_id === candidate || prior[0].version_id === mainVersion;
  const nextId = alreadyActive ? prior[0].version_id : candidate;
  const existing = await cf(worker + "/versions/" + prior[0].version_id, workerToken);
  const next = await cf(worker + "/versions/" + nextId, workerToken);
  assert.deepEqual(bindings(existing), bindings(next));
  assert.deepEqual(existing.resources.script_runtime, next.resources.script_runtime);
  const names = new Map(bindings(next).map((b) => [b.name, b]));
  assert.equal(names.get("DONATIONS_DB")?.id, database);
  for (const secret of ["BREVO_API_KEY", "TURNSTILE_SECRET_KEY", "SPONSOR_AUTH_SECRET", "SPONSOR_ADMIN_EMAILS"]) assert.equal(names.get(secret)?.type, "secret_text");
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
  stage = "public funding and private administration routes";
  const admin = "/admin/sponsorships";
  const allowedKeys = ["anonymousSponsorCount", "available", "fundedCents", "fundingPercent",
    "profileId", "remainingCents", "sponsorCount", "sponsorNames", "targetCents"].sort();
  for (let attempt = 0; ; attempt++) {
    const status = await call("/api/sponsorship/status", {headers: {Origin: microsite}});
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("access-control-allow-origin"), microsite);
    const payload = await status.json();
    assert.deepEqual(Object.keys(payload).sort(), ["currency", "profiles"]);
    assert.equal(payload.currency, "EUR");
    assert.equal(payload.profiles.length, 18);
    assert.ok(payload.profiles.every((p) => p.profileId !== "family"));
    if (payload.profiles.every((p) => Number.isInteger(p.sponsorCount))) {
      for (const p of payload.profiles) {
        assert.deepEqual(Object.keys(p).sort(), allowedKeys);
        assert.ok(Number.isInteger(p.anonymousSponsorCount) && p.anonymousSponsorCount >= 0);
        assert.ok(p.sponsorCount >= 0);
        assert.equal(p.sponsorCount, p.sponsorNames.length + p.anonymousSponsorCount);
        assert.ok(p.sponsorNames.every((name) => typeof name === "string" && !name.includes("@")));
      }
      break;
    }
    assert.ok(attempt < 6);
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  for (const path of [admin, admin + "?export=csv", admin + "?delete=MPD-0000000000000000"]) {
    const response = await call(path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Send sign-in code/);
    assert.equal(response.headers.get("Content-Disposition"), null);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
  }
  const denied = await call(admin, {
    method: "POST", headers: { Origin: microsite, "Content-Type": "application/x-www-form-urlencoded" },
    body: "action=delete",
  });
  assert.equal(denied.status, 403);
  assert.equal((await call("/donate")).status, 200);
  console.log("::notice::All 18 live profiles satisfy the exact V8.4 fields and count invariant. Family is excluded, CORS is preserved, admin/export require sign-in, cross-origin deletion is rejected, and /donate responds.");

  try {
    const read = async (url) => {
      const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
      assert.equal(r.status, 200);
      return await r.text();
    };
    const html = await read(microsite);
    const compatible = (source) =>
      source.includes("anonymousSponsorCount") && source.includes("sponsorCount") &&
      source.includes("/api/sponsorship/status");
    let source = html;
    if (!compatible(source)) {
      const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)]
        .map((match) => new URL(match[1], microsite))
        .filter((url) => url.origin === microsite);
      const assets = await Promise.allSettled(scripts.slice(0, 8).map((url) => read(url)));
      source += assets.flatMap((item) => item.status === "fulfilled" ? [item.value] : []).join("\n");
    }
    assert.ok(compatible(source));
    console.log("::notice::Live microsite source references the status endpoint and both V8.4 count fields.");
  } catch {
    console.log("::notice::Live API contract passed; could not confirm V8.4 field references in the deployed microsite source.");
  }
}

try {
  assert.equal(process.env.GITHUB_REPOSITORY, "Ithemba-Kuluntu-NPC/ithemba-kuluntu-connect");
  assert.equal(process.env.GITHUB_REF, "refs/heads/codex/pondo-v84-counts-release");
  assert.ok(workerToken?.length > 20);
  await deploy();
  await smoke();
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
