import { createReadStream, constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { idSchema, type Attachment } from "@meridian/contracts";
import type { Prisma } from "../generated/prisma/client";
import { config } from "../config.js";
import { authenticate, getAuth, requireRole } from "../lib/auth.js";
import { audit } from "../lib/audit.js";
import { prisma } from "../lib/db.js";
import { forbidden, notFound, parseOrThrow } from "../lib/http.js";
import {
  attachmentFilePath,
  attachmentInclude,
  contentDisposition,
  deleteAttachmentFile,
  readUploadedFile,
  storeAttachment,
  toAttachment,
  verifyAttachmentSignature,
} from "../lib/attachments.js";

const MAX_UPLOAD_BODY_BYTES = config.attachmentMaxBytes + 128 * 1024;

const idParamsSchema = z.object({ id: idSchema });
const attachmentParamsSchema = z.object({
  id: idSchema,
  attachmentId: idSchema,
});
const downloadQuerySchema = z.object({
  expires: z.coerce.number().int().nonnegative(),
  signature: z.string().regex(/^[0-9a-f]{64}$/i),
});

async function assertExpenseBelongsToWorkspace(
  workspaceId: string,
  expenseId: string,
): Promise<void> {
  const expense = await prisma.expense.findFirst({
    where: { id: expenseId, workspaceId },
    select: { id: true },
  });
  if (!expense) throw notFound("Expense");
}

async function assertJobBelongsToWorkspace(
  workspaceId: string,
  jobId: string,
): Promise<void> {
  const job = await prisma.job.findFirst({
    where: { id: jobId, workspaceId },
    select: { id: true },
  });
  if (!job) throw notFound("Job");
}

async function listAttachments(
  where: Prisma.AttachmentWhereInput,
): Promise<Attachment[]> {
  const rows = await prisma.attachment.findMany({
    where,
    include: attachmentInclude,
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toAttachment);
}

interface UploadTarget {
  workspaceId: string;
  uploadedById: string;
  expenseId?: string;
  jobId?: string;
}

async function createAttachment(
  request: FastifyRequest,
  reply: FastifyReply,
  target: UploadTarget,
): Promise<FastifyReply> {
  const upload = await readUploadedFile(request);
  const stored = await storeAttachment({
    workspaceId: target.workspaceId,
    upload,
  });

  const created = await prisma.attachment
    .create({
      data: {
        workspaceId: target.workspaceId,
        expenseId: target.expenseId ?? null,
        jobId: target.jobId ?? null,
        filename: stored.filename,
        storageKey: stored.storageKey,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        uploadedById: target.uploadedById,
      },
      include: attachmentInclude,
    })
    .catch(async (error: unknown) => {
      await deleteAttachmentFile(stored.storageKey);
      throw error;
    });

  await audit({
    workspaceId: target.workspaceId,
    actorId: target.uploadedById,
    action: "attachment.uploaded",
    entityType: "attachment",
    entityId: created.id,
    metadata: {
      entityType: target.expenseId ? "expense" : "job",
      entityId: target.expenseId ?? target.jobId ?? "",
      filename: created.filename,
      mimeType: created.mimeType,
      sizeBytes: created.sizeBytes,
    },
  });

  return reply.status(201).send(toAttachment(created));
}

interface DeleteTarget {
  workspaceId: string;
  actorId: string;
  expenseId?: string;
  jobId?: string;
}

async function removeAttachment(
  reply: FastifyReply,
  attachmentId: string,
  target: DeleteTarget,
): Promise<FastifyReply> {
  const where: Prisma.AttachmentWhereInput = {
    id: attachmentId,
    workspaceId: target.workspaceId,
  };
  if (target.expenseId) where.expenseId = target.expenseId;
  else if (target.jobId) where.jobId = target.jobId;

  const row = await prisma.attachment.findFirst({
    where,
    select: {
      id: true,
      storageKey: true,
      filename: true,
      expenseId: true,
      jobId: true,
    },
  });
  if (!row) throw notFound("Attachment");

  await prisma.attachment.delete({ where: { id: row.id } });
  await deleteAttachmentFile(row.storageKey);

  await audit({
    workspaceId: target.workspaceId,
    actorId: target.actorId,
    action: "attachment.deleted",
    entityType: "attachment",
    entityId: row.id,
    metadata: {
      entityType: row.expenseId ? "expense" : "job",
      entityId: row.expenseId ?? row.jobId ?? "",
      filename: row.filename,
    },
  });

  return reply.status(204).send();
}

export async function attachmentsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/finance/expenses/:id/attachments",
    {
      preHandler: authenticate,
      schema: {
        tags: ["attachments"],
        summary: "List receipts and attachments on an expense",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const { id } = parseOrThrow(idParamsSchema, request.params);
      await assertExpenseBelongsToWorkspace(auth.workspaceId, id);
      return listAttachments({ workspaceId: auth.workspaceId, expenseId: id });
    },
  );

  app.post(
    "/finance/expenses/:id/attachments",
    {
      preHandler: authenticate,
      bodyLimit: MAX_UPLOAD_BODY_BYTES,
      schema: {
        tags: ["attachments"],
        summary: "Upload a receipt or attachment for an expense",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      await requireRole(request, "ADMIN");
      const { id } = parseOrThrow(idParamsSchema, request.params);
      await assertExpenseBelongsToWorkspace(auth.workspaceId, id);
      return createAttachment(request, reply, {
        workspaceId: auth.workspaceId,
        uploadedById: auth.userId,
        expenseId: id,
      });
    },
  );

  app.delete(
    "/finance/expenses/:id/attachments/:attachmentId",
    {
      preHandler: authenticate,
      schema: {
        tags: ["attachments"],
        summary: "Delete a receipt or attachment from an expense",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      await requireRole(request, "ADMIN");
      const { id, attachmentId } = parseOrThrow(
        attachmentParamsSchema,
        request.params,
      );
      await assertExpenseBelongsToWorkspace(auth.workspaceId, id);
      return removeAttachment(reply, attachmentId, {
        workspaceId: auth.workspaceId,
        actorId: auth.userId,
        expenseId: id,
      });
    },
  );

  app.get(
    "/jobs/:id/attachments",
    {
      preHandler: authenticate,
      schema: {
        tags: ["attachments"],
        summary: "List attachments on a job",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const { id } = parseOrThrow(idParamsSchema, request.params);
      await assertJobBelongsToWorkspace(auth.workspaceId, id);
      return listAttachments({ workspaceId: auth.workspaceId, jobId: id });
    },
  );

  app.post(
    "/jobs/:id/attachments",
    {
      preHandler: authenticate,
      bodyLimit: MAX_UPLOAD_BODY_BYTES,
      schema: {
        tags: ["attachments"],
        summary: "Upload an attachment for a job",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const { id } = parseOrThrow(idParamsSchema, request.params);
      await assertJobBelongsToWorkspace(auth.workspaceId, id);
      return createAttachment(request, reply, {
        workspaceId: auth.workspaceId,
        uploadedById: auth.userId,
        jobId: id,
      });
    },
  );

  app.delete(
    "/jobs/:id/attachments/:attachmentId",
    {
      preHandler: authenticate,
      schema: {
        tags: ["attachments"],
        summary: "Delete an attachment from a job",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      await requireRole(request, "ADMIN");
      const { id, attachmentId } = parseOrThrow(
        attachmentParamsSchema,
        request.params,
      );
      await assertJobBelongsToWorkspace(auth.workspaceId, id);
      return removeAttachment(reply, attachmentId, {
        workspaceId: auth.workspaceId,
        actorId: auth.userId,
        jobId: id,
      });
    },
  );

  app.get(
    "/attachments/:id/download",
    {
      schema: {
        tags: ["attachments"],
        summary: "Download an attachment using a signed expiring URL",
      },
    },
    async (request, reply) => {
      const { id } = parseOrThrow(idParamsSchema, request.params);
      const query = downloadQuerySchema.safeParse(request.query);
      if (!query.success) {
        throw forbidden("This download link is invalid or has expired");
      }

      const row = await prisma.attachment.findUnique({
        where: { id },
        include: attachmentInclude,
      });
      if (!row) throw notFound("Attachment");

      if (request.headers.authorization) {
        await authenticate(request);
        const auth = getAuth(request);
        if (auth.workspaceId !== row.workspaceId) {
          throw notFound("Attachment");
        }
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      if (
        query.data.expires <= nowSeconds ||
        !verifyAttachmentSignature(
          row.workspaceId,
          row.id,
          query.data.expires,
          query.data.signature,
        )
      ) {
        throw forbidden("This download link is invalid or has expired");
      }

      const filePath = attachmentFilePath(row.storageKey);
      try {
        await access(filePath, fsConstants.R_OK);
      } catch {
        throw notFound("Attachment");
      }

      return reply
        .header("Content-Type", row.mimeType)
        .header("Content-Disposition", contentDisposition(row.filename))
        .header("Content-Length", String(row.sizeBytes))
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "sandbox")
        .header("Cache-Control", "private, no-store")
        .send(createReadStream(filePath));
    },
  );
}
