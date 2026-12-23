import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { STAGE_SEEDS } from "./auth.js";
import { prisma } from "../lib/db.js";
import {
  createTestApp,
  registerAccount,
  resetDatabase,
  type TestAccount,
} from "../test/helpers.js";

let app: FastifyInstance;
let account: TestAccount;

const intakeSecret = config.websiteIntakeSecret;
const intakeSlug = config.websiteIntakeWorkspaceSlug;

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

  await prisma.workspace.update({
    where: { id: account.workspaceId },
    data: { slug: intakeSlug },
  });

  const pipeline = await prisma.pipeline.findFirst({
    where: { workspaceId: account.workspaceId },
  });
  if (!pipeline) {
    await prisma.pipeline.create({
      data: {
        workspaceId: account.workspaceId,
        name: "Growth",
        isDefault: true,
        stages: { create: [{ name: "Discovery", order: 0, kind: "OPEN" }] },
      },
    });
  }
});

const validPayload = {
  name: "Website Visitor",
  email: "visitor@example.com",
  subject: "Bathroom remodel",
  message: "I would like a quote for a bathroom remodel.",
};

function submit(
  payload: Record<string, unknown> = validPayload,
  secret: string = intakeSecret,
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/public/intake",
    headers: { "x-meridian-intake-secret": secret },
    payload,
  });
}

async function defaultPipeline() {
  return prisma.pipeline.findFirstOrThrow({
    where: { workspaceId: account.workspaceId, isDefault: true },
    include: {
      stages: {
        where: { kind: "OPEN" },
        orderBy: { order: "asc" },
        take: 1,
      },
    },
  });
}

describe("POST /public/intake", () => {
  it("rejects a wrong intake secret", async () => {
    const wrongSecret = "x".repeat(intakeSecret.length);
    const response = await submit(validPayload, wrongSecret);

    expect(response.statusCode).toBe(401);
    expect(await prisma.deal.count()).toBe(0);
    expect(await prisma.contact.count()).toBe(0);
  });

  it("creates a deal for a valid submission", async () => {
    const response = await submit();

    expect(response.statusCode).toBe(201);
    const body = response.json() as { id: string };
    expect(typeof body.id).toBe("string");

    const deal = await prisma.deal.findUniqueOrThrow({
      where: { id: body.id },
    });
    expect(deal.workspaceId).toBe(account.workspaceId);

    const history = await prisma.stageHistory.findMany({
      where: { dealId: deal.id },
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.fromStageId).toBeNull();
    expect(history[0]?.changedById).toBeNull();
  });

  it("reuses the contact on a second submission with the same email", async () => {
    const first = await submit();
    const second = await submit({ ...validPayload, name: "Same Visitor" });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);

    const contacts = await prisma.contact.findMany({
      where: {
        workspaceId: account.workspaceId,
        email: validPayload.email,
      },
    });
    expect(contacts).toHaveLength(1);

    const contact = contacts[0];
    if (!contact) throw new Error("contact was not created");

    const deals = await prisma.deal.findMany({
      where: { workspaceId: account.workspaceId },
    });
    expect(deals).toHaveLength(2);
    expect(deals.every((deal) => deal.contactId === contact.id)).toBe(true);
  });

  it("reuses a contact whose stored email has different casing", async () => {
    const existing = await prisma.contact.create({
      data: {
        workspaceId: account.workspaceId,
        firstName: "Ada",
        lastName: "Lovelace",
        email: "Ada@Example.com",
      },
    });

    const response = await submit({
      ...validPayload,
      email: "ada@example.com",
    });
    expect(response.statusCode).toBe(201);
    const { id } = response.json() as { id: string };

    const deal = await prisma.deal.findUniqueOrThrow({ where: { id } });
    expect(deal.contactId).toBe(existing.id);
    expect(
      await prisma.contact.count({
        where: { workspaceId: account.workspaceId },
      }),
    ).toBe(1);
  });

  it("rejects a second contact with the same lower-case email in one workspace", async () => {
    await prisma.contact.create({
      data: {
        workspaceId: account.workspaceId,
        firstName: "Duplicate",
        lastName: "Contact",
        email: "Duplicate@Example.com",
      },
    });

    await expect(
      prisma.contact.create({
        data: {
          workspaceId: account.workspaceId,
          firstName: "Another",
          lastName: "Contact",
          email: "duplicate@example.com",
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });

    expect(
      await prisma.contact.count({
        where: { workspaceId: account.workspaceId },
      }),
    ).toBe(1);
  });

  it("allows multiple contacts without an email", async () => {
    await prisma.contact.create({
      data: {
        workspaceId: account.workspaceId,
        firstName: "No",
        lastName: "Email",
        email: null,
      },
    });
    await prisma.contact.create({
      data: {
        workspaceId: account.workspaceId,
        firstName: "Also",
        lastName: "No Email",
        email: null,
      },
    });

    expect(
      await prisma.contact.count({
        where: { workspaceId: account.workspaceId },
      }),
    ).toBe(2);
  });

  it("scopes contact email reuse to the intake workspace", async () => {
    const otherWorkspace = await prisma.workspace.create({
      data: { name: "Other Workspace", slug: "other-workspace" },
    });
    const otherContact = await prisma.contact.create({
      data: {
        workspaceId: otherWorkspace.id,
        firstName: "Other",
        lastName: "Tenant",
        email: "visitor@EXAMPLE.com",
      },
    });

    const response = await submit();
    expect(response.statusCode).toBe(201);
    const { id } = response.json() as { id: string };

    const deal = await prisma.deal.findUniqueOrThrow({ where: { id } });
    if (!deal.contactId) throw new Error("deal has no contact");
    expect(deal.contactId).not.toBe(otherContact.id);

    const contact = await prisma.contact.findUniqueOrThrow({
      where: { id: deal.contactId },
    });
    expect(contact.workspaceId).toBe(account.workspaceId);
    expect(contact.email).toBe(validPayload.email);
    expect(
      await prisma.contact.count({
        where: { workspaceId: otherWorkspace.id },
      }),
    ).toBe(1);
  });

  it("places the deal in the default pipeline's first open stage", async () => {
    const response = await submit();
    expect(response.statusCode).toBe(201);
    const { id } = response.json() as { id: string };

    const pipeline = await defaultPipeline();
    const stage = pipeline.stages[0];
    if (!stage) throw new Error("default pipeline has no open stage");
    const deal = await prisma.deal.findUniqueOrThrow({ where: { id } });

    expect(deal.pipelineId).toBe(pipeline.id);
    expect(deal.stageId).toBe(stage.id);
  });

  it("records an inbound communication linked to the contact", async () => {
    const response = await submit();
    expect(response.statusCode).toBe(201);
    const { id } = response.json() as { id: string };

    const deal = await prisma.deal.findUniqueOrThrow({ where: { id } });
    const communication = await prisma.communication.findFirstOrThrow({
      where: {
        workspaceId: account.workspaceId,
        contactId: deal.contactId,
      },
    });

    expect(communication.channel).toBe("EMAIL");
    expect(communication.direction).toBe("INBOUND");
    expect(communication.status).toBe("RECEIVED");
    expect(communication.provider).toBe("website");
    expect(communication.body).toBe(validPayload.message);
    expect(communication.contactId).toBe(deal.contactId);
  });

  it("treats a blank subject as absent", async () => {
    const response = await submit({ ...validPayload, subject: "   " });
    expect(response.statusCode).toBe(201);
    const { id } = response.json() as { id: string };

    const deal = await prisma.deal.findUniqueOrThrow({ where: { id } });
    const communication = await prisma.communication.findFirstOrThrow({
      where: {
        workspaceId: account.workspaceId,
        contactId: deal.contactId,
      },
    });

    expect(deal.title).toBe("Website inquiry");
    expect(communication.subject).toBeNull();
  });

  it("rejects an empty message", async () => {
    const response = await submit({ ...validPayload, message: "" });

    expect(response.statusCode).toBe(400);
    expect(await prisma.deal.count()).toBe(0);
  });

  it("returns SERVICE_UNAVAILABLE when intake is not configured", async () => {
    const mutableConfig = config as { websiteIntakeSecret: string };
    const original = mutableConfig.websiteIntakeSecret;
    mutableConfig.websiteIntakeSecret = "";
    try {
      const response = await submit();
      const body = response.json() as { error: { code: string } };

      expect(response.statusCode).toBe(503);
      expect(body.error.code).toBe("SERVICE_UNAVAILABLE");
      expect(await prisma.deal.count()).toBe(0);
    } finally {
      mutableConfig.websiteIntakeSecret = original;
    }
  });

  it("returns SERVICE_UNAVAILABLE when the intake workspace is missing", async () => {
    await prisma.workspace.update({
      where: { id: account.workspaceId },
      data: { slug: "workspace-without-intake" },
    });

    const response = await submit();
    const body = response.json() as { error: { code: string } };

    expect(response.statusCode).toBe(503);
    expect(body.error.code).toBe("SERVICE_UNAVAILABLE");
    expect(await prisma.deal.count()).toBe(0);
  });
});

describe("POST /public/website-account", () => {
  const mutableConfig = config as { websiteStudioToken: string };
  const studioToken = mutableConfig.websiteStudioToken;
  const provisionPayload = {
    name: "Website Owner",
    email: "New.Owner@Example.com",
    workspaceName: "Acme Studio",
  };

  function provision(
    payload: Record<string, unknown> = provisionPayload,
    token: string | null = studioToken,
  ) {
    const headers: Record<string, string> = {};
    if (token !== null) headers["x-meridian-studio-token"] = token;
    return app.inject({
      method: "POST",
      url: "/api/v1/public/website-account",
      headers,
      payload,
    });
  }

  it("rejects a missing studio token", async () => {
    const response = await provision(provisionPayload, null);

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("UNAUTHORIZED");
    expect(
      await prisma.user.findUnique({
        where: { email: "new.owner@example.com" },
      }),
    ).toBeNull();
  });

  it("rejects a wrong studio token", async () => {
    const response = await provision(
      provisionPayload,
      "x".repeat(studioToken.length),
    );

    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("UNAUTHORIZED");
    expect(
      await prisma.user.findUnique({
        where: { email: "new.owner@example.com" },
      }),
    ).toBeNull();
  });

  it("returns SERVICE_UNAVAILABLE when the studio token is unconfigured", async () => {
    const original = mutableConfig.websiteStudioToken;
    mutableConfig.websiteStudioToken = "";
    try {
      const response = await provision();
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe("SERVICE_UNAVAILABLE");
      expect(
        await prisma.user.findUnique({
          where: { email: "new.owner@example.com" },
        }),
      ).toBeNull();
    } finally {
      mutableConfig.websiteStudioToken = original;
    }
  });

  it("creates a user, workspace, OWNER membership, and Growth pipeline", async () => {
    const response = await provision();

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      created: boolean;
      user: { id: string; email: string };
      workspace: { id: string; name: string; slug: string };
      role: string;
      accessToken?: unknown;
      refreshToken?: unknown;
    };
    expect(body.created).toBe(true);
    expect(body.role).toBe("OWNER");
    expect(body.user.email).toBe("new.owner@example.com");
    expect(body.workspace.name).toBe("Acme Studio");
    expect(body.workspace.slug).toBe("acme-studio");
    expect(body.accessToken).toBeUndefined();
    expect(body.refreshToken).toBeUndefined();
    expect(response.cookies).toHaveLength(0);

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: "new.owner@example.com" },
      include: { memberships: true },
    });
    expect(user.id).toBe(body.user.id);
    expect(user.name).toBe("Website Owner");
    expect(user.passwordHash).toMatch(/^scrypt\$/);
    expect(user.memberships).toHaveLength(1);
    expect(user.memberships[0]?.workspaceId).toBe(body.workspace.id);
    expect(user.memberships[0]?.role).toBe("OWNER");
    expect(
      await prisma.refreshToken.count({
        where: { userId: body.user.id },
      }),
    ).toBe(0);

    const pipeline = await prisma.pipeline.findFirstOrThrow({
      where: { workspaceId: body.workspace.id },
      include: { stages: { orderBy: { order: "asc" } } },
    });
    expect(pipeline.name).toBe("Growth");
    expect(pipeline.isDefault).toBe(true);
    expect(pipeline.stages.map((stage) => stage.name)).toEqual(
      STAGE_SEEDS.map((stage) => stage.name),
    );

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { workspaceId: body.workspace.id, action: "workspace.created" },
    });
    expect(audit.actorId).toBe(user.id);
    expect(audit.entityType).toBe("workspace");
    expect(audit.entityId).toBe(body.workspace.id);
  });

  it("is idempotent by lowercased email", async () => {
    const first = await provision();
    expect(first.statusCode).toBe(201);
    const firstBody = first.json() as {
      created: boolean;
      user: { id: string };
      workspace: { id: string };
    };

    const second = await provision({
      name: "Another Name",
      email: "new.owner@EXAMPLE.com",
      workspaceName: "Different Studio",
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as {
      created: boolean;
      user: { id: string; email: string };
      workspace: { id: string; slug: string };
      role: string;
    };
    expect(secondBody.created).toBe(false);
    expect(secondBody.role).toBe("OWNER");
    expect(secondBody.user.id).toBe(firstBody.user.id);
    expect(secondBody.user.email).toBe("new.owner@example.com");
    expect(secondBody.workspace.id).toBe(firstBody.workspace.id);
    expect(secondBody.workspace.slug).toBe("acme-studio");

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: "new.owner@example.com" },
      include: { memberships: true },
    });
    expect(user.memberships).toHaveLength(1);
    expect(
      await prisma.workspace.count({
        where: { memberships: { some: { userId: user.id } } },
      }),
    ).toBe(1);
    expect(
      await prisma.pipeline.count({
        where: { workspaceId: firstBody.workspace.id },
      }),
    ).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: {
          workspaceId: firstBody.workspace.id,
          action: "workspace.created",
        },
      }),
    ).toBe(1);
  });

  it("returns the existing workspace for a CRM user with a membership", async () => {
    const response = await provision({
      name: "Different Name",
      email: account.email.toUpperCase(),
      workspaceName: "Ignored Studio",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      created: boolean;
      user: { id: string; email: string };
      workspace: { id: string };
      role: string;
    };
    expect(body.created).toBe(false);
    expect(body.role).toBe("OWNER");
    expect(body.user.id).toBe(account.userId);
    expect(body.workspace.id).toBe(account.workspaceId);
    expect(await prisma.workspace.count()).toBe(1);
    expect(await prisma.membership.count()).toBe(1);
  });

  it("provisions a workspace for an existing CRM user without a membership", async () => {
    const existing = await prisma.user.create({
      data: {
        email: "no-workspace@example.com",
        name: "Existing User",
        passwordHash: "scrypt$32768$salt$hash",
      },
    });

    const response = await provision({
      name: "Ignored Name",
      email: "no-workspace@example.com",
      workspaceName: "Fresh Studio",
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      created: boolean;
      user: { id: string; email: string };
      workspace: { id: string; name: string; slug: string };
    };
    expect(body.created).toBe(true);
    expect(body.user.id).toBe(existing.id);
    expect(body.workspace.name).toBe("Fresh Studio");
    expect(body.workspace.slug).toBe("fresh-studio");

    const user = await prisma.user.findUniqueOrThrow({
      where: { id: existing.id },
      include: { memberships: true },
    });
    expect(user.passwordHash).toBe("scrypt$32768$salt$hash");
    expect(user.memberships).toHaveLength(1);
    expect(user.memberships[0]?.workspaceId).toBe(body.workspace.id);
    expect(
      await prisma.user.count({ where: { email: "no-workspace@example.com" } }),
    ).toBe(1);
  });

  it.each([
    ["invalid email", { ...provisionPayload, email: "not-an-email" }],
    ["empty name", { ...provisionPayload, name: "   " }],
    ["overlong name", { ...provisionPayload, name: "x".repeat(101) }],
    ["short workspace name", { ...provisionPayload, workspaceName: "A" }],
    [
      "overlong workspace name",
      { ...provisionPayload, workspaceName: "x".repeat(81) },
    ],
  ])("rejects a malformed payload: %s", async (_label, payload) => {
    const response = await provision(payload);

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("VALIDATION_ERROR");
    expect(
      await prisma.user.findUnique({
        where: { email: "new.owner@example.com" },
      }),
    ).toBeNull();
  });
});
