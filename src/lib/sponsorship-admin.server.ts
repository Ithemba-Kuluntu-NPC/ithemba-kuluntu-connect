import { escapeHtml, validEmail } from "./forms.server.ts";
import {
  clearSponsorshipChallenge,
  clearSponsorshipSession,
  configureSponsorshipAuth,
  requestSponsorshipCode,
  revokeSponsorshipSession,
  sponsorshipAdministrator,
  verifySponsorshipCode,
  type EmailAuthConfig,
  type WaitUntil,
} from "./sponsorship-email-auth.server.ts";
import { readBoundedBody } from "./sponsorship.server.ts";

const SITE = "https://ithembakuluntu.org";
const MICROSITE = "https://mypondodog.ithembakuluntu.org";
const ADMIN = "/admin/sponsorships";
const ID = /^[a-z0-9][a-z0-9_-]{0,79}$/i;
const REFERENCE = /^MPD-[A-F0-9]{16}$/;
const PAGE_SIZE = 40;

type Statement = {
  bind(...parameters: (string | number | null)[]): Statement;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
};
type Database = {
  prepare(sql: string): Statement;
  batch<T>(statements: Statement[]): Promise<{ results: T[] }[]>;
};
type Env = EmailAuthConfig & { DONATIONS_DB?: Database };
type Profile = {
  id: string;
  label: string;
  kind: string;
  target_cents: number;
  accepts_sponsors: number;
  availability: "open" | "target";
};
type Registration = {
  reference: string;
  state: string;
  created_at: number;
  registration_json: string | null;
  profile_id: string | null;
  profile_label: string | null;
  monthly_cents: number | null;
  kind: string | null;
  starts_on: string | null;
  ends_on: string | null;
  gift_months: number | null;
  confirmed_on: string | null;
  cancelled_on: string | null;
  certificate_issued_on: string | null;
  publish_name: number | null;
  updated_by: string | null;
  revision: number | null;
};

const date = () => new Date().toISOString().slice(0, 10);
const control = /[\p{Cc}\p{Cf}]/u;
const text = (value: string, limit: number) =>
  Boolean(value.trim()) && value.length <= limit && !control.test(value);
const fields = (form: URLSearchParams, key: string) => form.get(key)?.trim() ?? "";
const checked = (form: URLSearchParams, key: string) => form.get(key) === "yes";
const h = (value: unknown) => escapeHtml(String(value ?? ""));
const euro = (cents: number) => `€${(cents / 100).toFixed(2)}`;
const integer = (value: string, min: number, max: number) =>
  /^\d{1,9}$/.test(value) && Number(value) >= min && Number(value) <= max;
function validDate(value: string) {
  if (!/^20\d\d-\d\d-\d\d$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}
function giftEnd(start: string, months: number) {
  const [year, month, day] = start.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, lastDay)))
    .toISOString()
    .slice(0, 10);
}
function state(row: Registration, today: string) {
  if (!row.confirmed_on) return "Awaiting payment";
  if (row.cancelled_on) return "Cancelled";
  if (row.starts_on && row.starts_on > today) return "Scheduled";
  if (row.ends_on && row.ends_on <= today) return "Expired";
  return "Active";
}
async function all<T>(db: Database, sql: string, ...params: (string | number)[]) {
  const stmt = db.prepare(sql);
  return (await (params.length ? stmt.bind(...params) : stmt).all<T>()).results;
}
const registrations = `SELECT s.reference, s.state, s.created_at, s.registration_json,
  r.profile_id, p.label AS profile_label, r.monthly_cents, r.kind, r.starts_on, r.ends_on, r.gift_months, r.confirmed_on,
  r.cancelled_on, r.certificate_issued_on, r.publish_name, r.updated_by, r.revision
  FROM sponsorship_submissions s LEFT JOIN sponsorship_records r ON r.reference = s.reference
  LEFT JOIN sponsorship_profiles p ON p.id = COALESCE(r.profile_id, json_extract(s.registration_json, '$.profileId'))`;
const activeFunding =
  "r.confirmed_on IS NOT NULL AND r.cancelled_on IS NULL AND r.starts_on <= ?1 AND (r.ends_on IS NULL OR r.ends_on > ?1)";
const profiles = (db: Database) =>
  all<Profile>(db, "SELECT * FROM sponsorship_profiles ORDER BY id");
const privateDetails = (row: Registration) =>
  row.registration_json ? (JSON.parse(row.registration_json) as Record<string, unknown>) : {};
const validDisplayName = (name: string) =>
  text(name, 120) && /^(?=.*\p{L})[\p{L}\p{M} .’'&-]+$/u.test(name);
const displayName = (details: Record<string, unknown>) => {
  const name = details.publicDisplayName;
  return details.publicNameConsent === true && typeof name === "string" && validDisplayName(name)
    ? name
    : "";
};

export async function handleSponsorshipStatus(request: Request, env: Env | undefined) {
  const headers = {
    "Access-Control-Allow-Origin": MICROSITE,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (request.method !== "GET")
    return Response.json(
      { error: "method" },
      { status: 405, headers: { ...headers, Allow: "GET" } },
    );
  try {
    const db = env?.DONATIONS_DB;
    if (!db) throw new Error();
    // One database snapshot for both profile configuration and active sponsorships.
    const rows = await all<
      Profile & { monthly_cents: number | null; sponsor_email: unknown; public_name: unknown }
    >(
      db,
      `
      SELECT p.*, r.monthly_cents,
        json_extract(s.registration_json, '$.email') AS sponsor_email,
        CASE WHEN r.publish_name = 1 AND json_type(s.registration_json, '$.publicNameConsent') = 'true'
        THEN json_extract(s.registration_json, '$.publicDisplayName') END AS public_name
      FROM sponsorship_profiles p
      LEFT JOIN sponsorship_records r ON r.profile_id = p.id AND ${activeFunding}
      LEFT JOIN sponsorship_submissions s ON s.reference = r.reference
      WHERE p.kind <> 'family'
      ORDER BY p.id, r.reference`,
      date(),
    );
    const result = new Map<
      string,
      {
        profileId: string;
        targetCents: number;
        fundedCents: number;
        remainingCents: number;
        fundingPercent: number;
        available: boolean;
        sponsors: Map<string, string | null>;
      }
    >();
    for (const row of rows) {
      const previous = result.get(row.id);
      const fundedCents = (previous?.fundedCents ?? 0) + (row.monthly_cents ?? 0);
      const remainingCents = Math.max(0, row.target_cents - fundedCents);
      const sponsors = previous?.sponsors ?? new Map<string, string | null>();
      const email =
        typeof row.sponsor_email === "string" ? row.sponsor_email.trim().toLowerCase() : "";
      // A registration without a reliable identity contributes funding but cannot establish a distinct person.
      if (validEmail(email)) {
        const name =
          typeof row.public_name === "string" && validDisplayName(row.public_name)
            ? row.public_name
            : null;
        const previousName = sponsors.get(email);
        // A name is public only when all active records for this sponsor agree and allow publication.
        sponsors.set(email, previousName === undefined || previousName === name ? name : null);
      }
      result.set(row.id, {
        profileId: row.id,
        targetCents: row.target_cents,
        fundedCents,
        remainingCents,
        fundingPercent: Math.min(100, Math.floor((fundedCents * 100) / row.target_cents)),
        available: Boolean(
          row.accepts_sponsors && (row.availability === "open" || remainingCents > 0),
        ),
        sponsors,
      });
    }
    const publicProfiles = [...result.values()].map(({ sponsors, ...profile }) => {
      const sponsorNames = [...sponsors.values()].filter((name): name is string => name !== null);
      return {
        ...profile,
        sponsorNames,
        sponsorCount: sponsors.size,
        anonymousSponsorCount: sponsors.size - sponsorNames.length,
      };
    });
    return Response.json({ currency: "EUR", profiles: publicProfiles }, { headers });
  } catch {
    return Response.json({ error: "service" }, { status: 503, headers });
  }
}

const privateHeaders = {
  "Cache-Control": "no-store, private",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  // Native form POSTs need a same-origin Origin header for the CSRF check.
  "Referrer-Policy": "same-origin",
};
function page(title: string, body: string, status = 200, signedIn = true) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${h(title)} | My Pondo Dog</title><style>
    body{max-width:72rem;margin:2rem auto;padding:0 1rem;background:#f7f6ef;color:#252820;font:1rem/1.5 system-ui}
    a{color:#25543a} section,form{padding:1rem;margin:1rem 0;background:#fff;border:1px solid #d8dbd3;border-radius:.55rem}
    form{display:grid;gap:.8rem;max-width:44rem} label{display:grid;gap:.2rem} label.check{display:flex;align-items:center;gap:.5rem}
    input,select,button{font:inherit;padding:.35rem} button{width:fit-content;background:#25543a;color:white;border:0;border-radius:.3rem;padding:.45rem .75rem}
    table{border-collapse:collapse;width:100%} th,td{text-align:left;padding:.5rem;border-bottom:1px solid #d8dbd3}
    .scroll{overflow:auto}.scroll table{min-width:48rem}.button{display:inline-block;background:#25543a;color:#fff;border-radius:.3rem;padding:.45rem .75rem;text-decoration:none}
    .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr));gap:.6rem}
    .stat{background:#f7f6ef;border:1px solid #d8dbd3;border-radius:.55rem;padding:.65rem}
    .stat strong{display:block;font-size:1.2rem;color:#25543a}.stat span,.funding-details{font-size:.9rem}
    progress{width:100%;accent-color:#25543a}.funding-details{margin-bottom:0;padding-left:1.2rem}
    .actions{display:flex;flex-wrap:wrap;align-items:center;gap:1rem}.danger{background:#a12626;color:#fff}
    .delete-dialog{position:static;width:auto;max-width:42rem;margin:1rem 0;padding:1rem;background:#fff;color:inherit;border:1px solid #d8dbd3;border-radius:.55rem}
    .scroll{overflow:auto} dt{font-weight:bold} dd{margin:0 0 .45rem;overflow-wrap:anywhere}
    </style>${
      signedIn
        ? `<nav><a href="${ADMIN}">Sponsorships</a> · <a href="${ADMIN}?profiles=1">Funding profiles</a>
      <form action="${ADMIN}" method="post" style="display:inline;padding:0;margin:0 0 0 1rem;border:0;background:none">
      <button name="action" value="logout">Sign out</button></form></nav>`
        : ""
    }
    <main><h1>${h(title)}</h1>${body}</main></html>`,
    {
      status,
      headers: { ...privateHeaders, "Content-Type": "text/html; charset=utf-8" },
    },
  );
}
function input(label: string, name: string, value: unknown, type = "text", options = "") {
  return `<label>${h(label)}<input type="${type}" name="${name}" value="${h(value)}" ${options}></label>`;
}
function checkbox(label: string, name: string, value: unknown) {
  return `<label class="check"><input type="checkbox" name="${name}" value="yes" ${value ? "checked" : ""}> ${h(label)}</label>`;
}
function select(label: string, name: string, options: [string, string][], value: unknown) {
  return `<label>${h(label)}<select name="${name}" required>${options
    .map(
      ([id, label]) =>
        `<option value="${h(id)}"${id === value ? " selected" : ""}>${h(label)}</option>`,
    )
    .join("")}</select></label>`;
}
function form(scope: string, body: string, button: string) {
  return `<form method="post" action="${ADMIN}"><input type="hidden" name="action" value="${scope}">${body}<button>${h(button)}</button></form>`;
}
function redirect(query = "") {
  return new Response(null, {
    status: 303,
    headers: { ...privateHeaders, Location: ADMIN + query },
  });
}
const kinds: [string, string][] = [
  ["dog", "Individual dog"],
  ["pack", "Pack"],
  ["family", "Pondo Dogs Family"],
];
const availability: [string, string][] = [
  ["target", "Until target is reached"],
  ["open", "Stay open after target"],
];
function showProfiles(catalog: Profile[], id: string | null) {
  const selected = catalog.find((profile) => profile.id === id);
  return page(
    "Funding profiles",
    `<section><p>Copy the exact profile IDs and monthly targets from V8.1.</p><ul>${catalog
      .map(
        (p) =>
          `<li><a href="${ADMIN}?profiles=1&amp;profile=${h(p.id)}">${h(p.label)}</a> · ${h(p.id)} · ${euro(p.target_cents)}</li>`,
      )
      .join("")}</ul><a href="${ADMIN}?profiles=1">Add profile</a></section>` +
      form(
        "profile",
        input(
          "Profile ID",
          "id",
          selected?.id,
          "text",
          selected ? "readonly required" : "required maxlength=80",
        ) +
          input("Profile label", "label", selected?.label, "text", "required maxlength=120") +
          select("Category", "kind", kinds, selected?.kind) +
          input(
            "Monthly target (EUR cents)",
            "target",
            selected?.target_cents,
            "number",
            "required min=1 max=100000000",
          ) +
          select("Availability rule", "availability", availability, selected?.availability) +
          checkbox(
            "Accept sponsorships for this profile",
            "open",
            selected?.accepts_sponsors ?? true,
          ),
        "Save profile",
      ),
  );
}
function showRegistration(row: Registration, catalog: Profile[]) {
  const details = privateDetails(row);
  const proposed = String(details.profileId ?? "");
  const name = displayName(details);
  const certificate = row.certificate_issued_on
    ? `Issued ${row.certificate_issued_on}`
    : row.confirmed_on
      ? "Outstanding"
      : "Awaiting payment";
  return page(
    row.reference,
    `<p>${h(state(row, date()))} · Certificate: ${h(certificate)} · ${details.source === "staff" ? "Staff-entered details" : "Email delivery: " + h(row.state)}</p>
    <section><h2>Registration</h2>${
      row.registration_json
        ? `<dl>${Object.entries(details)
            .map(
              ([key, value]) =>
                `<dt>${h(({ firstName: "First name", lastName: "Last name", email: "Email", selectionType: "Selection category", selectionName: "Selection name", profileId: "Profile ID", monthlyContributionCents: "Monthly contribution (EUR cents)", sponsorshipType: "Sponsorship type", giftRecipientName: "Gift recipient", giftDurationMonths: "Gift duration (months)", totalPaymentCents: "Gift total (EUR cents)", publicNameConsent: "Consent to public display", publicDisplayName: "Preferred public display name", privacyAcknowledged: "Privacy acknowledged", language: "Language" } as Record<string, string>)[key] ?? key)}</dt><dd>${h(value)}</dd>`,
            )
            .join("")}</dl>`
        : "<p>This older registration has a reference only. Find the original details in the Brevo email.</p>"
    }
    ${row.updated_by ? `<p>Last updated by ${h(row.updated_by)}.</p>` : ""}</section>` +
      (!catalog.length
        ? `<p><a href="${ADMIN}?profiles=1">Add a funding profile</a> before confirming payment.</p>`
        : form(
            "record",
            `<input type="hidden" name="reference" value="${h(row.reference)}"><input type="hidden" name="revision" value="${row.revision ?? 0}">` +
              select(
                "Funding profile",
                "profile",
                [
                  ["", "Choose a profile"],
                  ...catalog.map((p): [string, string] => [p.id, p.label + " (" + p.id + ")"]),
                ],
                row.profile_id ?? proposed,
              ) +
              select(
                "Sponsorship type",
                "kind",
                [
                  ["ongoing", "Ongoing"],
                  ["gift", "Fixed-duration gift"],
                ],
                row.kind ?? details.sponsorshipType,
              ) +
              input(
                "Monthly amount (EUR cents)",
                "monthly",
                row.monthly_cents ?? details.monthlyContributionCents,
                "number",
                "required min=1000 max=100000000",
              ) +
              input("Start date (UTC)", "start", row.starts_on ?? date(), "date", "required") +
              input(
                "Gift duration in months (gifts only)",
                "months",
                row.gift_months ?? details.giftDurationMonths,
                "number",
                "min=1 max=120",
              ) +
              input(
                "Expiry date (optional, ongoing only, exclusive)",
                "end",
                row.kind === "ongoing" ? row.ends_on : "",
                "date",
              ) +
              (!row.confirmed_on
                ? checkbox("I have verified the payment was received", "confirm", false)
                : row.cancelled_on
                  ? "<p>Cancellation is recorded.</p>"
                  : checkbox("Cancel sponsorship permanently", "cancel", false)) +
              checkbox("Certificate issued", "certificate", row.certificate_issued_on) +
              (name
                ? checkbox("Publish consented display name: " + name, "publish", row.publish_name)
                : ""),
            row.confirmed_on ? "Save sponsorship" : "Confirm payment and save",
          )) +
      `<p><a class="button danger" href="${ADMIN}?delete=${h(row.reference)}">Delete registration</a></p>`,
  );
}

type FundingSummary = {
  target: number;
  confirmed: number;
  remaining: number;
  active: number;
  family: number;
  fundedProfiles: number;
  totalProfiles: number;
  awaiting: number;
  certificates: number;
};

async function fundingSummary(db: Database, today: string) {
  return db
    .prepare(
      `
    WITH funding AS (
      SELECT p.kind, p.target_cents, COALESCE(SUM(r.monthly_cents), 0) AS funded,
        COUNT(r.reference) AS active,
        COUNT(r.reference) FILTER (WHERE r.certificate_issued_on IS NULL) AS certificates
      FROM sponsorship_profiles p
      LEFT JOIN sponsorship_records r ON r.profile_id = p.id AND ${activeFunding}
      GROUP BY p.id
    )
    SELECT COALESCE(SUM(target_cents) FILTER (WHERE kind <> 'family'), 0) AS target,
      COALESCE(SUM(funded) FILTER (WHERE kind <> 'family'), 0) AS confirmed,
      COALESCE(SUM(MAX(0, target_cents - funded)) FILTER (WHERE kind <> 'family'), 0) AS remaining,
      COALESCE(SUM(active), 0) AS active,
      COALESCE(SUM(funded) FILTER (WHERE kind = 'family'), 0) AS family,
      COUNT(*) FILTER (WHERE kind <> 'family' AND funded >= target_cents) AS fundedProfiles,
      COUNT(*) FILTER (WHERE kind <> 'family') AS totalProfiles,
      (SELECT COUNT(*) FROM sponsorship_submissions s WHERE NOT EXISTS
        (SELECT 1 FROM sponsorship_records r WHERE r.reference = s.reference)) AS awaiting,
      COALESCE(SUM(certificates), 0) AS certificates
    FROM funding
  `,
    )
    .bind(today)
    .first<FundingSummary>();
}

function showFunding(summary: FundingSummary) {
  const covered = summary.target - summary.remaining;
  const percent = summary.target ? Math.floor((10000 * covered) / summary.target) / 100 : 0;
  const cards = [
    ["Total monthly funding target", euro(summary.target)],
    ["Confirmed monthly funding", euro(summary.confirmed)],
    ["Remaining monthly funding required", euro(summary.remaining)],
    ["Active sponsorships", summary.active],
  ];
  return `<section aria-labelledby="funding-heading"><h2 id="funding-heading">Funding overview</h2>
    <div class="stats">${cards.map(([label, value]) => `<div class="stat"><strong>${h(value)}</strong><span>${h(label)}</span></div>`).join("")}</div>
    <p><label for="funding-progress">Overall funding progress · ${percent}%</label>
    <progress id="funding-progress" max="100" value="${percent}">${percent}%</progress></p>
    <ul class="funding-details">
      <li><strong>${summary.fundedProfiles} of ${summary.totalProfiles}</strong> dog and pack profiles fully funded</li>
      <li><strong>${summary.awaiting}</strong> registrations awaiting payment</li>
      <li><strong>${summary.certificates}</strong> active sponsorships with outstanding certificates</li>
      <li><strong>${euro(summary.family)}</strong> Family unrestricted monthly support</li>
    </ul></section>`;
}

function sponsorName(details: Record<string, unknown>) {
  return [details.firstName, details.lastName]
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ");
}

function profileName(row: Registration, details: Record<string, unknown>) {
  return row.profile_label ?? details.selectionName ?? row.profile_id ?? details.profileId;
}

function monthlyContribution(row: Registration, details: Record<string, unknown>) {
  const value = row.monthly_cents ?? details.monthlyContributionCents;
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function certificateStatus(row: Registration) {
  return row.certificate_issued_on ? "Issued" : row.confirmed_on ? "Outstanding" : "";
}

function csvCell(value: unknown) {
  let text = String(value ?? "");
  // Protect against spreadsheet formulas, including directives after whitespace or controls.
  if (/^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

async function exportRegistrations(db: Database, today: string) {
  const rows = await all<Registration>(
    db,
    registrations + " ORDER BY s.created_at DESC, s.reference DESC",
  );
  const headers = [
    "Registration reference",
    "Registration date (UTC)",
    "First name",
    "Last name",
    "Email address",
    "Dog, pack or Pondo Dogs Family",
    "Profile ID",
    "Sponsorship type",
    "Monthly contribution (EUR)",
    "Gift recipient",
    "Gift duration (months)",
    "Total gift contribution (EUR)",
    "Payment confirmation status",
    "Sponsorship status",
    "Start date",
    "Expiry date",
    "Certificate issuance status",
    "Certificate issuance date",
    "Public name consent",
    "Public display name",
    "Preferred language",
  ];
  const csv = [headers.map(csvCell).join(",")];
  const amount = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));
  for (const row of rows) {
    const details = privateDetails(row);
    const monthly = monthlyContribution(row, details);
    const kind = row.kind ?? details.sponsorshipType;
    const months = row.gift_months ?? details.giftDurationMonths;
    const gift = kind === "gift";
    const total =
      gift && monthly !== null && typeof months === "number"
        ? monthly * months
        : gift && typeof details.totalPaymentCents === "number"
          ? details.totalPaymentCents
          : null;
    csv.push(
      [
        row.reference,
        new Date(row.created_at).toISOString(),
        details.firstName,
        details.lastName,
        details.email,
        profileName(row, details),
        row.profile_id ?? details.profileId,
        kind,
        amount(monthly),
        gift ? details.giftRecipientName : "",
        gift ? months : "",
        amount(total),
        row.confirmed_on ? "Confirmed" : "Unconfirmed",
        state(row, today),
        row.starts_on,
        row.ends_on,
        certificateStatus(row),
        row.certificate_issued_on,
        typeof details.publicNameConsent === "boolean"
          ? details.publicNameConsent
            ? "Yes"
            : "No"
          : "",
        details.publicDisplayName,
        details.language,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return new Response("\uFEFF" + csv.join("\r\n") + "\r\n", {
    headers: {
      ...privateHeaders,
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="pondo-dogs-sponsorships-${today}.csv"`,
    },
  });
}

function confirmDeletion(row: Registration) {
  const details = privateDetails(row);
  return page(
    "Delete registration",
    `<dialog open aria-labelledby="delete-heading" class="delete-dialog">
    <h2 id="delete-heading">Permanently delete ${h(row.reference)}?</h2>
    <dl><dt>Sponsor</dt><dd>${h(sponsorName(details) || "—")}</dd>
    <dt>Profile</dt><dd>${h(profileName(row, details) ?? "—")}</dd></dl>
    <p>This permanently deletes the registration, associated sponsorship and certificate record.</p>
    ${state(row, date()) === "Active" ? "<p>This removes its contribution from the funding statistics and public funding progress, and removes any published sponsor name.</p>" : ""}
    <p>Manage any external recurring payment or refund separately with the payment provider.</p>
    <form method="post" action="${ADMIN}">
      <input type="hidden" name="action" value="delete">
      <input type="hidden" name="reference" value="${h(row.reference)}">
      <input type="hidden" name="revision" value="${row.revision ?? 0}">
      <label class="check"><input type="checkbox" name="confirmed" value="yes" required> I understand that deletion is permanent</label>
      <button class="danger">Permanently delete registration</button>
      <a href="${ADMIN}?reference=${h(row.reference)}">Keep registration</a>
    </form></dialog>`,
  );
}

async function deleteRegistration(db: Database, values: URLSearchParams) {
  const reference = fields(values, "reference");
  const revision = fields(values, "revision");
  requireInput(
    REFERENCE.test(reference) && integer(revision, 0, 999999999) && checked(values, "confirmed"),
    "Confirm permanent deletion of the selected registration.",
  );
  // D1 batch runs in one transaction. A changed revision leaves the child in place
  // and prevents the parent delete. Certificate metadata lives on the child row.
  const [, removed] = await db.batch<{ reference: string }>([
    db
      .prepare("DELETE FROM sponsorship_records WHERE reference = ? AND revision = ?")
      .bind(reference, Number(revision)),
    db
      .prepare(
        `DELETE FROM sponsorship_submissions WHERE reference = ?
      AND NOT EXISTS (SELECT 1 FROM sponsorship_records WHERE reference = sponsorship_submissions.reference)
      RETURNING reference`,
      )
      .bind(reference),
  ]);
  return removed.results.length
    ? redirect("?deleted=1")
    : page(
        "Registration changed",
        `<p>Open the current registration before deleting it.</p>
      <p><a href="${ADMIN}?reference=${h(reference)}">Open registration</a></p>`,
        409,
      );
}

function showImport() {
  return page(
    "Enter a historical registration",
    "<p>Copy details from an existing registration or sponsorship record. This does not confirm payment or send email.</p>" +
      form(
        "import",
        input(
          "Existing sponsorship reference (optional)",
          "reference",
          "",
          "text",
          "maxlength=20",
        ) +
          input("Sponsor first name", "firstName", "", "text", "required maxlength=80") +
          input("Sponsor last name", "lastName", "", "text", "required maxlength=80") +
          input("Sponsor email", "email", "", "email", "required maxlength=254") +
          checkbox(
            "The original record shows explicit consent for this public display name",
            "consent",
            false,
          ) +
          input("Consented display name (optional)", "publicName", "", "text", "maxlength=120"),
        "Save historical registration",
      ),
  );
}

class AdminInputError extends Error {}
function requireInput(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AdminInputError(message);
}
async function updateRecord(db: Database, values: URLSearchParams, actor: string, today: string) {
  const reference = fields(values, "reference");
  const revision = fields(values, "revision");
  const profile = fields(values, "profile");
  const kind = fields(values, "kind");
  const monthly = fields(values, "monthly");
  const start = fields(values, "start");
  const end = fields(values, "end");
  const months = fields(values, "months");
  requireInput(
    REFERENCE.test(reference) &&
      integer(revision, 0, 999999999) &&
      ID.test(profile) &&
      integer(monthly, 1000, 100000000) &&
      validDate(start),
    "Enter a profile, valid monthly amount and start date.",
  );
  requireInput(
    (kind === "gift" && integer(months, 1, 120) && !end) ||
      (kind === "ongoing" && !months && (!end || (validDate(end) && end > start))),
    "Use whole months for a gift or an optional expiry after the start date for an ongoing sponsorship.",
  );
  const expiry = kind === "gift" ? giftEnd(start, Number(months)) : end || null;
  const row = await db
    .prepare(registrations + " WHERE s.reference = ?")
    .bind(reference)
    .first<Registration>();
  requireInput(row, "Registration not found.");
  requireInput(
    row.confirmed_on || checked(values, "confirm"),
    "Confirm receipt of payment to save the sponsorship.",
  );
  requireInput(
    !checked(values, "publish") || displayName(privateDetails(row)),
    "A consented display name is required.",
  );
  requireInput(
    await db.prepare("SELECT id FROM sponsorship_profiles WHERE id = ?").bind(profile).first(),
    "Unknown funding profile.",
  );
  const cancelled = row.cancelled_on ?? (checked(values, "cancel") ? today : null);
  const certificate = checked(values, "certificate") ? (row.certificate_issued_on ?? today) : null;
  const saved = await db
    .prepare(
      `
    INSERT INTO sponsorship_records (reference,profile_id,monthly_cents,kind,starts_on,ends_on,gift_months,
      confirmed_on,cancelled_on,certificate_issued_on,publish_name,updated_by,revision)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,1 WHERE ? = 0 OR EXISTS (SELECT 1 FROM sponsorship_records WHERE reference = ?)
    ON CONFLICT(reference) DO UPDATE SET profile_id = excluded.profile_id, monthly_cents = excluded.monthly_cents,
      kind = excluded.kind, starts_on = excluded.starts_on, ends_on = excluded.ends_on, gift_months = excluded.gift_months,
      cancelled_on = excluded.cancelled_on, certificate_issued_on = excluded.certificate_issued_on,
      publish_name = excluded.publish_name, updated_by = excluded.updated_by, revision = sponsorship_records.revision + 1
    WHERE sponsorship_records.revision = ? RETURNING reference
  `,
    )
    .bind(
      reference,
      profile,
      Number(monthly),
      kind,
      start,
      expiry,
      kind === "gift" ? Number(months) : null,
      row.confirmed_on ?? today,
      cancelled,
      certificate,
      Number(checked(values, "publish")),
      actor,
      Number(revision),
      reference,
      Number(revision),
    )
    .first();
  return saved
    ? redirect("?reference=" + reference)
    : page(
        "Sponsorship changed",
        "<p>Reload the registration and apply your changes again.</p>",
        409,
      );
}

async function importRegistration(db: Database, values: URLSearchParams, actor: string) {
  const reference = fields(values, "reference");
  const firstName = fields(values, "firstName");
  const lastName = fields(values, "lastName");
  const email = fields(values, "email");
  const publicNameConsent = checked(values, "consent");
  const publicDisplayName = fields(values, "publicName");
  requireInput(
    (!reference || REFERENCE.test(reference)) &&
      text(firstName, 80) &&
      text(lastName, 80) &&
      text(email, 254) &&
      validEmail(email) &&
      (!publicDisplayName || (publicNameConsent && validDisplayName(publicDisplayName))),
    "Enter valid sponsor details and optional documented public name consent.",
  );
  const details = JSON.stringify({
    source: "staff",
    enteredBy: actor,
    firstName,
    lastName,
    email,
    publicNameConsent,
    ...(publicDisplayName && { publicDisplayName }),
  });
  if (reference) {
    const imported = await db
      .prepare(
        `UPDATE sponsorship_submissions SET registration_json = ?
      WHERE reference = ? AND registration_json IS NULL RETURNING reference`,
      )
      .bind(details, reference)
      .first();
    requireInput(imported, "Reference not found or registration details already exist.");
    return redirect("?reference=" + reference);
  }
  const id = crypto.randomUUID();
  const newReference = "MPD-" + crypto.randomUUID().replaceAll("-", "").slice(-16).toUpperCase();
  await db
    .prepare(
      `INSERT INTO sponsorship_submissions (submission_id,reference,fingerprint,state,created_at,registration_json)
    VALUES (?,?,?,'pending',?,?) RETURNING reference`,
    )
    .bind(id, newReference, "staff-import", Date.now(), details)
    .first();
  return redirect("?reference=" + newReference);
}

async function writeAdmin(db: Database, values: URLSearchParams, actor: string) {
  if (fields(values, "action") === "delete") return deleteRegistration(db, values);
  if (fields(values, "action") === "record") return updateRecord(db, values, actor, date());
  if (fields(values, "action") === "import") return importRegistration(db, values, actor);
  requireInput(fields(values, "action") === "profile", "Unknown action.");
  const id = fields(values, "id");
  const label = fields(values, "label");
  const kind = fields(values, "kind");
  const rule = fields(values, "availability");
  const target = fields(values, "target");
  requireInput(
    ID.test(id) &&
      text(label, 120) &&
      kinds.some(([key]) => key === kind) &&
      availability.some(([key]) => key === rule) &&
      integer(target, 1, 100000000),
    "Enter a valid profile ID, label, category and target.",
  );
  await db
    .prepare(
      `INSERT INTO sponsorship_profiles (id,label,kind,target_cents,accepts_sponsors,availability)
    VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label, kind=excluded.kind,
    target_cents=excluded.target_cents, accepts_sponsors=excluded.accepts_sponsors, availability=excluded.availability
    RETURNING id`,
    )
    .bind(id, label, kind, Number(target), Number(checked(values, "open")), rule)
    .first();
  return redirect("?profiles=1");
}

function signIn(step = "request", message = "") {
  const notices = message ? `<p role="status">${h(message)}</p>` : "";
  if (step === "verify") {
    return page(
      "My Pondo Dog staff sign-in",
      notices +
        form(
          "verify-code",
          input(
            "Email verification code",
            "code",
            "",
            "text",
            'required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8"',
          ),
          "Sign in",
        ) +
        `<p><a href="${ADMIN}">Request a new code</a></p>`,
      200,
      false,
    );
  }
  return page(
    "My Pondo Dog staff sign-in",
    notices +
      "<p>Enter your staff email address to receive a sign-in code.</p>" +
      form(
        "request-code",
        input(
          "Staff email address",
          "email",
          "",
          "email",
          'required autocomplete="email" maxlength="254"',
        ),
        "Send sign-in code",
      ),
    200,
    false,
  );
}

export async function handleSponsorshipAdmin(
  request: Request,
  env: Env | undefined,
  waitUntil?: WaitUntil,
) {
  const url = new URL(request.url);
  if (url.origin !== SITE || url.pathname !== ADMIN) return page("Access denied", "", 403, false);
  if (request.method !== "POST" && request.method !== "GET")
    return page("Method unavailable", "", 405, false);
  if (request.method === "POST" && request.headers.get("Origin") !== SITE)
    return page("Access denied", "", 403, false);
  try {
    const auth = env && configureSponsorshipAuth(env);
    const db = env?.DONATIONS_DB;
    if (!auth || !db || !process.env.BREVO_API_KEY)
      return page("Staff sign-in unavailable", "", 503, false);
    const actor = await sponsorshipAdministrator(request, db, auth);
    if (request.method === "POST") {
      const mime = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
      if (mime !== "application/x-www-form-urlencoded") return page("Invalid form", "", 415, false);
      const values = new URLSearchParams(await readBoundedBody(request));
      const action = fields(values, "action");
      if (action === "logout") {
        await revokeSponsorshipSession(request, db, auth);
        const response = redirect();
        response.headers.append("Set-Cookie", clearSponsorshipSession());
        response.headers.append("Set-Cookie", clearSponsorshipChallenge());
        return response;
      }
      if (!actor && action === "request-code") {
        if (!waitUntil) return page("Staff sign-in unavailable", "", 503, false);
        const response = signIn(
          "verify",
          "If your address is eligible, you’ll receive a code shortly.",
        );
        response.headers.append(
          "Set-Cookie",
          requestSponsorshipCode(request, db, auth, fields(values, "email"), waitUntil),
        );
        return response;
      }
      if (!actor && action === "verify-code") {
        const session = await verifySponsorshipCode(request, db, auth, fields(values, "code"));
        if (!session)
          return signIn("verify", "That code is invalid or expired. Request a new code if needed.");
        const response = redirect();
        response.headers.append("Set-Cookie", session);
        response.headers.append("Set-Cookie", clearSponsorshipChallenge());
        return response;
      }
      return actor ? await writeAdmin(db, values, actor) : page("Access denied", "", 403, false);
    }
    if (!actor) return signIn();
    const today = date();
    if (url.searchParams.has("export")) return await exportRegistrations(db, today);
    if (url.searchParams.has("import")) return showImport();
    if (url.searchParams.has("profiles"))
      return showProfiles(await profiles(db), url.searchParams.get("profile"));
    const deletion = url.searchParams.get("delete");
    const reference = deletion ?? url.searchParams.get("reference");
    if (reference) {
      const row =
        REFERENCE.test(reference) &&
        (await db
          .prepare(registrations + " WHERE s.reference = ?")
          .bind(reference)
          .first<Registration>());
      return row
        ? deletion
          ? confirmDeletion(row)
          : showRegistration(row, await profiles(db))
        : page("Registration not found", "", 404);
    }
    const cursor = url.searchParams.get("before");
    const where =
      cursor && REFERENCE.test(cursor)
        ? `WHERE (s.created_at, s.reference) < (
      SELECT created_at, reference FROM sponsorship_submissions WHERE reference = ?)`
        : "";
    const rows = await all<Registration>(
      db,
      registrations +
        " " +
        where +
        " ORDER BY s.created_at DESC, s.reference DESC LIMIT " +
        (PAGE_SIZE + 1),
      ...(where && cursor ? [cursor] : []),
    );
    const summary = await fundingSummary(db, today);
    if (!summary) throw new Error("Missing funding summary");
    return page(
      "Sponsorship registrations",
      (url.searchParams.get("deleted") === "1"
        ? '<p role="status">Registration permanently deleted.</p>'
        : "") +
        showFunding(summary) +
        `<div class="actions"><a href="${ADMIN}?import=1">Enter a historical registration</a>
      <a class="button" href="${ADMIN}?export=csv">Export CSV</a></div>
      <section class="scroll" tabindex="0" aria-label="Sponsorship registrations"><table><thead><tr><th>Reference</th><th>Received (UTC)</th><th>Sponsor</th><th>Profile</th><th>Monthly contribution (EUR)</th><th>Status</th><th>Certificate</th></tr></thead><tbody>${rows
        .slice(0, PAGE_SIZE)
        .map((row) => {
          const details = privateDetails(row);
          const monthly = monthlyContribution(row, details);
          return `<tr><td><a href="${ADMIN}?reference=${h(row.reference)}">${h(row.reference)}</a></td>
          <td>${h(new Date(row.created_at).toISOString().slice(0, 10))}</td><td>${h(sponsorName(details) || "—")}</td>
          <td>${h(profileName(row, details) ?? "—")}</td><td>${monthly === null ? "—" : euro(monthly)}</td>
          <td>${h(state(row, today))}</td><td>${h(certificateStatus(row) || "—")}</td></tr>`;
        })
        .join("")}</tbody></table>${rows.length ? "" : "<p>No registrations.</p>"}</section>
      ${rows.length > PAGE_SIZE ? `<a href="${ADMIN}?before=${h(rows[PAGE_SIZE - 1].reference)}">Older registrations</a>` : ""}`,
    );
  } catch (error) {
    if (error instanceof RangeError) return page("Form too large", "", 413, false);
    if (error instanceof AdminInputError)
      return page("Check the form", `<p>${h(error.message)}</p>`, 400);
    return page("Sponsorship administration unavailable", "", 503, false);
  }
}
