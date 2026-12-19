import { randomInt } from "node:crypto";
import { BREVO_EMAIL_URL, CONTACT_EMAIL, postToBrevo, validEmail } from "./forms.server.ts";
import { equalSignature, hmac } from "./stripe-security.server.ts";

export type EmailAuthConfig = {
  SPONSOR_ADMIN_EMAILS?: string;
  SPONSOR_AUTH_SECRET?: string;
};

export type AuthDatabase = {
  prepare(sql: string): {
    bind(...values: (string | number)[]): { first<T>(): Promise<T | null> };
  };
};
export type WaitUntil = (promise: Promise<void>) => void;
type Auth = NonNullable<ReturnType<typeof configureSponsorshipAuth>>;

const CODE_TTL = 10 * 60;
const SESSION_TTL = 8 * 60 * 60;
const SESSION = "__Host-pondo-staff";
const CHALLENGE = "__Host-pondo-code";
const TOKEN = /^[a-f0-9]{64}$/;

export function configureSponsorshipAuth(config: EmailAuthConfig) {
  const secret = config.SPONSOR_AUTH_SECRET;
  const emails = new Set(
    config.SPONSOR_ADMIN_EMAILS?.split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
  if (
    !secret ||
    !/^[a-f0-9]{64}$/i.test(secret) ||
    !emails.size ||
    [...emails].some((email) => !validEmail(email))
  )
    return null;
  return { secret, emails };
}

function opaqueToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function cookie(name: string, value: string, age: number) {
  return `${name}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
}

function readCookie(request: Request, name: string) {
  const values =
    request.headers
      .get("Cookie")
      ?.split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith(name + "=")) ?? [];
  const value = values[0]?.slice(name.length + 1);
  return values.length === 1 && value && TOKEN.test(value) ? value : null;
}

export const clearSponsorshipSession = () => cookie(SESSION, "", 0);
export const clearSponsorshipChallenge = () => cookie(CHALLENGE, "", 0);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const digest = (auth: Auth, purpose: string, value: string) =>
  hmac(auth.secret, JSON.stringify(["pondo-auth-v1", purpose, value]));
const clientIP = (request: Request) => request.headers.get("CF-Connecting-IP") ?? "unknown";

async function rateLimit(
  db: AuthDatabase,
  auth: Auth,
  bucket: string,
  now: number,
  period: number,
  limit: number,
) {
  const expires = (Math.floor(now / period) + 1) * period;
  const key = await digest(auth, "rate", JSON.stringify([bucket, expires]));
  // Bound retention and avoid a separate scheduled job on a low-volume staff site.
  await db
    .prepare(
      `DELETE FROM sponsorship_auth_limits WHERE bucket_hash IN (
    SELECT bucket_hash FROM sponsorship_auth_limits WHERE expires_at <= ? LIMIT 64
  ) RETURNING bucket_hash`,
    )
    .bind(now)
    .first();
  return Boolean(
    await db
      .prepare(
        `
    INSERT INTO sponsorship_auth_limits (bucket_hash,expires_at,hits) VALUES (?,?,1)
    ON CONFLICT(bucket_hash) DO UPDATE SET hits = hits + 1
    WHERE hits < ? RETURNING hits
  `,
      )
      .bind(key, expires, limit)
      .first(),
  );
}

async function deliverCode(
  db: AuthDatabase,
  auth: Auth,
  email: string,
  ip: string,
  challenge: string,
) {
  if (!auth.emails.has(email) || !process.env.BREVO_API_KEY) return;
  const now = nowSeconds();
  if (
    !(await rateLimit(db, auth, "send-ip:" + ip, now, 3600, 10)) ||
    !(await rateLimit(db, auth, "send-minute:" + email, now, 60, 1)) ||
    !(await rateLimit(db, auth, "send-email:" + email, now, 3600, 3)) ||
    !(await rateLimit(db, auth, "send-global", now, 3600, 40))
  )
    return;
  const code = String(randomInt(100_000_000)).padStart(8, "0");
  const id = await digest(auth, "challenge", challenge);
  const codeHash = await digest(auth, "code", id + ":" + code);
  await db
    .prepare("DELETE FROM sponsorship_auth_codes WHERE expires_at <= ? RETURNING id_hash")
    .bind(now)
    .first();
  await db
    .prepare(
      `INSERT INTO sponsorship_auth_codes (id_hash,email,code_hash,expires_at,attempts_left)
    VALUES (?,?,?,?,5) RETURNING id_hash`,
    )
    .bind(id, email, codeHash, now + CODE_TTL)
    .first();
  await postToBrevo(
    BREVO_EMAIL_URL,
    {
      sender: { name: "iThemba Kuluntu", email: CONTACT_EMAIL },
      to: [{ email }],
      subject: "My Pondo Dog administration sign-in code",
      textContent: `Your sign-in code is ${code}. It expires in 10 minutes and can be used once in the browser where you requested it. If you did not request a code, ignore this message.`,
    },
    AbortSignal.timeout(10_000),
  );
}

export function requestSponsorshipCode(
  request: Request,
  db: AuthDatabase,
  auth: Auth,
  value: string,
  waitUntil: WaitUntil,
) {
  const challenge = opaqueToken();
  const email = value.trim().toLowerCase();
  // The response is independent of allowlist membership, mail latency or throttling.
  waitUntil(deliverCode(db, auth, email, clientIP(request), challenge).catch(() => {}));
  return cookie(CHALLENGE, challenge, CODE_TTL);
}

export async function verifySponsorshipCode(
  request: Request,
  db: AuthDatabase,
  auth: Auth,
  code: string,
) {
  const challenge = readCookie(request, CHALLENGE);
  if (!challenge || !/^\d{8}$/.test(code)) return null;
  const now = nowSeconds();
  if (!(await rateLimit(db, auth, "verify-ip:" + clientIP(request), now, 600, 30))) return null;
  const id = await digest(auth, "challenge", challenge);
  const row = await db
    .prepare(
      `
    UPDATE sponsorship_auth_codes SET attempts_left = attempts_left - 1
    WHERE id_hash = ? AND expires_at > ? AND attempts_left > 0
    RETURNING email, code_hash
  `,
    )
    .bind(id, now)
    .first<{ email: string; code_hash: string }>();
  if (
    !row ||
    !auth.emails.has(row.email) ||
    !equalSignature(row.code_hash, await digest(auth, "code", id + ":" + code))
  )
    return null;
  const consumed = await db
    .prepare(
      `
    DELETE FROM sponsorship_auth_codes WHERE id_hash = ? AND expires_at > ? RETURNING id_hash
  `,
    )
    .bind(id, nowSeconds())
    .first();
  if (!consumed) return null;
  const token = opaqueToken();
  await db
    .prepare("DELETE FROM sponsorship_auth_sessions WHERE expires_at <= ? RETURNING token_hash")
    .bind(now)
    .first();
  const session = await db
    .prepare(
      `
    INSERT INTO sponsorship_auth_sessions (token_hash,email,expires_at) VALUES (?,?,?) RETURNING token_hash
  `,
    )
    .bind(await digest(auth, "session", token), row.email, now + SESSION_TTL)
    .first();
  return session ? cookie(SESSION, token, SESSION_TTL) : null;
}

export async function sponsorshipAdministrator(request: Request, db: AuthDatabase, auth: Auth) {
  const token = readCookie(request, SESSION);
  if (!token) return null;
  const row = await db
    .prepare(
      `
    SELECT email FROM sponsorship_auth_sessions WHERE token_hash = ? AND expires_at > ?
  `,
    )
    .bind(await digest(auth, "session", token), nowSeconds())
    .first<{ email: string }>();
  return row && auth.emails.has(row.email) ? row.email : null;
}

export async function revokeSponsorshipSession(request: Request, db: AuthDatabase, auth: Auth) {
  const token = readCookie(request, SESSION);
  if (token)
    await db
      .prepare("DELETE FROM sponsorship_auth_sessions WHERE token_hash = ? RETURNING token_hash")
      .bind(await digest(auth, "session", token))
      .first();
}
