import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config.js";
import { unauthorized } from "./http.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const OTPAUTH_ISSUER = "Meridian CRM";

export const MFA_CHALLENGE_TTL_SECONDS = 300;
export const MFA_CHALLENGE_AUDIENCE = "meridian-web";
export const MFA_EMAIL_CODE_TTL_SECONDS = 600;
export const MFA_EMAIL_MAX_ATTEMPTS = 5;

const challengeKey = new TextEncoder().encode(config.jwtSecret);

/* -------------------------------------------------------------------------- */
/* Base32 (RFC 4648, no padding in stored secrets)                             */
/* -------------------------------------------------------------------------- */

export function base32Encode(bytes: Uint8Array): string {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return output;
}

export function base32Decode(value: string): Buffer {
  const normalized = value.replace(/[\s=]+/g, "").toUpperCase();
  if (!normalized) throw new Error("Invalid MFA secret");
  let buffer = 0;
  let bits = 0;
  const output: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid MFA secret");
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(output);
}

/* -------------------------------------------------------------------------- */
/* TOTP                                                                        */
/* -------------------------------------------------------------------------- */

/** A fresh 20-byte (160-bit) secret, base32 encoded. */
export function generateSecret(): string {
  return base32Encode(randomBytes(20));
}

function counterBuffer(counter: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  return buffer;
}

export function generateTotp(secret: string, timestamp = Date.now()): string {
  const counter = Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS);
  const digest = createHmac("sha1", base32Decode(secret))
    .update(counterBuffer(counter))
    .digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** Accepts the current step plus one step either side for clock drift. */
export function verifyTotp(
  secret: string,
  code: string,
  timestamp = Date.now(),
): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  let provided: Buffer;
  try {
    provided = Buffer.from(code, "utf8");
    const decoded = base32Decode(secret);
    if (decoded.length === 0) return false;
  } catch {
    return false;
  }

  const step = Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS);
  let valid = false;
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta += 1) {
    const expected = Buffer.from(
      generateTotp(secret, (step + delta) * TOTP_PERIOD_SECONDS * 1000),
      "utf8",
    );
    if (
      expected.length === provided.length &&
      timingSafeEqual(expected, provided)
    ) {
      valid = true;
    }
  }
  return valid;
}

export function otpauthUrl(email: string, secret: string): string {
  const label = `${OTPAUTH_ISSUER}:${email}`;
  const params = [
    `secret=${encodeURIComponent(secret)}`,
    `issuer=${encodeURIComponent(OTPAUTH_ISSUER)}`,
    "algorithm=SHA1",
    `digits=${TOTP_DIGITS}`,
    `period=${TOTP_PERIOD_SECONDS}`,
  ].join("&");
  return `otpauth://totp/${encodeURIComponent(label)}?${params}`;
}

/* -------------------------------------------------------------------------- */
/* Email verification codes                                                    */
/* -------------------------------------------------------------------------- */

/** A cryptographically random six-digit code sent to the user's email. */
export function generateEmailMfaCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** HMAC-SHA256 of an email MFA code keyed by the JWT secret. */
export function hashEmailMfaCode(code: string): string {
  return createHmac("sha256", config.jwtSecret)
    .update(code, "utf8")
    .digest("hex");
}

/** Constant-time comparison of a submitted code against a stored hash. */
export function verifyEmailMfaCode(code: string, storedHash: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const provided = Buffer.from(hashEmailMfaCode(code), "utf8");
  const expected = Buffer.from(storedHash, "utf8");
  return (
    provided.length === expected.length && timingSafeEqual(provided, expected)
  );
}

/* -------------------------------------------------------------------------- */
/* Secret encryption (AES-256-GCM)                                             */
/* -------------------------------------------------------------------------- */

function encryptionKey(): Buffer {
  const material = config.mfaEncryptionKey || config.jwtSecret;
  return createHash("sha256").update(material).digest();
}

export function encryptSecret(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

export function decryptSecret(payload: string): string {
  const [version, ivRaw, tagRaw, cipherRaw] = payload.split(":");
  if (version !== "v1" || !ivRaw || !tagRaw || cipherRaw === undefined) {
    throw new Error("Unsupported MFA secret format");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      encryptionKey(),
      Buffer.from(ivRaw, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(cipherRaw, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Unable to decrypt MFA secret");
  }
}

/* -------------------------------------------------------------------------- */
/* Login challenge tokens                                                      */
/* -------------------------------------------------------------------------- */

/**
 * A short-lived, single-purpose token issued after a correct password when MFA
 * is enabled. It carries no workspace or role and, without a `wid` claim, can
 * never satisfy the access-token verifier.
 */
export async function createMfaChallenge(userId: string): Promise<string> {
  return new SignJWT({ mfa: true })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(config.jwtIssuer)
    .setAudience(MFA_CHALLENGE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${MFA_CHALLENGE_TTL_SECONDS}s`)
    .sign(challengeKey);
}

export async function verifyMfaChallenge(token: string): Promise<string> {
  try {
    const { payload } = await jwtVerify(token, challengeKey, {
      issuer: config.jwtIssuer,
      audience: MFA_CHALLENGE_AUDIENCE,
      algorithms: ["HS256"],
    });
    if (payload.mfa !== true || typeof payload.sub !== "string") {
      throw new Error("not an MFA challenge");
    }
    return payload.sub;
  } catch {
    throw unauthorized("This verification challenge is invalid or expired");
  }
}
