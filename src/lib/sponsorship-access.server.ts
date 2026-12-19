export type AccessConfig = {
  SPONSOR_ACCESS_ISSUER?: string;
  SPONSOR_ACCESS_AUDIENCE?: string;
  SPONSOR_ADMIN_EMAILS?: string;
};

function decode(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid JWT segment");
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}

function claims(value: string) {
  return JSON.parse(new TextDecoder().decode(decode(value)));
}

export async function sponsorshipAdministrator(
  request: Request,
  config: AccessConfig,
  fetchKeys = fetch,
): Promise<string | null> {
  const { SPONSOR_ACCESS_ISSUER: issuer, SPONSOR_ACCESS_AUDIENCE: audience } = config;
  const staff = config.SPONSOR_ADMIN_EMAILS?.split(",").map((email) => email.trim().toLowerCase());
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (
    !issuer ||
    !/^https:\/\/[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/.test(issuer) ||
    !audience ||
    !staff?.length ||
    !token ||
    token.length > 8192
  )
    return null;

  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, payload, signature] = parts;
    const { alg, kid } = claims(header);
    const { iss, aud, exp, nbf, email, type } = claims(payload);
    const now = Math.floor(Date.now() / 1000);
    if (
      alg !== "RS256" ||
      typeof kid !== "string" ||
      !kid ||
      iss !== issuer ||
      !Array.isArray(aud) ||
      !aud.includes(audience) ||
      !Number.isSafeInteger(exp) ||
      exp <= now ||
      (nbf !== undefined && (!Number.isSafeInteger(nbf) || nbf > now)) ||
      type !== "app" ||
      typeof email !== "string" ||
      !staff.includes(email.toLowerCase())
    )
      return null;
    const response = await fetchKeys(issuer + "/cdn-cgi/access/certs", {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const { keys } = (await response.json()) as { keys: (JsonWebKey & { kid?: string })[] };
    const jwk = keys.find(
      (key) =>
        key.kid === kid &&
        key.kty === "RSA" &&
        (!key.alg || key.alg === "RS256") &&
        (!key.use || key.use === "sig"),
    );
    if (!jwk) return null;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    const verified = await crypto.subtle.verify(
      algorithm,
      key,
      decode(signature),
      new TextEncoder().encode(header + "." + payload),
    );
    return verified ? email.toLowerCase() : null;
  } catch {
    return null;
  }
}
