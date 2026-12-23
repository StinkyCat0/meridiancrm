import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Attachment } from "@meridian/contracts";
import { prisma } from "../lib/db.js";
import { signAttachmentDownload } from "../lib/attachments.js";
import {
  authHeaders,
  createTestApp,
  registerAccount,
  resetDatabase,
  type TestAccount,
} from "../test/helpers.js";

let app: FastifyInstance;
let owner: TestAccount;
let storageDir: string;
const originalEnv = {
  attachmentsDir: process.env.ATTACHMENTS_DIR,
  maxBytes: process.env.ATTACHMENT_MAX_BYTES,
  antivirus: process.env.ATTACHMENT_AV_COMMAND,
  ttl: process.env.ATTACHMENT_URL_TTL_SECONDS,
};

beforeAll(async () => {
  storageDir = mkdtempSync(join(tmpdir(), "meridian-attachments-"));
  process.env.ATTACHMENTS_DIR = storageDir;
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  rmSync(storageDir, { recursive: true, force: true });
  restoreEnv("ATTACHMENTS_DIR", originalEnv.attachmentsDir);
  restoreEnv("ATTACHMENT_MAX_BYTES", originalEnv.maxBytes);
  restoreEnv("ATTACHMENT_AV_COMMAND", originalEnv.antivirus);
  restoreEnv("ATTACHMENT_URL_TTL_SECONDS", originalEnv.ttl);
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function clearStorage(): void {
  for (const entry of readdirSync(storageDir)) {
    rmSync(join(storageDir, entry), { recursive: true, force: true });
  }
}

function storedFileCount(dir = storageDir): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      count += storedFileCount(join(dir, entry.name));
    } else {
      count += 1;
    }
  }
  return count;
}

beforeEach(async () => {
  await resetDatabase();
  delete process.env.ATTACHMENT_MAX_BYTES;
  delete process.env.ATTACHMENT_AV_COMMAND;
  delete process.env.ATTACHMENT_URL_TTL_SECONDS;
  clearStorage();
  owner = await registerAccount(app);
});

function as(target: TestAccount = owner) {
  return authHeaders(target);
}

const PDF_BYTES = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n",
  "latin1",
);
const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000d", "hex");

async function createCustomer(target: TestAccount, name = "Cedar & Co") {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/companies",
    headers: as(target),
    payload: {
      name,
      customerType: "RESIDENTIAL",
      email: `${name.toLowerCase().replace(/[^a-z]+/g, "-")}@example.com`,
      phone: "503-555-0100",
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; name: string };
}

async function createLocation(target: TestAccount, customerId: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/locations",
    headers: as(target),
    payload: {
      customerId,
      label: "Main",
      line1: "412 Alder Street",
      city: "Portland",
      state: "OR",
      postalCode: "97205",
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string };
}

async function createJob(target: TestAccount) {
  const customer = await createCustomer(target);
  const location = await createLocation(target, customer.id);
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/jobs",
    headers: as(target),
    payload: {
      title: "Window clean",
      status: "COMPLETED",
      priority: "NORMAL",
      durationMinutes: 90,
      customerId: customer.id,
      locationId: location.id,
      assigneeId: target.userId,
      lineItems: [],
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; number: string };
}

async function createExpense(
  target: TestAccount,
  payload: Record<string, unknown> = {},
) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/finance/expenses",
    headers: as(target),
    payload: {
      category: "SUPPLIES",
      description: "Microfiber towels",
      amount: 1500,
      ...payload,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as { id: string; receiptUrl: string | null };
}

function multipart(
  bytes: Buffer,
  filename = "receipt.pdf",
  mimeType = "application/pdf",
) {
  const boundary = `----meridian-${randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    payload: Buffer.concat([head, bytes, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function upload(
  target: TestAccount,
  path: string,
  bytes: Buffer,
  options: { filename?: string; mimeType?: string } = {},
) {
  const body = multipart(bytes, options.filename, options.mimeType);
  return app.inject({
    method: "POST",
    url: `/api/v1${path}`,
    headers: { ...as(target), "content-type": body.contentType },
    payload: body.payload,
  });
}

function tamperSignature(url: string): string {
  const parsed = new URL(url, "http://localhost");
  const signature = parsed.searchParams.get("signature") ?? "";
  const first = signature[0] === "a" ? "b" : "a";
  parsed.searchParams.set("signature", `${first}${signature.slice(1)}`);
  return `${parsed.pathname}${parsed.search}`;
}

describe("attachment uploads, downloads and deletion", () => {
  it("uploads, lists, downloads and deletes an expense receipt", async () => {
    const expense = await createExpense(owner, {
      receiptUrl: "https://example.com/legacy-receipt.pdf",
    });

    const uploaded = await upload(
      owner,
      `/finance/expenses/${expense.id}/attachments`,
      PDF_BYTES,
      { filename: "receipt.pdf" },
    );
    expect(uploaded.statusCode).toBe(201);
    const created = uploaded.json() as Attachment;
    expect(created.entityType).toBe("EXPENSE");
    expect(created.entityId).toBe(expense.id);
    expect(created.filename).toBe("receipt.pdf");
    expect(created.mimeType).toBe("application/pdf");
    expect(created.sizeBytes).toBe(PDF_BYTES.length);
    expect(created.uploadedBy?.id).toBe(owner.userId);
    expect(created.downloadUrl).toContain(
      `/api/v1/attachments/${created.id}/download?`,
    );
    expect(created.downloadExpiresAt).toBeTruthy();

    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/finance/expenses/${expense.id}/attachments`,
      headers: as(owner),
    });
    expect(listed.statusCode).toBe(200);
    const rows = listed.json() as Attachment[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(created.id);

    const download = await app.inject({
      method: "GET",
      url: created.downloadUrl,
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-type"]).toContain("application/pdf");
    expect(download.headers["content-disposition"]).toContain("attachment;");
    expect(download.headers["content-disposition"]).toContain("receipt.pdf");
    expect(download.headers["x-content-type-options"]).toBe("nosniff");
    expect(download.headers["cache-control"]).toBe("private, no-store");
    expect(download.body).toBe(PDF_BYTES.toString("latin1"));

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/finance/expenses/${expense.id}/attachments/${created.id}`,
      headers: as(owner),
    });
    expect(removed.statusCode).toBe(204);

    const afterDelete = await app.inject({
      method: "GET",
      url: `/api/v1/finance/expenses/${expense.id}/attachments`,
      headers: as(owner),
    });
    expect(afterDelete.json() as Attachment[]).toHaveLength(0);

    const gone = await app.inject({
      method: "GET",
      url: created.downloadUrl,
    });
    expect(gone.statusCode).toBe(404);
    expect(storedFileCount()).toBe(0);
  });

  it("uploads and lists job attachments and cleans files when the job is deleted", async () => {
    const job = await createJob(owner);
    const uploaded = await upload(
      owner,
      `/jobs/${job.id}/attachments`,
      PNG_BYTES,
      { filename: "before.png", mimeType: "image/png" },
    );
    expect(uploaded.statusCode).toBe(201);
    const attachment = uploaded.json() as Attachment;
    expect(attachment.entityType).toBe("JOB");
    expect(attachment.entityId).toBe(job.id);
    expect(attachment.mimeType).toBe("image/png");

    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/jobs/${job.id}/attachments`,
      headers: as(owner),
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as Attachment[]).map((row) => row.id)).toEqual([
      attachment.id,
    ]);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/jobs/${job.id}`,
      headers: as(owner),
    });
    expect(deleted.statusCode).toBe(204);

    const download = await app.inject({
      method: "GET",
      url: attachment.downloadUrl,
    });
    expect(download.statusCode).toBe(404);
    expect(storedFileCount()).toBe(0);
  });

  it("cleans expense attachment files when the expense is deleted", async () => {
    const expense = await createExpense(owner);
    const uploaded = await upload(
      owner,
      `/finance/expenses/${expense.id}/attachments`,
      PDF_BYTES,
    );
    expect(uploaded.statusCode).toBe(201);
    const attachment = uploaded.json() as Attachment;

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/finance/expenses/${expense.id}`,
      headers: as(owner),
    });
    expect(deleted.statusCode).toBe(204);

    const download = await app.inject({
      method: "GET",
      url: attachment.downloadUrl,
    });
    expect(download.statusCode).toBe(404);
    expect(storedFileCount()).toBe(0);
  });
});

describe("attachment validation and antivirus", () => {
  it("rejects mismatched, unsupported, executable and EICAR content", async () => {
    const expense = await createExpense(owner);
    const path = `/finance/expenses/${expense.id}/attachments`;

    const mismatch = await upload(owner, path, PDF_BYTES, {
      filename: "fake.png",
      mimeType: "image/png",
    });
    expect(mismatch.statusCode).toBe(400);

    const unsupported = await upload(owner, path, Buffer.from("hello"), {
      filename: "note.txt",
      mimeType: "text/plain",
    });
    expect(unsupported.statusCode).toBe(400);

    const executable = await upload(
      owner,
      path,
      Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]),
      { filename: "tool.exe", mimeType: "application/octet-stream" },
    );
    expect(executable.statusCode).toBe(400);
    expect(executable.body).toMatch(/executable/i);

    const eicar = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.from("EICAR-STANDARD-ANTIVIRUS-TEST-FILE"),
      Buffer.from("\n%%EOF\n"),
    ]);
    const virus = await upload(owner, path, eicar, {
      filename: "infected.pdf",
      mimeType: "application/pdf",
    });
    expect(virus.statusCode).toBe(400);
    expect(virus.body).toMatch(/antivirus|virus/i);

    const empty = await upload(owner, path, Buffer.alloc(0));
    expect(empty.statusCode).toBe(400);

    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/finance/expenses/${expense.id}/attachments`,
      headers: as(owner),
    });
    expect(listed.json() as Attachment[]).toHaveLength(0);
    expect(storedFileCount()).toBe(0);
  });

  it("enforces the configured file size limit", async () => {
    const expense = await createExpense(owner);
    process.env.ATTACHMENT_MAX_BYTES = "256";
    try {
      const oversized = Buffer.concat([
        Buffer.from("%PDF-1.4\n"),
        Buffer.alloc(512, 0x20),
      ]);
      const response = await upload(
        owner,
        `/finance/expenses/${expense.id}/attachments`,
        oversized,
      );
      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        error: { code: "PAYLOAD_TOO_LARGE" },
      });
    } finally {
      delete process.env.ATTACHMENT_MAX_BYTES;
    }
    expect(storedFileCount()).toBe(0);
  });

  it("fails closed when an antivirus command is configured but unavailable", async () => {
    const expense = await createExpense(owner);
    process.env.ATTACHMENT_AV_COMMAND = "/nonexistent/meridian-av-scanner";
    try {
      const response = await upload(
        owner,
        `/finance/expenses/${expense.id}/attachments`,
        PDF_BYTES,
      );
      expect(response.statusCode).toBe(503);
    } finally {
      delete process.env.ATTACHMENT_AV_COMMAND;
    }
    expect(storedFileCount()).toBe(0);
  });
});

describe("signed attachment access and tenant isolation", () => {
  it("rejects tampered and expired download signatures", async () => {
    const expense = await createExpense(owner);
    const uploaded = await upload(
      owner,
      `/finance/expenses/${expense.id}/attachments`,
      PDF_BYTES,
    );
    expect(uploaded.statusCode).toBe(201);
    const attachment = uploaded.json() as Attachment;

    const tampered = await app.inject({
      method: "GET",
      url: tamperSignature(attachment.downloadUrl),
    });
    expect(tampered.statusCode).toBe(403);

    const expires = Math.floor(Date.now() / 1000) - 60;
    const signature = signAttachmentDownload(
      owner.workspaceId,
      attachment.id,
      expires,
    );
    const expired = await app.inject({
      method: "GET",
      url: `/api/v1/attachments/${attachment.id}/download?expires=${expires}&signature=${signature}`,
    });
    expect(expired.statusCode).toBe(403);

    const missing = await app.inject({
      method: "GET",
      url: `/api/v1/attachments/missing-attachment/download?expires=${expires}&signature=${signature}`,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("isolates attachment lists, uploads, deletes and downloads by workspace", async () => {
    const stranger = await registerAccount(app, {
      name: "Other Owner",
      workspaceName: "Other Workspace",
    });
    const expense = await createExpense(owner);
    const job = await createJob(owner);
    const uploaded = await upload(
      owner,
      `/finance/expenses/${expense.id}/attachments`,
      PDF_BYTES,
    );
    expect(uploaded.statusCode).toBe(201);
    const attachment = uploaded.json() as Attachment;

    const foreignList = await app.inject({
      method: "GET",
      url: `/api/v1/finance/expenses/${expense.id}/attachments`,
      headers: as(stranger),
    });
    expect(foreignList.statusCode).toBe(404);

    const foreignJobList = await app.inject({
      method: "GET",
      url: `/api/v1/jobs/${job.id}/attachments`,
      headers: as(stranger),
    });
    expect(foreignJobList.statusCode).toBe(404);

    const foreignUpload = await upload(
      stranger,
      `/finance/expenses/${expense.id}/attachments`,
      PDF_BYTES,
    );
    expect(foreignUpload.statusCode).toBe(404);

    const foreignDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/finance/expenses/${expense.id}/attachments/${attachment.id}`,
      headers: as(stranger),
    });
    expect(foreignDelete.statusCode).toBe(404);

    const foreignAuthDownload = await app.inject({
      method: "GET",
      url: attachment.downloadUrl,
      headers: as(stranger),
    });
    expect(foreignAuthDownload.statusCode).toBe(404);

    const foreignExpires = Math.floor(Date.now() / 1000) + 60;
    const foreignSignature = signAttachmentDownload(
      stranger.workspaceId,
      attachment.id,
      foreignExpires,
    );
    const foreignSigned = await app.inject({
      method: "GET",
      url: `/api/v1/attachments/${attachment.id}/download?expires=${foreignExpires}&signature=${foreignSignature}`,
    });
    expect(foreignSigned.statusCode).toBe(403);

    const ownerDownload = await app.inject({
      method: "GET",
      url: attachment.downloadUrl,
    });
    expect(ownerDownload.statusCode).toBe(200);
  });
});

describe("legacy expense receipt URLs", () => {
  it("preserves receiptUrl across uploads and updates", async () => {
    const expense = await createExpense(owner, {
      receiptUrl: "https://example.com/receipt.png",
    });
    expect(expense.receiptUrl).toBe("https://example.com/receipt.png");

    const uploaded = await upload(
      owner,
      `/finance/expenses/${expense.id}/attachments`,
      PDF_BYTES,
    );
    expect(uploaded.statusCode).toBe(201);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/v1/finance/expenses?pageSize=50",
      headers: as(owner),
    });
    expect(listResponse.statusCode).toBe(200);
    const listBody = listResponse.json() as {
      data: Array<{ id: string; receiptUrl: string | null }>;
    };
    const rows = listBody.data;
    expect(rows.find((row) => row.id === expense.id)?.receiptUrl).toBe(
      "https://example.com/receipt.png",
    );

    const patchedDescription = await app.inject({
      method: "PATCH",
      url: `/api/v1/finance/expenses/${expense.id}`,
      headers: as(owner),
      payload: { description: "Updated description" },
    });
    expect(patchedDescription.statusCode).toBe(200);
    const patched = patchedDescription.json() as { receiptUrl: string | null };
    expect(patched.receiptUrl).toBe("https://example.com/receipt.png");

    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/v1/finance/expenses/${expense.id}`,
      headers: as(owner),
      payload: { receiptUrl: null },
    });
    expect(cleared.statusCode).toBe(200);
    const clearedBody = cleared.json() as { receiptUrl: string | null };
    expect(clearedBody.receiptUrl).toBeNull();

    const invalid = await app.inject({
      method: "PATCH",
      url: `/api/v1/finance/expenses/${expense.id}`,
      headers: as(owner),
      payload: { receiptUrl: "javascript:alert(1)" },
    });
    expect(invalid.statusCode).toBe(400);
  });
});
