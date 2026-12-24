import type { FastifyInstance } from "fastify";
import { deriveInvoiceStatus, type InvoiceStatus } from "@meridian/contracts";
import { prisma } from "../lib/db.js";
import { badRequest, serviceUnavailable } from "../lib/http.js";
import { recordPaymentDelta } from "./invoices.js";
import {
  stripeWebhookSecret,
  verifyStripeSignature,
  type StripeCheckoutSession,
  type StripeEvent,
} from "../lib/stripe.js";

/**
 * Settles a completed checkout session onto its invoice. Money only ever moves
 * through the Payment ledger here, driven by the verified Stripe event — never
 * by client state.
 */
async function settleCompletedSession(
  session: StripeCheckoutSession,
): Promise<void> {
  const invoiceId = session.metadata?.invoiceId;
  if (!invoiceId) return;
  if (session.payment_status !== "paid") return;

  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) return;

  const total = session.amount_total ?? 0;
  // Never book more than the invoice bills; overpayments stay unrecorded here
  // so reporting matches what was actually invoiced.
  const settled = Math.min(total, invoice.amount);
  const delta = settled - invoice.amountPaid;
  // Replays and fully settled invoices land here with delta <= 0 and change
  // nothing further.
  if (delta <= 0) return;

  const amountPaid = invoice.amountPaid + delta;
  const status = deriveInvoiceStatus(
    invoice.amount,
    amountPaid,
    invoice.status as InvoiceStatus,
  );

  await prisma.$transaction(async (tx) => {
    await recordPaymentDelta(tx, {
      workspaceId: invoice.workspaceId,
      invoiceId: invoice.id,
      delta,
      actorId: null,
      method: "CARD",
      reference: session.id,
    });
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        amountPaid,
        status,
        paidAt: status === "PAID" ? (invoice.paidAt ?? new Date()) : null,
        issuedAt: invoice.issuedAt ?? new Date(),
      },
    });
  });
}

export async function stripeWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Signature verification needs the exact request bytes, so this encapsulated
  // context keeps JSON bodies raw instead of pre-parsed objects.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.post("/webhook", async (request, reply) => {
    const secret = stripeWebhookSecret();
    if (!secret) {
      throw serviceUnavailable("Stripe webhooks are not configured");
    }
    const raw = request.body as Buffer;
    const header = request.headers["stripe-signature"];
    const signature = Array.isArray(header) ? header[0] : header;
    if (!verifyStripeSignature(raw, signature, secret)) {
      throw badRequest("Invalid webhook signature");
    }

    let event: StripeEvent;
    try {
      event = JSON.parse(raw.toString("utf8")) as StripeEvent;
    } catch {
      throw badRequest("Unparseable webhook payload");
    }
    if (!event.id || !event.type) {
      throw badRequest("Malformed webhook event");
    }

    if (event.type === "checkout.session.completed") {
      await settleCompletedSession(event.data.object);
    }

    // Recorded after processing: replays re-settle to a zero delta first, then
    // hit the unique primary key and stop without touching money twice.
    await prisma.webhookEvent
      .create({ data: { id: event.id, type: event.type } })
      .catch((error: unknown) => {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? String(error.code)
            : "";
        if (code !== "P2002") throw error;
      });

    return reply.send({ received: true });
  });
}
