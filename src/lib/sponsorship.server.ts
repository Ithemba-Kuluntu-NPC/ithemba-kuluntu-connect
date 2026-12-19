import {
  BREVO_EMAIL_URL,
  CONTACT_EMAIL,
  escapeHtml,
  hasOnlyKeys,
  isObject,
  postToBrevo,
  stringWithin,
  validEmail,
  verifyTurnstile,
} from "./forms.server.ts";
import type { DonationDatabase } from "./donations.server.ts";
import { hmac } from "./stripe-security.server.ts";

const HOSTNAME = "mypondodog.ithembakuluntu.org";
const ORIGIN = `https://${HOSTNAME}`;
const MAX_BODY_BYTES = 8192;
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const KEYS = [
  "submissionId",
  "firstName",
  "lastName",
  "email",
  "selectionType",
  "selectionName",
  "profileId",
  "monthlyContributionCents",
  "sponsorshipType",
  "giftRecipientName",
  "giftDurationMonths",
  "totalPaymentCents",
  "publicNameConsent",
  "publicDisplayName",
  "privacyAcknowledged",
  "language",
  "turnstileToken",
];

function isText(value: unknown, max: number): value is string {
  return (
    stringWithin(value, max, true) &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32)
  );
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseRegistration(value: unknown) {
  if (!isObject(value) || !hasOnlyKeys(value, KEYS)) return;
  const {
    submissionId,
    firstName,
    lastName,
    email,
    selectionType,
    selectionName,
    profileId,
    monthlyContributionCents,
    sponsorshipType,
    giftRecipientName,
    giftDurationMonths,
    totalPaymentCents,
    publicNameConsent,
    publicDisplayName,
    privacyAcknowledged,
    language,
    turnstileToken,
  } = value;
  if (
    typeof submissionId !== "string" ||
    submissionId.length !== 36 ||
    !UUID_V4.test(submissionId) ||
    !isText(firstName, 80) ||
    !isText(lastName, 80) ||
    !isText(email, 254) ||
    !validEmail(email.trim()) ||
    (selectionType !== "dog" && selectionType !== "pack" && selectionType !== "family") ||
    !isText(selectionName, 120) ||
    !isText(profileId, 80) ||
    !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(profileId) ||
    !integerInRange(monthlyContributionCents, 1000, 100_000_000) ||
    (sponsorshipType !== "ongoing" && sponsorshipType !== "gift") ||
    (publicNameConsent !== undefined && typeof publicNameConsent !== "boolean") ||
    (publicDisplayName !== undefined &&
      (publicNameConsent !== true || !isText(publicDisplayName, 120))) ||
    privacyAcknowledged !== true ||
    (language !== "DE" && language !== "EN") ||
    !isText(turnstileToken, 2048)
  )
    return;

  const details: [string, string][] = [
    ["Sponsor", `${firstName.trim()} ${lastName.trim()}`],
    ["Sponsor email", email.trim()],
    ["Selection", `${selectionType} — ${selectionName.trim()}`],
    ["Profile ID", profileId],
    ["Monthly contribution", euros(monthlyContributionCents)],
    ["Sponsorship type", sponsorshipType],
  ];
  if (sponsorshipType === "gift") {
    if (
      !isText(giftRecipientName, 160) ||
      !integerInRange(giftDurationMonths, 1, 120) ||
      totalPaymentCents !== monthlyContributionCents * giftDurationMonths
    )
      return;
    details.push(
      ["Gift recipient", giftRecipientName.trim()],
      ["Gift duration (months)", String(giftDurationMonths)],
      ["Total gift payment", euros(totalPaymentCents)],
    );
  } else if (
    giftRecipientName !== undefined ||
    giftDurationMonths !== undefined ||
    totalPaymentCents !== undefined
  ) {
    return;
  }

  details.push(["Public name display consent", publicNameConsent ? "Yes" : "No"]);
  if (typeof publicDisplayName === "string")
    details.push(["Public display name", publicDisplayName.trim()]);
  details.push(["Privacy acknowledged", "Yes"], ["Language", language]);
  return {
    submissionId: submissionId.toLowerCase(),
    sponsor: details[0][1],
    email: email.trim(),
    details,
    privateData: {
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: email.trim(),
      selectionType,
      selectionName: selectionName.trim(),
      profileId,
      monthlyContributionCents,
      sponsorshipType,
      giftRecipientName,
      giftDurationMonths,
      totalPaymentCents,
      publicNameConsent: publicNameConsent === true,
      publicDisplayName:
        typeof publicDisplayName === "string" ? publicDisplayName.trim() : undefined,
      privacyAcknowledged,
      language,
    },
    turnstileToken,
  };
}

function euros(cents: number): string {
  return `EUR ${(cents / 100).toFixed(2)}`;
}

export async function readBoundedJson(request: Request): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  ) {
    throw new TypeError("content type");
  }
  return JSON.parse(await readBoundedBody(request));
}

export async function readBoundedBody(request: Request, limit = MAX_BODY_BYTES): Promise<string> {
  if (Number(request.headers.get("content-length")) > limit) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) throw new TypeError("missing body");
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
}

type Submission = { reference: string; fingerprint: string; state: "pending" | "accepted" };

export async function handleSponsorshipRequest(request: Request, env: unknown): Promise<Response> {
  const headers = new Headers({ Vary: "Origin", "Cache-Control": "no-store" });
  const failure = (status: number, error: string) =>
    Response.json({ ok: false, error }, { status, headers });
  if (
    new URL(request.url).origin !== "https://ithembakuluntu.org" ||
    request.headers.get("origin") !== ORIGIN
  ) {
    return failure(403, "security");
  }
  headers.set("Access-Control-Allow-Origin", ORIGIN);
  if (request.method === "OPTIONS") {
    headers.set("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    if (
      request.headers.get("access-control-request-method") !== "POST" ||
      request.headers
        .get("access-control-request-headers")
        ?.split(",")
        .some((header) => header.trim().toLowerCase() !== "content-type")
    )
      return failure(403, "security");
    headers.set("Access-Control-Allow-Methods", "POST");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    headers.set("Allow", "POST, OPTIONS");
    return failure(405, "method");
  }

  let payload: unknown;
  try {
    payload = await readBoundedJson(request);
  } catch (error) {
    return error instanceof RangeError ? failure(413, "too_large") : failure(400, "validation");
  }
  const registration = parseRegistration(payload);
  if (!registration) return failure(400, "validation");
  const db = (env as { DONATIONS_DB?: DonationDatabase } | undefined)?.DONATIONS_DB;
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
  if (!db || !process.env.BREVO_API_KEY || !turnstileSecret) {
    return failure(503, "service");
  }

  const valid = await verifyTurnstile(
    registration.turnstileToken,
    "sponsorship",
    request.headers.get("CF-Connecting-IP") ?? undefined,
    HOSTNAME,
  );
  if (!valid) return failure(403, "security");

  const id = registration.submissionId;
  const random = crypto.getRandomValues(new Uint8Array(8));
  const reference = `MPD-${Array.from(random, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
  const success = (reference: string) => Response.json({ ok: true, reference }, { headers });
  try {
    const fingerprint = await hmac(
      turnstileSecret,
      JSON.stringify(["sponsorship-v1", id, registration.details]),
    );
    const claimed = await db
      .prepare(
        "INSERT INTO sponsorship_submissions (submission_id, reference, fingerprint, state, created_at, registration_json) VALUES (?, ?, ?, 'pending', ?, ?) ON CONFLICT(submission_id) DO NOTHING RETURNING reference",
      )
      .bind(id, reference, fingerprint, Date.now(), JSON.stringify(registration.privateData))
      .first<{ reference: string }>();
    if (!claimed) {
      const existing = await db
        .prepare(
          "SELECT reference, fingerprint, state FROM sponsorship_submissions WHERE submission_id = ?",
        )
        .bind(id)
        .first<Submission>();
      if (existing && existing.fingerprint !== fingerprint)
        return failure(409, "submission_conflict");
      return existing?.state === "accepted"
        ? success(existing.reference)
        : failure(409, "submission_pending");
    }

    const heading = "My Pondo Dog sponsorship registration";
    const note = "Registration only. No payment or sponsorship activation has been recorded.";
    const details = [["Sponsorship reference", reference], ...registration.details];
    const sent = await postToBrevo(
      BREVO_EMAIL_URL,
      {
        sender: { name: "iThemba Kuluntu", email: CONTACT_EMAIL },
        to: [{ name: "iThemba Kuluntu", email: CONTACT_EMAIL }],
        replyTo: { name: registration.sponsor, email: registration.email },
        subject: `${heading} — ${reference}`,
        textContent: [heading, note, ...details.map(([label, value]) => `${label}: ${value}`)].join(
          "\n",
        ),
        htmlContent: `<h2>${heading}</h2><p>${note}</p><dl>${details
          .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
          .join("")}</dl>`,
      },
      AbortSignal.timeout(10_000),
    );

    if (sent?.ok) {
      const accepted = await db
        .prepare(
          "UPDATE sponsorship_submissions SET state = 'accepted' WHERE submission_id = ? AND reference = ? RETURNING reference",
        )
        .bind(id, reference)
        .first<{ reference: string }>();
      return accepted ? success(accepted.reference) : failure(503, "service");
    }
    // A timeout or upstream failure can occur after acceptance. Keep the claim in that case.
    if (sent && sent.status >= 400 && sent.status < 500 && sent.status !== 408) {
      await db
        .prepare("DELETE FROM sponsorship_submissions WHERE submission_id = ? AND reference = ?")
        .bind(id, reference)
        .run();
    }
    return failure(503, "service");
  } catch {
    return failure(503, "service");
  }
}
