import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { prisma } from "../lib/db.js";
import {
  createTestApp,
  registerAccount,
  resetDatabase,
  type TestAccount,
} from "../test/helpers.js";

const WEBHOOK_SECRET = "whsec_test_secret";

let app: FastifyInstance;
let account: TestAccount;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase();
  account = await registerAccount(app);
  delete process.env.STRIPE_WEBHOOK_SECRET;
});

function signatureFor(rawBody: string, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${v1}`;
}

async function seedInvoice(amount: number): Promise<string> {
  const company = await prisma.company.create({
    data: { workspaceId: account.workspaceId, name: "Cedar & Co" },
  });
  const invoice = await prisma.invoice.create({
    data: {
      workspaceId: account.workspaceId,
      number: `INV-${Math.floor(Math.random() * 100000)}`,
      title: "Filter replacement",
      status: "SENT",
      customerId: company.id,
      amount,
      issuedAt: new Date(),
    },
  });
  return invoice.id;
}

function paidEvent(invoiceId: string, amountTotal: number, id = "evt_paid") {
  return JSON.stringify({
    id,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        payment_status: "paid",
        amount_total: amountTotal,
        metadata: { invoiceId },
      },
    },
  });
}

async function postWebhook(raw: string, signature: string | undefined) {
  return app.inject({
    method: "POST",
    url: "/api/v1/stripe/webhook",
    headers: {
      "content-type": "application/json",
      ...(signature ? { "stripe-signature": signature } : {}),
    },
    payload: raw,
  });
}

describe("stripe webhook", () => {
  it("rejects unsigned deliveries", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const invoiceId = await seedInvoice(24000);
    const response = await postWebhook(paidEvent(invoiceId, 24000), undefined);
    expect(response.statusCode).toBe(400);
    const untouched = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
    expect(untouched.amountPaid).toBe(0);
  });

  it("rejects tampered signatures", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const invoiceId = await seedInvoice(24000);
    const raw = paidEvent(invoiceId, 24000);
    const response = await postWebhook(
      raw,
      signatureFor(raw).replace(/v1=..*/, "v1=deadbeef"),
    );
    expect(response.statusCode).toBe(400);
  });

  it("marks fully paid invoices PAID through the ledger", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const invoiceId = await seedInvoice(24000);
    const raw = paidEvent(invoiceId, 24000);
    const response = await postWebhook(raw, signatureFor(raw));
    expect(response.statusCode).toBe(200);

    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
    expect(invoice.status).toBe("PAID");
    expect(invoice.amountPaid).toBe(24000);
    expect(invoice.paidAt).not.toBeNull();
    const payments = await prisma.payment.count({
      where: { invoiceId, recordedById: null },
    });
    expect(payments).toBe(1);
  });

  it("ignores duplicate deliveries without touching money twice", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const invoiceId = await seedInvoice(24000);
    const raw = paidEvent(invoiceId, 24000, "evt_repeat");
    const first = await postWebhook(raw, signatureFor(raw));
    const second = await postWebhook(raw, signatureFor(raw));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);

    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
    expect(invoice.amountPaid).toBe(24000);
    expect(await prisma.payment.count({ where: { invoiceId } })).toBe(1);
  });

  it("books partial payments as PARTIAL", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const invoiceId = await seedInvoice(50000);
    const raw = paidEvent(invoiceId, 20000, "evt_partial");
    const response = await postWebhook(raw, signatureFor(raw));
    expect(response.statusCode).toBe(200);
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
    expect(invoice.status).toBe("PARTIAL");
    expect(invoice.amountPaid).toBe(20000);
    expect(invoice.paidAt).toBeNull();
  });

  it("caps settlement at the billed amount", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const invoiceId = await seedInvoice(24000);
    const raw = paidEvent(invoiceId, 99999, "evt_overpay");
    const response = await postWebhook(raw, signatureFor(raw));
    expect(response.statusCode).toBe(200);
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
    expect(invoice.amountPaid).toBe(24000);
    expect(invoice.status).toBe("PAID");
  });

  it("reports unavailable while the signing secret is missing", async () => {
    const invoiceId = await seedInvoice(24000);
    const raw = paidEvent(invoiceId, 24000);
    const response = await postWebhook(raw, signatureFor(raw));
    expect(response.statusCode).toBe(503);
  });
});
