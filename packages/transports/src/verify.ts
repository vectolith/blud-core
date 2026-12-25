import { createHmac, createVerify, timingSafeEqual } from "node:crypto";

export function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("base64");
}

export function hmacSha1Base64(secret: string, payload: string): string {
  return createHmac("sha1", secret).update(payload, "utf8").digest("base64");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

interface JwtPayload {
  exp?: number;
  iat?: number;
  iss?: string;
  aud?: string | string[];
  email?: string;
}

interface JwksKey {
  kid?: string;
  x5c?: string[];
  n?: string;
  e?: string;
}

const keyCache = new Map<string, { fetchedAt: number; keys: Map<string, string> }>();
const KEY_TTL_MS = 10 * 60 * 1000;

function pemFromDer(der: Buffer): string {
  return "-----BEGIN CERTIFICATE-----\n" + der.toString("base64").match(/.{1,64}/g)!.join("\n") + "\n-----END CERTIFICATE-----";
}

function pemFromJwk(key: JwksKey): string {
  if (key.x5c && key.x5c.length > 0) return pemFromDer(Buffer.from(key.x5c[0] ?? "", "base64"));
  if (key.n && key.e) {
    const modulus = Buffer.from(key.n, "base64url");
    const exponent = Buffer.from(key.e, "base64url");
    // Wrap as an RSA public key by hand: SEQUENCE { INTEGER n, INTEGER e } inside SubjectPublicKeyInfo.
    const intLength = (value: Buffer) => {
      let bytes = 0;
      let v = value.length;
      while (v > 0) {
        bytes += 1;
        v >>= 8;
      }
      const padded = Buffer.concat([Buffer.alloc(value[0]! & 0x80 ? 1 : 0), value]);
      return Buffer.concat([Buffer.from([0x02, padded.length]), padded]);
    };
    const rsaKey = Buffer.concat([intLength(modulus), intLength(exponent)]);
    const bitString = Buffer.concat([Buffer.from([0x03, rsaKey.length + 1, 0x00]), rsaKey]);
    const algorithm = Buffer.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
    const spki = Buffer.concat([algorithm, bitString]);
    const der = Buffer.concat([Buffer.from([0x30, spki.length]), spki]);
    return "-----BEGIN PUBLIC KEY-----\n" + der.toString("base64").match(/.{1,64}/g)!.join("\n") + "\n-----END PUBLIC KEY-----";
  }
  throw new Error("unsupported jwks key");
}

async function loadKeys(jwksUrl: string): Promise<Map<string, string>> {
  const cached = keyCache.get(jwksUrl);
  if (cached && Date.now() - cached.fetchedAt < KEY_TTL_MS) return cached.keys;

  const response = await fetch(jwksUrl);
  if (!response.ok) throw new Error("jwks fetch failed: " + response.status);
  const payload = (await response.json()) as { keys?: JwksKey[] };
  const keys = new Map<string, string>();
  for (const key of payload.keys ?? []) {
    if (!key.kid) continue;
    keys.set(key.kid, pemFromJwk(key));
  }
  keyCache.set(jwksUrl, { fetchedAt: Date.now(), keys });
  return keys;
}

/**
 * Verify a RS256 JWT against a JWKS (or Google's plain certificate map) and
 * optionally check audience, issuer and email claims.
 */
export async function verifyJwt(
  token: string,
  jwksUrl: string,
  checks: { audience?: string; issuer?: string; email?: string; skewSeconds?: number } = {}
): Promise<JwtPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed jwt");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as { alg?: string; kid?: string };
  if (header.alg !== "RS256") throw new Error("unsupported jwt alg: " + String(header.alg));
  const kid = header.kid;
  if (!kid) throw new Error("jwt has no kid");

  let pem: string | undefined;
  try {
    pem = (await loadKeys(jwksUrl)).get(kid);
  } catch {
    pem = undefined;
  }

  if (!pem) {
    // Google's oauth2/v1/certs has no "keys" wrapper: the body is a kid -> PEM map.
    const response = await fetch(jwksUrl);
    if (!response.ok) throw new Error("cert fetch failed: " + response.status);
    const map = (await response.json()) as Record<string, string>;
    const candidate = map[kid];
    if (typeof candidate === "string" && candidate.includes("BEGIN CERTIFICATE")) pem = candidate;
  }

  if (!pem) throw new Error("no key for jwt kid: " + kid);

  const verifier = createVerify("RSA-SHA256");
  verifier.update(headerPart + "." + payloadPart, "utf8");
  if (!verifier.verify(pem, Buffer.from(signaturePart, "base64url"))) throw new Error("jwt signature mismatch");

  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as JwtPayload;
  const now = Math.floor(Date.now() / 1000);
  const skew = checks.skewSeconds ?? 120;
  if (typeof payload.exp === "number" && payload.exp + skew < now) throw new Error("jwt expired");

  if (checks.audience) {
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(checks.audience)) throw new Error("jwt audience mismatch");
  }
  if (checks.issuer && payload.iss !== checks.issuer) throw new Error("jwt issuer mismatch");
  if (checks.email && payload.email !== checks.email) throw new Error("jwt email mismatch");

  return payload;
}

/** Linear and Slack both sign raw bodies with HMAC-SHA256 hex/Base64. */
export function verifyHmacHex(secret: string, rawBody: string, provided: string | undefined): void {
  if (!provided) throw new Error("missing signature header");
  if (!safeEqual(hmacSha256Hex(secret, rawBody), provided)) throw new Error("signature mismatch");
}
