import { config } from "../config.js";

/** Safe failure reasons; provider credentials and response bodies never leak. */
export type EmailDeliveryFailureReason =
  "unconfigured" | "unavailable" | "upstream";

const MESSAGES: Record<EmailDeliveryFailureReason, string> = {
  unconfigured: "Transactional email is not configured",
  unavailable: "The email provider is unavailable",
  upstream: "The email provider returned an error",
};

export class EmailDeliveryError extends Error {
  readonly reason: EmailDeliveryFailureReason;
  readonly status: number | null;

  constructor(
    reason: EmailDeliveryFailureReason,
    status: number | null = null,
  ) {
    super(MESSAGES[reason]);
    this.name = "EmailDeliveryError";
    this.reason = reason;
    this.status = status;
  }
}

export interface TransactionalEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
  tag?: string;
}

export interface EmailDeliveryResult {
  provider: "log" | "http";
  id: string | null;
  delivered: true;
}

export interface EmailTransportStatus {
  provider: "log" | "http";
  configured: boolean;
}

/**
 * Safe operational status for health checks and runbooks. Never includes the
 * API URL, bearer key, recipient, or message contents.
 */
export function emailTransportStatus(): EmailTransportStatus {
  return {
    provider: config.emailProvider,
    configured: config.emailProvider === "http" && config.emailApiUrl !== "",
  };
}

const EMAIL_TIMEOUT_MS = 5_000;

function parseProviderId(text: string): string | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "id" in parsed) {
      const id = parsed.id;
      if (typeof id === "string" || typeof id === "number") return String(id);
    }
  } catch {
    // Some gateways return an empty or non-JSON 2xx body after accepting mail.
  }
  return null;
}

/**
 * Provider-agnostic transactional email boundary.
 *
 * The default log transport records recipient, subject, and tag only; it never
 * logs message bodies, links, reset tokens, or provider credentials. Set
 * EMAIL_PROVIDER=http with EMAIL_API_URL (and optional EMAIL_API_KEY) to
 * deliver through any JSON email gateway.
 */
export async function sendEmail(
  email: TransactionalEmail,
): Promise<EmailDeliveryResult> {
  if (config.emailProvider === "log") {
    console.info("[email] delivery", {
      provider: "log",
      to: email.to,
      subject: email.subject,
      tag: email.tag ?? null,
    });
    return { provider: "log", id: null, delivered: true };
  }

  if (!config.emailApiUrl) throw new EmailDeliveryError("unconfigured");

  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  if (config.emailApiKey) {
    headers.authorization = `Bearer ${config.emailApiKey}`;
  }

  let response: Response;
  try {
    response = await fetch(config.emailApiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: config.emailFrom,
        to: email.to,
        subject: email.subject,
        text: email.text,
        ...(email.html ? { html: email.html } : {}),
        ...(email.tag ? { tag: email.tag } : {}),
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
  } catch {
    throw new EmailDeliveryError("unavailable");
  }

  if (!response.ok) {
    throw new EmailDeliveryError("upstream", response.status);
  }

  let body = "";
  try {
    body = await response.text();
  } catch {
    body = "";
  }
  const result: EmailDeliveryResult = {
    provider: "http",
    id: parseProviderId(body),
    delivered: true,
  };
  console.info("[email] delivery", {
    provider: result.provider,
    id: result.id,
    tag: email.tag ?? null,
  });
  return result;
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export interface InviteEmailInput {
  to: string;
  workspaceName: string;
  inviterName: string;
  role: string;
  inviteUrl: string;
  expiresAt: Date;
}

export async function sendInviteEmail(
  input: InviteEmailInput,
): Promise<EmailDeliveryResult> {
  const inviter = input.inviterName.trim() || "A workspace admin";
  const expiresOn = input.expiresAt.toUTCString();
  const subject = `You're invited to ${input.workspaceName} on Meridian CRM`;
  const text = [
    "Hi,",
    "",
    `${inviter} invited you to join ${input.workspaceName} on Meridian CRM as ${input.role}.`,
    "",
    "Accept the invitation using this single-use link:",
    input.inviteUrl,
    "",
    `This link expires on ${expiresOn}.`,
    "",
    "If you were not expecting this invitation, you can ignore this email.",
  ].join("\n");
  const html = [
    "<p>Hi,</p>",
    `<p>${escapeHtml(inviter)} invited you to join <strong>${escapeHtml(
      input.workspaceName,
    )}</strong> on Meridian CRM as ${escapeHtml(input.role)}.</p>`,
    `<p><a href="${escapeHtml(input.inviteUrl)}">Accept the invitation</a></p>`,
    `<p>This single-use link expires on ${escapeHtml(expiresOn)}.</p>`,
    "<p>If you were not expecting this invitation, you can ignore this email.</p>",
  ].join("");
  return sendEmail({
    to: input.to,
    subject,
    text,
    html,
    tag: "workspace-invite",
  });
}

export interface PasswordResetEmailInput {
  to: string;
  name: string;
  resetUrl: string;
  expiresInMinutes: number;
}

export async function sendPasswordResetEmail(
  input: PasswordResetEmailInput,
): Promise<EmailDeliveryResult> {
  const name = input.name.trim() || "there";
  const subject = "Reset your Meridian CRM password";
  const text = [
    `Hi ${name},`,
    "",
    "We received a request to reset your Meridian CRM password.",
    "",
    `Use this single-use link within ${input.expiresInMinutes} minutes:`,
    input.resetUrl,
    "",
    "If you did not request this, you can ignore this email. Your password will not change.",
  ].join("\n");
  const html = [
    `<p>Hi ${escapeHtml(name)},</p>`,
    "<p>We received a request to reset your Meridian CRM password.</p>",
    `<p>Use this single-use link within ${input.expiresInMinutes} minutes: ` +
      `<a href="${escapeHtml(input.resetUrl)}">Reset your password</a></p>`,
    "<p>If you did not request this, you can ignore this email. Your password will not change.</p>",
  ].join("");
  return sendEmail({
    to: input.to,
    subject,
    text,
    html,
    tag: "password-reset",
  });
}
