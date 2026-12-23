import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Prisma } from "../generated/prisma/client";
import {
  ERROR_CODES,
  websiteAccountProvisionSchema,
  websiteIntakeSchema,
  type WebsiteAccountProvisionResponse,
  type WebsiteIntakeResponse,
} from "@meridian/contracts";
import { config } from "../config.js";
import { hashPassword } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import { AppError, parseOrThrow, unauthorized } from "../lib/http.js";
import { STAGE_SEEDS, uniqueSlug } from "./auth.js";

const serviceUnavailable = (message: string) =>
  new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, message);

/** Constant-time comparison; unequal lengths cannot be compared safely. */
function secretMatches(presented: string, expected: string): boolean {
  const presentedBuffer = Buffer.from(presented);
  const expectedBuffer = Buffer.from(expected);
  if (presentedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(presentedBuffer, expectedBuffer);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function splitName(name: string): { firstName: string; lastName: string } {
  const [first = name, ...rest] = name.split(/\s+/).filter(Boolean);
  return {
    firstName: first.slice(0, 80),
    lastName: (rest.join(" ") || "-").slice(0, 80),
  };
}

function dealTitle(subject: string | undefined): string {
  return subject
    ? `Website inquiry: ${subject}`.slice(0, 160)
    : "Website inquiry";
}

function dealDescription(input: {
  name: string;
  email: string;
  source: string;
  message: string;
}): string {
  return [
    `Name: ${input.name}`,
    `Email: ${input.email}`,
    `Source: ${input.source}`,
    "",
    input.message,
  ]
    .join("\n")
    .slice(0, 5000);
}

export async function publicRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/public/intake",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["public"],
        summary: "Create a lead from the marketing website",
      },
    },
    async (request, reply) => {
      const expectedSecret = config.websiteIntakeSecret;
      if (!expectedSecret) {
        throw serviceUnavailable("Website intake is not configured");
      }

      const header = request.headers["x-meridian-intake-secret"];
      const presented = Array.isArray(header) ? header[0] : header;
      if (!presented || !secretMatches(presented, expectedSecret)) {
        throw unauthorized("Invalid intake secret");
      }

      const input = parseOrThrow(websiteIntakeSchema, request.body);

      const workspace = await prisma.workspace.findUnique({
        where: { slug: config.websiteIntakeWorkspaceSlug },
        select: { id: true, currency: true },
      });
      if (!workspace) {
        throw serviceUnavailable("Website intake workspace is not configured");
      }

      const pipeline = await prisma.pipeline.findFirst({
        where: { workspaceId: workspace.id },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        include: {
          stages: {
            where: { kind: "OPEN" },
            orderBy: { order: "asc" },
            take: 1,
          },
        },
      });
      const stage = pipeline?.stages[0];
      if (!pipeline || !stage) {
        throw serviceUnavailable("Website intake pipeline is not configured");
      }

      const email = input.email.toLowerCase();
      const subject = input.subject?.trim() || undefined;
      const title = dealTitle(subject);
      const description = dealDescription({
        name: input.name,
        email,
        source: input.source,
        message: input.message,
      });

      const createIntakeDeal = () =>
        prisma.$transaction(async (tx) => {
          // LOWER(email) works on SQLite and Postgres and matches the partial
          // expression unique index on (workspaceId, LOWER(email)).
          const [match] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "Contact"
            WHERE "workspaceId" = ${workspace.id}
              AND "email" IS NOT NULL
              AND LOWER("email") = ${email}
            ORDER BY "createdAt" ASC, "id" ASC
            LIMIT 1
          `;
          let contact = match
            ? await tx.contact.findUniqueOrThrow({ where: { id: match.id } })
            : null;

          if (contact?.archived) {
            contact = await tx.contact.update({
              where: { id: contact.id },
              data: { archived: false },
            });
          } else if (!contact) {
            const { firstName, lastName } = splitName(input.name);
            contact = await tx.contact.create({
              data: {
                workspaceId: workspace.id,
                firstName,
                lastName,
                email,
                tags: "[]",
              },
            });
          }

          const created = await tx.deal.create({
            data: {
              workspaceId: workspace.id,
              pipelineId: pipeline.id,
              stageId: stage.id,
              title,
              value: 0,
              currency: workspace.currency,
              contactId: contact.id,
              description,
              tags: '["website"]',
              stageChangedAt: new Date(),
            },
          });

          await tx.stageHistory.create({
            data: {
              dealId: created.id,
              stageId: stage.id,
              fromStageId: null,
              changedById: null,
            },
          });

          await tx.communication.create({
            data: {
              workspaceId: workspace.id,
              channel: "EMAIL",
              direction: "INBOUND",
              status: "RECEIVED",
              intent: "GENERAL",
              sentiment: "NEUTRAL",
              subject: subject ?? null,
              body: input.message,
              contactId: contact.id,
              provider: "website",
            },
          });

          return created;
        });

      // Another writer can create the contact between our lookup and insert.
      // Retry once so the lookup re-reads that contact instead of failing.
      const deal = await createIntakeDeal().catch((error: unknown) => {
        if (!isUniqueConstraintError(error)) throw error;
        return createIntakeDeal();
      });

      const body: WebsiteIntakeResponse = { id: deal.id };
      return reply.status(201).send(body);
    },
  );

  app.post(
    "/public/website-account",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["public"],
        summary: "Provision a CRM workspace for a verified website account",
      },
    },
    async (request, reply) => {
      const expectedToken = config.websiteStudioToken;
      if (!expectedToken) {
        throw serviceUnavailable(
          "Website account provisioning is not configured",
        );
      }

      const header = request.headers["x-meridian-studio-token"];
      const presented = Array.isArray(header) ? header[0] : header;
      if (!presented || !secretMatches(presented, expectedToken)) {
        throw unauthorized("Invalid website studio token");
      }

      const input = parseOrThrow(websiteAccountProvisionSchema, request.body);
      const email = input.email.trim().toLowerCase();

      // Hash before the write transaction so scrypt does not hold SQLite's writer lock.
      const knownUser = await prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });
      let precomputedHash: string | null = knownUser
        ? null
        : await hashPassword(randomBytes(32).toString("hex"));

      const result = await prisma.$transaction(async (tx) => {
        const existing = await tx.user.findUnique({
          where: { email },
          include: {
            memberships: {
              include: { workspace: true },
              orderBy: { createdAt: "asc" },
              take: 1,
            },
          },
        });
        const membership = existing?.memberships[0];
        if (existing && membership) {
          return {
            created: false,
            user: existing,
            workspace: membership.workspace,
          };
        }

        let user: { id: string; email: string } | null = existing
          ? { id: existing.id, email: existing.email }
          : null;
        if (!user) {
          const passwordHash =
            precomputedHash ??
            (await hashPassword(randomBytes(32).toString("hex")));
          precomputedHash = null;
          const createdUser = await tx.user.create({
            data: { email, name: input.name, passwordHash },
          });
          user = { id: createdUser.id, email: createdUser.email };
        }
        if (!user) throw new Error("User provisioning failed");

        const slug = await uniqueSlug(input.workspaceName, tx);
        const workspace = await tx.workspace.create({
          data: { name: input.workspaceName, slug, currency: "USD" },
        });
        await tx.membership.create({
          data: { userId: user.id, workspaceId: workspace.id, role: "OWNER" },
        });
        await tx.pipeline.create({
          data: {
            workspaceId: workspace.id,
            name: "Growth",
            isDefault: true,
            stages: { create: STAGE_SEEDS.map((stage) => ({ ...stage })) },
          },
        });
        await tx.auditLog.create({
          data: {
            workspaceId: workspace.id,
            actorId: user.id,
            action: "workspace.created",
            entityType: "workspace",
            entityId: workspace.id,
            metadata: JSON.stringify({
              name: workspace.name,
              slug: workspace.slug,
            }),
          },
        });

        return { created: true, user, workspace };
      });

      const body: WebsiteAccountProvisionResponse = {
        created: result.created,
        user: { id: result.user.id, email: result.user.email },
        workspace: {
          id: result.workspace.id,
          name: result.workspace.name,
          slug: result.workspace.slug,
        },
        role: "OWNER",
      };
      return reply.status(result.created ? 201 : 200).send(body);
    },
  );
}
