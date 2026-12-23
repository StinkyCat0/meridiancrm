import dotenv from "dotenv";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

// In production the selected env file is authoritative: an interactive shell
// may still export NODE_ENV=production or a stale JWT_SECRET, and those values
// must not override the deployment file. In dev/test, process env wins.
dotenv.config({
  path: process.env.DOTENV_CONFIG_PATH || ".env",
  override: process.env.NODE_ENV === "production",
});

const int = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const isProduction = process.env.NODE_ENV === "production";

/** Never trust a client-supplied X-Forwarded-For unless an operator opts in. */
function parseTrustProxy(
  value: string | undefined,
): boolean | string | string[] {
  const raw = value?.trim();
  if (!raw || raw === "0" || raw.toLowerCase() === "false") return false;
  if (raw.toLowerCase() === "true") return true;
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const WEAK_SECRET_MARKERS = [
  "change-me",
  "changeme",
  "local-development",
  "dev-secret",
  "example",
];

function resolveJwtSecret(): string {
  const candidate = (process.env.JWT_SECRET ?? "").trim();
  const weak =
    candidate.length < 32 ||
    WEAK_SECRET_MARKERS.some((marker) =>
      candidate.toLowerCase().includes(marker),
    );

  if (!weak) return candidate;

  if (isProduction) {
    throw new Error(
      "JWT_SECRET must be set to a random value of at least 32 characters (openssl rand -base64 48)",
    );
  }
  if (candidate) {
    console.warn(
      "[config] Ignoring weak JWT_SECRET; using a per-process random secret.",
    );
  }
  return randomBytes(48).toString("base64url");
}

function resolveEmailProvider(): "log" | "http" {
  const raw = (process.env.EMAIL_PROVIDER ?? "").trim().toLowerCase();
  if (raw === "http") return "http";
  if (raw && raw !== "log") {
    console.warn("[config] Unknown EMAIL_PROVIDER; using the log transport.");
  }
  return "log";
}

function resolveEmailApiUrl(): string {
  const candidate = (process.env.EMAIL_API_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!candidate) return "";
  try {
    const url = new URL(candidate);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    ) {
      console.warn(
        "[config] Ignoring EMAIL_API_URL; it must be an http(s) URL without credentials.",
      );
      return "";
    }
    return candidate;
  } catch {
    console.warn("[config] Ignoring EMAIL_API_URL; it is not a valid URL.");
    return "";
  }
}

function resolveIntakeSecret(): string {
  const candidate = (process.env.WEBSITE_INTAKE_SECRET ?? "").trim();
  const weak =
    candidate.length < 32 ||
    WEAK_SECRET_MARKERS.some((marker) =>
      candidate.toLowerCase().includes(marker),
    );

  if (!weak) return candidate;

  if (isProduction) {
    throw new Error(
      "WEBSITE_INTAKE_SECRET must be set to a random value of at least 32 characters (openssl rand -base64 48)",
    );
  }
  if (candidate) {
    console.warn(
      "[config] Ignoring weak WEBSITE_INTAKE_SECRET; website intake is disabled.",
    );
  }
  return "";
}

export const config = {
  env: process.env.NODE_ENV ?? "development",
  isProduction,
  port: int(process.env.PORT, 4000),
  host: process.env.HOST ?? (isProduction ? "0.0.0.0" : "127.0.0.1"),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  databaseUrl: process.env.DATABASE_URL ?? "file:./dev.db",
  jwtSecret: resolveJwtSecret(),
  /** Key material for encrypting TOTP secrets; falls back to jwtSecret. */
  mfaEncryptionKey: (process.env.MFA_ENCRYPTION_KEY ?? "").trim(),
  /** Shared secret with the Meridian website; empty disables website SSO. */
  websiteJwtSecret: (process.env.WEBSITE_JWT_SECRET ?? "").trim(),
  jwtIssuer: "meridian-crm",
  accessTokenTtl: int(process.env.ACCESS_TOKEN_TTL, 900),
  refreshTokenTtl: int(process.env.REFRESH_TOKEN_TTL, 60 * 60 * 24 * 30),
  /** Explicit so a local HTTP deployment can keep cookies working; set 1 behind TLS. */
  cookieSecure:
    process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE === "1"
      : isProduction,
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  serveWeb: process.env.SERVE_WEB === "1",
  webDistPath: process.env.WEB_DIST_PATH ?? "../web/dist",
  refreshCookieName: "meridian_refresh",
  seedDemo: process.env.SEED_DEMO !== "0",
  /** Defaults to disabled in production; set ALLOW_PUBLIC_REGISTRATION=1 to open signup. */
  allowPublicRegistration:
    process.env.ALLOW_PUBLIC_REGISTRATION !== undefined
      ? process.env.ALLOW_PUBLIC_REGISTRATION === "1"
      : !isProduction,
  /**
   * Direct CRM email/password login is disabled unless explicitly enabled.
   * Production and demo staff enter through the website handoff only.
   */
  passwordLoginEnabled: process.env.ALLOW_PASSWORD_LOGIN === "1",
  webAppUrl: process.env.WEB_APP_URL ?? "http://localhost:5173",
  /**
   * Transactional email provider. "log" (default) records routing metadata
   * only and sends nothing; "http" posts JSON to EMAIL_API_URL with an
   * optional bearer EMAIL_API_KEY. Credentials and message bodies are never
   * logged.
   */
  emailProvider: resolveEmailProvider(),
  emailFrom: (
    process.env.EMAIL_FROM ?? "Meridian CRM <no-reply@meridianstudios.org>"
  ).trim(),
  emailApiUrl: resolveEmailApiUrl(),
  emailApiKey: (process.env.EMAIL_API_KEY ?? "").trim(),
  websiteIntakeSecret: resolveIntakeSecret(),
  websiteIntakeWorkspaceSlug:
    process.env.WEBSITE_INTAKE_WORKSPACE_SLUG ?? "meridian-studio",
  /** Website origin used by the Studio BFF and login handoff; empty disables both. */
  websiteStudioUrl: (process.env.WEBSITE_STUDIO_URL ?? "")
    .trim()
    .replace(/\/+$/, ""),
  /** Service token shared with the website; shorter values are treated as unconfigured. */
  websiteStudioToken: (() => {
    const candidate = (process.env.WEBSITE_STUDIO_TOKEN ?? "").trim();
    return candidate.length >= 32 ? candidate : "";
  })(),
  /** Public website origin used for "open website" links. */
  websitePublicUrl: (
    process.env.WEBSITE_PUBLIC_URL ?? "https://meridianstudios.org"
  )
    .trim()
    .replace(/\/+$/, ""),
  /** Private tenant-scoped attachment storage; never inside the public web root. */
  attachmentsDir:
    (process.env.ATTACHMENTS_DIR ?? "").trim() ||
    resolve(process.cwd(), "storage", "attachments"),
  attachmentMaxBytes: int(process.env.ATTACHMENT_MAX_BYTES, 10 * 1024 * 1024),
  attachmentUrlTtlSeconds: int(process.env.ATTACHMENT_URL_TTL_SECONDS, 300),
  /** Optional dedicated HMAC key; falls back to a key derived from JWT_SECRET. */
  attachmentSigningSecret: (process.env.ATTACHMENT_SIGNING_SECRET ?? "").trim(),
  /** Optional external scanner executable; configured failures fail closed. */
  attachmentAntivirusCommand: (process.env.ATTACHMENT_AV_COMMAND ?? "").trim(),
} as const;
