import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError, serviceUnavailable } from "./http.js";

const STRIPE_API = "https://api.stripe.com/v1";
const SIGNATURE_TOLERANCE_SECONDS = 300;

export interface StripeCheckoutSession {
  id: string;
  payment_status?: string;
  amount_total?: number;
  metadata?: Record<string, string>;
}

export interface StripeEvent {
  id: string;
  type: string;
  data: { object: StripeCheckoutSession };
}

export function stripeSecretKey(): string | undefined {
  return process.env.STRIPE_SECRET_KEY?.trim() || undefined;
}

export function stripeWebhookSecret(): string | undefined {
  return process.env.STRIPE_WEBHOOK_SECRET?.trim() || undefined;
}

/**
 * Creates a per-invoice hosted payment link over Stripe's form-encoded REST
 * API. Raw fetch keeps the dependency surface at zero; secrets never leave
 * server-side env.
 */
export async function createPaymentLink(input: {
  amountCents: number;
  currency: string;
  name: string;
  description?: string;
  invoiceId: string;
}): Promise<{ id: string; url: string }> {
  const secret = stripeSecretKey();
  if (!secret) {
    throw serviceUnavailable(
      "Payments are not configured: add STRIPE_SECRET_KEY to the CRM server env.",
    );
  }
  const body = new URLSearchParams();
  body.set("line_items[0][quantity]", "1");
  body.set("line_items[0][price_data][currency]", input.currency.toLowerCase());
  body.set("line_items[0][price_data][unit_amount]", String(input.amountCents));
  body.set("line_items[0][price_data][product_data][name]", input.name);
  if (input.description) {
    body.set(
      "line_items[0][price_data][product_data][description]",
      input.description,
    );
  }
  body.set("metadata[invoiceId]", input.invoiceId);

  const response = await fetch(`${STRIPE_API}/payment_links`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const json = (await response.json().catch(() => null)) as {
    id?: string;
    url?: string;
    error?: { message?: string };
  } | null;
  if (!response.ok || !json?.id || !json?.url) {
    throw new AppError(
      502,
      "STRIPE_UPSTREAM_ERROR",
      json?.error?.message ??
        `Stripe rejected the payment link (HTTP ${response.status}).`,
    );
  }
  return { id: json.id, url: json.url };
}

/**
 * Verifies a Stripe-Signature header (t=…,v1=…) against the exact raw body
 * bytes. Accepts only signatures whose timestamp falls inside the tolerance
 * window and compares with a constant-time equality check.
 */
export function verifyStripeSignature(
  rawBody: Buffer | string,
  header: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const timestamps: string[] = [];
  const signatures: string[] = [];
  for (const piece of header.split(",")) {
    const [key, value] = piece.trim().split("=");
    if (key === "t" && value) timestamps.push(value);
    if (key === "v1" && value) signatures.push(value);
  }
  if (timestamps.length === 0 || signatures.length === 0) return false;
  for (const timestamp of timestamps) {
    const age = Math.abs(nowSeconds - Number(timestamp));
    if (!Number.isFinite(age) || age > SIGNATURE_TOLERANCE_SECONDS) continue;
    const candidate = createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");
    for (const signature of signatures) {
      if (signature.length !== candidate.length) continue;
      if (timingSafeEqual(Buffer.from(signature), Buffer.from(candidate))) {
        return true;
      }
    }
  }
  return false;
}
