import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Decode a 32-byte base64 key, refusing anything the wrong size. */
export function parseEncryptionSecret(base64: string): Buffer {
  const key = Buffer.from(base64.trim(), "base64");
  if (key.length !== 32) {
    throw new Error("BLUD_KEY_ENCRYPTION_SECRET must be 32 bytes base64 (got " + key.length + " bytes)");
  }
  return key;
}

/**
 * AES-256-GCM. Layout is iv(12) | tag(16) | ciphertext, base64 encoded. The iv
 * is fresh per call, so equal plaintexts never produce equal blobs.
 */
export function encryptSecret(key: Buffer, plaintext: string): string {
  if (key.length !== 32) throw new Error("encryption key must be 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

export function decryptSecret(key: Buffer, blob: string): string {
  if (key.length !== 32) throw new Error("encryption key must be 32 bytes");
  const raw = Buffer.from(blob, "base64");
  if (raw.length < 28) throw new Error("encrypted blob is too short");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/** Last four characters of a secret, for display only. */
export function keyLast4(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.slice(-Math.min(4, trimmed.length));
}