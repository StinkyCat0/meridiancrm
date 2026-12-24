import { randomBytes } from "node:crypto";
import type { Prisma } from "../generated/prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ERROR_CODES,
  acceptInviteSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  mfaCodeSchema,
  mfaEmailRequestSchema,
  mfaVerifySchema,
  registerSchema,
  resetPasswordSchema,
  updateProfileSchema,
  websiteExchangeSchema,
  websiteHandoffPreviewSchema,
  websiteHandoffSchema,
  type AuthSession,
  type MeResponse,
  type PublicUser,
  type Role,
  type WorkspaceSummary,
} from "@meridian/contracts";
import { config } from "../config.js";
import { audit } from "../lib/audit.js";
import {
  authenticate,
  clearRefreshCookie,
  createSession,
  getAuth,
  hashPassword,
  setRefreshCookie,
  sha256,
  verifyPassword,
  type SessionTokens,
} from "../lib/auth.js";
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  parseOrThrow,
  unauthorized,
} from "../lib/http.js";
import { prisma } from "../lib/db.js";
import { EmailDeliveryError, sendPasswordResetEmail } from "../lib/email.js";
import {
  MFA_CHALLENGE_TTL_SECONDS,
  MFA_EMAIL_CODE_TTL_SECONDS,
  MFA_EMAIL_MAX_ATTEMPTS,
  createMfaChallenge,
  decryptSecret,
  encryptSecret,
  generateEmailMfaCode,
  generateSecret,
  hashEmailMfaCode,
  otpauthUrl,
  verifyEmailMfaCode,
  verifyMfaChallenge,
  verifyTotp,
} from "../lib/mfa.js";
import {
  WebsiteSsoError,
  verifyWebsiteToken,
  type WebsiteTokenClaims,
} from "../lib/website-sso.js";
import {
  WebsiteStudioError,
  studioConfigured,
  websiteStudioRequest,
} from "../lib/website-studio.js";

type UserRecord = {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
};

type WorkspaceRecord = {
  id: string;
  name: string;
  slug: string;
  currency: string;
  businessType: string;
  timezone: string;
  serviceArea: string | null;
  depotLatitude: number | null;
  depotLongitude: number | null;
  createdAt: Date;
};

export const STAGE_SEEDS = [
  {
    name: "Discovery",
    order: 0,
    probability: 10,
    kind: "OPEN",
    targetDays: 14,
  },
  {
    name: "Qualified",
    order: 1,
    probability: 25,
    kind: "OPEN",
    targetDays: 21,
  },
  { name: "Proposal", order: 2, probability: 50, kind: "OPEN", targetDays: 14 },
  {
    name: "Negotiation",
    order: 3,
    probability: 75,
    kind: "OPEN",
    targetDays: 10,
  },
  { name: "Won", order: 4, probability: 100, kind: "WON", targetDays: 30 },
  { name: "Lost", order: 5, probability: 0, kind: "LOST", targetDays: 30 },
] as const;

function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarUrl,
  };
}

function toWorkspaceSummary(workspace: WorkspaceRecord): WorkspaceSummary {
  return {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    currency: workspace.currency,
    businessType: workspace.businessType as WorkspaceSummary["businessType"],
    timezone: workspace.timezone,
    serviceArea: workspace.serviceArea,
    depotLatitude: workspace.depotLatitude,
    depotLongitude: workspace.depotLongitude,
    createdAt: workspace.createdAt.toISOString(),
  };
}

function sessionBody(
  tokens: SessionTokens,
  user: UserRecord,
  workspace: WorkspaceRecord,
  role: Role,
): AuthSession {
  return {
    accessToken: tokens.accessToken,
    expiresIn: tokens.expiresIn,
    user: toPublicUser(user),
    workspace: toWorkspaceSummary(workspace),
    role,
  };
}

function userAgentOf(request: FastifyRequest): string | undefined {
  const agent = request.headers["user-agent"];
  return typeof agent === "string" ? agent : undefined;
}

/**
 * Resolves a website identity email to a CRM user and its earliest membership.
 * The same 401 is returned for unknown users and unlinked users so account
 * linkage is not disclosed.
 */
async function resolveCrmIdentity(email: string) {
  const user = await prisma.user.findUnique({
    where: { email: email.trim().toLowerCase() },
    include: {
      memberships: {
        include: { workspace: true },
        orderBy: { createdAt: "asc" },
        take: 1,
      },
    },
  });
  const membership = user?.memberships[0];
  if (!user || !membership) {
    throw unauthorized("This website account is not linked to a CRM workspace");
  }
  return { user, membership };
}

/**
 * Website Studio failures: unconfigured is 503, an invalid/expired code keeps
 * its client status, and everything else is a bad gateway.
 */
function handoffFailure(error: unknown): never {
  if (error instanceof WebsiteStudioError) {
    if (error.reason === "unconfigured") {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "Website handoff is not configured",
      );
    }
    if (error.status === 401 || error.status === 404) {
      throw unauthorized("This website handoff code is invalid or expired");
    }
    if (error.status === 410) {
      throw new AppError(
        410,
        ERROR_CODES.NOT_FOUND,
        "This website handoff code has expired",
      );
    }
    if (error.status === 403) {
      throw forbidden("This website account is not allowed to use the CRM");
    }
    throw new AppError(
      502,
      "BAD_GATEWAY",
      "The website handoff service is unavailable",
    );
  }
  throw error;
}

type EmailCodeFields = {
  id: string;
  mfaEmailCodeHash: string | null;
  mfaEmailCodeExpiresAt: Date | null;
  mfaEmailCodeAttempts: number;
};

const CLEAR_EMAIL_CODE = {
  mfaEmailCodeHash: null,
  mfaEmailCodeExpiresAt: null,
  mfaEmailCodeAttempts: 0,
} as const;

/**
 * Generates a fresh email MFA code, stores only its HMAC hash with a
 * 10-minute expiry, and delivers it through the website Studio service. When
 * Studio is not configured (test/dev) the code is stored but not sent.
 * Delivery failures clear the stored code and surface a generic 502.
 */
async function storeAndSendEmailMfaCode(
  user: {
    id: string;
    email: string;
    name: string;
  },
  workspaceId?: string,
): Promise<void> {
  const code = generateEmailMfaCode();
  const expiresAt = new Date(Date.now() + MFA_EMAIL_CODE_TTL_SECONDS * 1000);

  await prisma.user.update({
    where: { id: user.id },
    data: {
      mfaEmailCodeHash: hashEmailMfaCode(code),
      mfaEmailCodeExpiresAt: expiresAt,
      mfaEmailCodeAttempts: 0,
    },
  });

  if (!studioConfigured()) return;

  try {
    await websiteStudioRequest("/mfa-email", {
      method: "POST",
      body: {
        to: user.email,
        name: user.name,
        code,
        expiresInMinutes: MFA_EMAIL_CODE_TTL_SECONDS / 60,
      },
    });
    if (workspaceId) {
      await audit({
        workspaceId,
        actorId: user.id,
        action: "auth.mfa_email_sent",
        entityType: "user",
        entityId: user.id,
        metadata: { expiresInMinutes: MFA_EMAIL_CODE_TTL_SECONDS / 60 },
      });
    }
  } catch (error) {
    const reason =
      error instanceof WebsiteStudioError ? error.reason : "unknown";
    const status = error instanceof WebsiteStudioError ? error.status : null;
    console.warn("[email] delivery failed", {
      tag: "mfa-email",
      reason,
      status,
    });
    if (workspaceId) {
      await audit({
        workspaceId,
        actorId: user.id,
        action: "auth.mfa_email_failed",
        entityType: "user",
        entityId: user.id,
        metadata: { reason, status },
      });
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { ...CLEAR_EMAIL_CODE },
    });
    throw new AppError(502, "BAD_GATEWAY", "Could not send verification code");
  }
}

async function sendEmailMfaChallenge(
  user: {
    id: string;
    email: string;
    name: string;
  },
  workspaceId?: string,
) {
  await storeAndSendEmailMfaCode(user, workspaceId);
  return {
    mfaRequired: true as const,
    challengeToken: await createMfaChallenge(user.id),
    expiresIn: MFA_CHALLENGE_TTL_SECONDS,
  };
}

/**
 * Checks a submitted code against the stored email code, enforcing expiry and
 * the attempt cap. Clears the code on expiry, lockout, or success so a code is
 * single-use. Returns true on a match.
 */
async function verifyStoredEmailCode(
  user: EmailCodeFields,
  code: string,
): Promise<boolean> {
  if (!user.mfaEmailCodeHash) return false;

  if (
    !user.mfaEmailCodeExpiresAt ||
    user.mfaEmailCodeExpiresAt.getTime() <= Date.now()
  ) {
    await prisma.user.update({
      where: { id: user.id },
      data: { ...CLEAR_EMAIL_CODE },
    });
    return false;
  }

  if (user.mfaEmailCodeAttempts >= MFA_EMAIL_MAX_ATTEMPTS) {
    await prisma.user.update({
      where: { id: user.id },
      data: { ...CLEAR_EMAIL_CODE },
    });
    return false;
  }

  if (!verifyEmailMfaCode(code, user.mfaEmailCodeHash)) {
    const attempts = user.mfaEmailCodeAttempts + 1;
    await prisma.user.update({
      where: { id: user.id },
      data:
        attempts >= MFA_EMAIL_MAX_ATTEMPTS
          ? { ...CLEAR_EMAIL_CODE }
          : { mfaEmailCodeAttempts: attempts },
    });
    return false;
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { ...CLEAR_EMAIL_CODE },
  });
  return true;
}

/** Accepts a current email code or, for compatibility, a TOTP code. */
async function verifyMfaCode(
  user: EmailCodeFields & { mfaSecret: string | null },
  code: string,
): Promise<boolean> {
  if (await verifyStoredEmailCode(user, code)) return true;

  if (!user.mfaSecret) return false;
  let codeOk = false;
  try {
    codeOk = verifyTotp(decryptSecret(user.mfaSecret), code);
  } catch {
    codeOk = false;
  }
  if (codeOk && (user.mfaEmailCodeHash || user.mfaEmailCodeAttempts > 0)) {
    await prisma.user.update({
      where: { id: user.id },
      data: { ...CLEAR_EMAIL_CODE },
    });
  }
  return codeOk;
}

const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

let dummyPasswordHash: Promise<string> | null = null;

/** Fixed hash verified on unknown emails so login latency does not reveal account existence. */
function dummyHash(): Promise<string> {
  dummyPasswordHash ??= hashPassword("dummy-password-not-used");
  return dummyPasswordHash;
}

function slugBase(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .replace(/-$/, "")
    .slice(0, 60);
  return slug || "workspace";
}

export async function uniqueSlug(
  name: string,
  db: typeof prisma | Prisma.TransactionClient = prisma,
): Promise<string> {
  let slug = slugBase(name);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const existing = await db.workspace.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (!existing) return slug;
    slug = `${slugBase(name).slice(0, 55)}-${randomBytes(2).toString("hex")}`;
  }
  return `${slugBase(name).slice(0, 50)}-${randomBytes(4).toString("hex")}`;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/auth/register",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["auth"],
        summary: "Create an account and workspace",
      },
    },
    async (request, reply) => {
      if (!config.allowPublicRegistration) {
        throw forbidden("Public registration is disabled");
      }
      const body = parseOrThrow(registerSchema, request.body);
      const email = body.email.trim().toLowerCase();

      const existing = await prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });
      if (existing) throw conflict("An account with that email already exists");

      const passwordHash = await hashPassword(body.password);
      const slug = await uniqueSlug(body.workspaceName);

      const { user, workspace } = await prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
          data: { email, name: body.name, passwordHash },
        });
        const createdWorkspace = await tx.workspace.create({
          data: { name: body.workspaceName, slug, currency: "USD" },
        });
        await tx.membership.create({
          data: {
            userId: createdUser.id,
            workspaceId: createdWorkspace.id,
            role: "OWNER",
          },
        });
        await tx.pipeline.create({
          data: {
            workspaceId: createdWorkspace.id,
            name: "Growth",
            isDefault: true,
            stages: { create: STAGE_SEEDS.map((stage) => ({ ...stage })) },
          },
        });
        return { user: createdUser, workspace: createdWorkspace };
      });

      await audit({
        workspaceId: workspace.id,
        actorId: user.id,
        action: "workspace.created",
        entityType: "workspace",
        entityId: workspace.id,
        metadata: { name: workspace.name, slug: workspace.slug },
      });

      const tokens = await createSession(
        user,
        workspace.id,
        "OWNER",
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);
      return reply
        .status(201)
        .send(sessionBody(tokens, user, workspace, "OWNER"));
    },
  );

  app.post(
    "/auth/login",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Sign in with email and password",
      },
    },
    async (request, reply) => {
      if (!config.passwordLoginEnabled) {
        throw notFound("Password login");
      }

      const body = parseOrThrow(loginSchema, request.body);
      const email = body.email.trim().toLowerCase();

      const user = await prisma.user.findUnique({
        where: { email },
        include: {
          memberships: {
            include: { workspace: true },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
        },
      });
      const storedHash = user?.passwordHash ?? (await dummyHash());
      const passwordOk = await verifyPassword(body.password, storedHash);
      if (!user || !passwordOk) throw unauthorized("Invalid email or password");

      const membership = user.memberships[0];
      if (!membership)
        throw unauthorized("This account is not attached to a workspace");

      if (user.mfaEnabled) {
        return reply
          .status(200)
          .send(await sendEmailMfaChallenge(user, membership.workspaceId));
      }

      const role = membership.role as Role;
      const tokens = await createSession(
        user,
        membership.workspaceId,
        role,
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);

      return reply
        .status(200)
        .send(sessionBody(tokens, user, membership.workspace, role));
    },
  );

  app.post(
    "/auth/mfa/verify",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Complete an MFA challenge and start a session",
      },
    },
    async (request, reply) => {
      const body = parseOrThrow(mfaVerifySchema, request.body);
      const userId = await verifyMfaChallenge(body.challengeToken);

      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          memberships: {
            include: { workspace: true },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
        },
      });
      if (!user)
        throw unauthorized("This verification challenge is invalid or expired");
      const membership = user.memberships[0];
      if (!membership)
        throw forbidden("This account is not attached to a workspace");
      if (!user.mfaEnabled)
        throw unauthorized("This verification challenge is invalid or expired");

      const codeOk = await verifyMfaCode(user, body.code);
      if (!codeOk) throw unauthorized("Invalid verification code");

      const role = membership.role as Role;
      const tokens = await createSession(
        user,
        membership.workspaceId,
        role,
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);

      await audit({
        workspaceId: membership.workspaceId,
        actorId: user.id,
        action: "auth.mfa_verified",
        entityType: "user",
        entityId: user.id,
      });

      return reply
        .status(200)
        .send(sessionBody(tokens, user, membership.workspace, role));
    },
  );

  app.get(
    "/auth/mfa",
    {
      preHandler: authenticate,
      schema: {
        tags: ["auth"],
        summary: "Whether MFA is enabled for the current user",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const user = await prisma.user.findUnique({
        where: { id: auth.userId },
        select: { mfaEnabled: true },
      });
      if (!user) throw unauthorized();
      return reply.status(200).send({ enabled: user.mfaEnabled });
    },
  );

  app.post(
    "/auth/mfa/setup",
    {
      preHandler: authenticate,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Generate a pending TOTP secret and provisioning URI",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const user = await prisma.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw unauthorized();
      if (user.mfaEnabled) throw conflict("MFA is already enabled");

      const secret = generateSecret();
      await prisma.user.update({
        where: { id: user.id },
        data: {
          mfaSecret: encryptSecret(secret),
          mfaEnabled: false,
          mfaEnabledAt: null,
        },
      });

      await audit({
        workspaceId: auth.workspaceId,
        actorId: user.id,
        action: "auth.mfa_setup",
        entityType: "user",
        entityId: user.id,
      });

      return reply.status(200).send({
        secret,
        otpauthUrl: otpauthUrl(user.email, secret),
      });
    },
  );

  app.post(
    "/auth/mfa/email/request",
    {
      preHandler: authenticate,
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Email a verification code to enable or disable MFA",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const body = parseOrThrow(mfaEmailRequestSchema, request.body);
      const user = await prisma.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw unauthorized();
      if (body.purpose === "enable" && user.mfaEnabled) {
        throw conflict("MFA is already enabled");
      }
      if (body.purpose === "disable" && !user.mfaEnabled) {
        throw conflict("MFA is not enabled");
      }
      if (!studioConfigured()) {
        throw new AppError(
          503,
          ERROR_CODES.SERVICE_UNAVAILABLE,
          "Email verification is not configured",
        );
      }

      await storeAndSendEmailMfaCode(user, auth.workspaceId);
      return reply.status(200).send({
        sent: true as const,
        expiresIn: MFA_EMAIL_CODE_TTL_SECONDS,
      });
    },
  );

  app.post(
    "/auth/mfa/enable",
    {
      preHandler: authenticate,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Confirm the pending secret with a TOTP code",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const body = parseOrThrow(mfaCodeSchema, request.body);
      const user = await prisma.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw unauthorized();
      if (user.mfaEnabled) throw conflict("MFA is already enabled");

      const enrollingByEmail = Boolean(user.mfaEmailCodeHash);
      if (!enrollingByEmail && !user.mfaSecret) {
        throw conflict("Start MFA setup before enabling it");
      }

      let codeOk = false;
      if (enrollingByEmail) {
        codeOk = await verifyStoredEmailCode(user, body.code);
      } else if (user.mfaSecret) {
        try {
          codeOk = verifyTotp(decryptSecret(user.mfaSecret), body.code);
        } catch {
          codeOk = false;
        }
      }
      if (!codeOk) throw unauthorized("Invalid verification code");

      await prisma.user.update({
        where: { id: user.id },
        data: {
          mfaEnabled: true,
          mfaEnabledAt: new Date(),
          ...(enrollingByEmail ? { mfaSecret: null } : {}),
          ...CLEAR_EMAIL_CODE,
        },
      });
      // A session created before enrollment must not keep bypassing MFA. Revoke
      // every refresh token, then issue one for the device that just proved the
      // code so it does not get logged out at the next access-token expiry.
      await prisma.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      const tokens = await createSession(
        user,
        auth.workspaceId,
        auth.role,
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);

      await audit({
        workspaceId: auth.workspaceId,
        actorId: user.id,
        action: "auth.mfa_enabled",
        entityType: "user",
        entityId: user.id,
        metadata: { otherSessionsRevoked: true },
      });

      return reply.status(200).send({ enabled: true });
    },
  );

  app.post(
    "/auth/mfa/disable",
    {
      preHandler: authenticate,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Turn off MFA after confirming a TOTP code",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const body = parseOrThrow(mfaCodeSchema, request.body);
      const user = await prisma.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw unauthorized();
      if (!user.mfaEnabled) {
        throw conflict("MFA is not enabled");
      }

      const codeOk = await verifyMfaCode(user, body.code);
      if (!codeOk) throw unauthorized("Invalid verification code");

      await prisma.user.update({
        where: { id: user.id },
        data: {
          mfaEnabled: false,
          mfaSecret: null,
          mfaEnabledAt: null,
          ...CLEAR_EMAIL_CODE,
        },
      });

      await audit({
        workspaceId: auth.workspaceId,
        actorId: user.id,
        action: "auth.mfa_disabled",
        entityType: "user",
        entityId: user.id,
      });

      return reply.status(200).send({ enabled: false });
    },
  );

  app.post(
    "/auth/website",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Exchange a Meridian website session for a CRM session",
      },
    },
    async (request, reply) => {
      if (!config.websiteJwtSecret) {
        throw new AppError(
          503,
          ERROR_CODES.SERVICE_UNAVAILABLE,
          "Website SSO is not configured",
        );
      }

      const body = parseOrThrow(websiteExchangeSchema, request.body);

      let claims: WebsiteTokenClaims;
      try {
        claims = await verifyWebsiteToken(body.token, config.websiteJwtSecret);
      } catch (error) {
        if (error instanceof WebsiteSsoError) {
          if (error.reason === "unconfigured") {
            throw new AppError(
              503,
              ERROR_CODES.SERVICE_UNAVAILABLE,
              "Website SSO is not configured",
            );
          }
          if (error.reason === "forbidden") {
            throw forbidden(
              "This website account is not allowed to use the CRM",
            );
          }
          throw unauthorized("This website session is invalid or expired");
        }
        throw error;
      }

      const { user, membership } = await resolveCrmIdentity(claims.email);

      if (user.mfaEnabled) {
        return reply
          .status(200)
          .send(await sendEmailMfaChallenge(user, membership.workspaceId));
      }

      const role = membership.role as Role;
      const tokens = await createSession(
        user,
        membership.workspaceId,
        role,
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);

      await audit({
        workspaceId: membership.workspaceId,
        actorId: user.id,
        action: "auth.website_sso",
        entityType: "user",
        entityId: user.id,
        metadata: { websiteUserId: claims.websiteUserId },
      });

      return reply
        .status(200)
        .send(sessionBody(tokens, user, membership.workspace, role));
    },
  );

  app.post(
    "/auth/website/handoff/preview",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Inspect a website login handoff code without consuming it",
      },
    },
    async (request, reply) => {
      if (!studioConfigured()) {
        throw new AppError(
          503,
          ERROR_CODES.SERVICE_UNAVAILABLE,
          "Website handoff is not configured",
        );
      }
      const body = parseOrThrow(websiteHandoffSchema, request.body);
      try {
        const preview = parseOrThrow(
          websiteHandoffPreviewSchema,
          await websiteStudioRequest("/sso/inspect", {
            method: "POST",
            body,
          }),
        );
        return reply.status(200).send(preview);
      } catch (error) {
        handoffFailure(error);
      }
    },
  );

  app.post(
    "/auth/website/handoff",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Consume a website handoff code and start a CRM session",
      },
    },
    async (request, reply) => {
      if (!studioConfigured()) {
        throw new AppError(
          503,
          ERROR_CODES.SERVICE_UNAVAILABLE,
          "Website handoff is not configured",
        );
      }
      const body = parseOrThrow(websiteHandoffSchema, request.body);
      try {
        const preview = parseOrThrow(
          websiteHandoffPreviewSchema,
          await websiteStudioRequest("/sso/consume", {
            method: "POST",
            body,
          }),
        );

        if (!preview.isVerified || !preview.crmAccess) {
          throw forbidden("This website account is not allowed to use the CRM");
        }

        const { user, membership } = await resolveCrmIdentity(preview.email);

        if (user.mfaEnabled) {
          return reply
            .status(200)
            .send(await sendEmailMfaChallenge(user, membership.workspaceId));
        }

        const role = membership.role as Role;
        const tokens = await createSession(
          user,
          membership.workspaceId,
          role,
          userAgentOf(request),
        );
        setRefreshCookie(reply, tokens.refreshToken);

        await audit({
          workspaceId: membership.workspaceId,
          actorId: user.id,
          action: "auth.website_handoff",
          entityType: "user",
          entityId: user.id,
          metadata: { websiteUserId: preview.websiteUserId },
        });

        return reply
          .status(200)
          .send(sessionBody(tokens, user, membership.workspace, role));
      } catch (error) {
        handoffFailure(error);
      }
    },
  );

  app.post(
    "/auth/refresh",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Rotate the refresh cookie and issue a new access token",
      },
    },
    async (request, reply) => {
      const raw = request.cookies[config.refreshCookieName];
      if (!raw) throw unauthorized("No refresh token was provided");

      const now = new Date();
      const stored = await prisma.refreshToken.findUnique({
        where: { tokenHash: sha256(raw) },
        include: { user: true },
      });
      if (!stored) {
        clearRefreshCookie(reply);
        throw unauthorized("Your session has expired. Sign in again.");
      }

      const claim = await prisma.refreshToken.updateMany({
        where: { id: stored.id, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (claim.count !== 1) {
        await prisma.refreshToken.updateMany({
          where: { userId: stored.userId, revokedAt: null },
          data: { revokedAt: now },
        });
        clearRefreshCookie(reply);
        throw unauthorized("Your session has expired. Sign in again.");
      }

      try {
        const membership = await prisma.membership.findFirst({
          where: { userId: stored.userId },
          include: { workspace: true },
          orderBy: { createdAt: "asc" },
        });
        if (!membership)
          throw unauthorized("This account is not attached to a workspace");

        const tokens = await createSession(
          stored.user,
          membership.workspaceId,
          membership.role as Role,
          stored.userAgent ?? userAgentOf(request),
        );
        setRefreshCookie(reply, tokens.refreshToken);
        return reply.status(200).send({
          accessToken: tokens.accessToken,
          expiresIn: tokens.expiresIn,
        });
      } catch (error) {
        await prisma.refreshToken.updateMany({
          where: { userId: stored.userId, revokedAt: null },
          data: { revokedAt: now },
        });
        clearRefreshCookie(reply);
        throw error;
      }
    },
  );

  app.post(
    "/auth/logout",
    {
      schema: {
        tags: ["auth"],
        summary: "Revoke the current refresh token and clear the cookie",
      },
    },
    async (request, reply) => {
      const raw = request.cookies[config.refreshCookieName];
      if (raw) {
        await prisma.refreshToken.updateMany({
          where: { tokenHash: sha256(raw), revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      clearRefreshCookie(reply);
      return reply.status(204).send();
    },
  );

  app.get(
    "/auth/me",
    {
      preHandler: authenticate,
      schema: {
        tags: ["auth"],
        summary: "Current user, workspace and role",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const [user, workspace, members] = await Promise.all([
        prisma.user.findUnique({ where: { id: auth.userId } }),
        prisma.workspace.findUnique({ where: { id: auth.workspaceId } }),
        prisma.membership.count({ where: { workspaceId: auth.workspaceId } }),
      ]);
      if (!user || !workspace) throw unauthorized();

      const body: MeResponse = {
        user: toPublicUser(user),
        workspace: toWorkspaceSummary(workspace),
        role: auth.role,
        members,
      };
      return reply.status(200).send(body);
    },
  );

  app.patch(
    "/auth/me",
    {
      preHandler: authenticate,
      schema: {
        tags: ["auth"],
        summary: "Update your name or avatar",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const body = parseOrThrow(updateProfileSchema, request.body);

      const user = await prisma.user.update({
        where: { id: auth.userId },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.avatarUrl !== undefined
            ? { avatarUrl: body.avatarUrl }
            : {}),
        },
      });

      await audit({
        workspaceId: auth.workspaceId,
        actorId: auth.userId,
        action: "user.profile_updated",
        entityType: "user",
        entityId: auth.userId,
        metadata: {
          fields: Object.keys(body).filter(
            (key) => body[key as keyof typeof body] !== undefined,
          ),
        },
      });

      return reply.status(200).send({ user: toPublicUser(user) });
    },
  );

  app.post(
    "/auth/password",
    {
      preHandler: authenticate,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Change your password and sign out other sessions",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const auth = getAuth(request);
      const body = parseOrThrow(changePasswordSchema, request.body);

      const user = await prisma.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw unauthorized();

      const valid = await verifyPassword(
        body.currentPassword,
        user.passwordHash,
      );
      if (!valid) throw unauthorized("Current password is incorrect");

      const passwordHash = await hashPassword(body.newPassword);
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash },
      });
      await prisma.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      // Every refresh token was revoked, including the caller's. Issue a fresh
      // session for the current device so the client can refresh again; the
      // access token it already holds stays valid until it expires.
      const tokens = await createSession(
        user,
        auth.workspaceId,
        auth.role,
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);

      await audit({
        workspaceId: auth.workspaceId,
        actorId: user.id,
        action: "user.password_changed",
        entityType: "user",
        entityId: user.id,
        metadata: { otherSessionsRevoked: true },
      });

      return reply.status(204).send();
    },
  );

  app.post(
    "/auth/forgot-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        tags: ["auth"],
        summary: "Email a single-use password reset link",
      },
    },
    async (request, reply) => {
      const body = parseOrThrow(forgotPasswordSchema, request.body);
      const now = new Date();
      const user = await prisma.user.findUnique({
        where: { email: body.email },
        include: {
          memberships: { orderBy: { createdAt: "asc" }, take: 1 },
        },
      });

      if (user) {
        const token = randomBytes(32).toString("base64url");
        const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MS);
        const reset = await prisma.$transaction(async (tx) => {
          // Keep only the newest link active; older requests become unusable.
          await tx.passwordResetToken.updateMany({
            where: { userId: user.id, usedAt: null },
            data: { usedAt: now },
          });
          return tx.passwordResetToken.create({
            data: {
              userId: user.id,
              tokenHash: sha256(token),
              expiresAt,
            },
          });
        });

        let emailSent = false;
        try {
          await sendPasswordResetEmail({
            to: user.email,
            name: user.name,
            resetUrl: `${config.webAppUrl}/reset-password/${token}`,
            expiresInMinutes: PASSWORD_RESET_TTL_MS / 60_000,
          });
          emailSent = true;
        } catch (error) {
          await prisma.passwordResetToken
            .delete({ where: { id: reset.id } })
            .catch(() => undefined);
          request.log.warn(
            {
              reason:
                error instanceof EmailDeliveryError ? error.reason : "unknown",
              status: error instanceof EmailDeliveryError ? error.status : null,
              tag: "password-reset",
            },
            "transactional email delivery failed",
          );
        }

        const membership = user.memberships[0];
        if (membership) {
          await audit({
            workspaceId: membership.workspaceId,
            actorId: user.id,
            action: "auth.password_reset_requested",
            entityType: "user",
            entityId: user.id,
            metadata: { emailSent },
          });
        }
      }

      // The same response for known and unknown emails avoids disclosing
      // whether an account exists.
      return reply.status(200).send({ sent: true as const });
    },
  );

  app.post(
    "/auth/reset-password",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        tags: ["auth"],
        summary: "Reset a password with a single-use token",
      },
    },
    async (request, reply) => {
      const body = parseOrThrow(resetPasswordSchema, request.body);
      const existing = await prisma.passwordResetToken.findUnique({
        where: { tokenHash: sha256(body.token) },
        include: {
          user: {
            include: {
              memberships: { orderBy: { createdAt: "asc" }, take: 1 },
            },
          },
        },
      });
      if (!existing) throw notFound("Password reset link");
      if (existing.usedAt) {
        throw conflict("This password reset link has already been used");
      }
      if (existing.expiresAt.getTime() <= Date.now()) {
        throw new AppError(
          410,
          ERROR_CODES.NOT_FOUND,
          "This password reset link has expired",
        );
      }

      const passwordHash = await hashPassword(body.password);
      const now = new Date();
      const reset = await prisma.$transaction(async (tx) => {
        const claim = await tx.passwordResetToken.updateMany({
          where: {
            id: existing.id,
            usedAt: null,
            expiresAt: { gt: now },
          },
          data: { usedAt: now },
        });
        if (claim.count !== 1) {
          throw conflict("This password reset link has already been used");
        }
        await tx.user.update({
          where: { id: existing.userId },
          data: { passwordHash },
        });
        await tx.refreshToken.updateMany({
          where: { userId: existing.userId, revokedAt: null },
          data: { revokedAt: now },
        });
        await tx.passwordResetToken.updateMany({
          where: {
            userId: existing.userId,
            usedAt: null,
            id: { not: existing.id },
          },
          data: { usedAt: now },
        });
        return existing;
      });

      const membership = reset.user.memberships[0];
      if (membership) {
        await audit({
          workspaceId: membership.workspaceId,
          actorId: reset.userId,
          action: "auth.password_reset_completed",
          entityType: "user",
          entityId: reset.userId,
          metadata: { otherSessionsRevoked: true },
        });
      }

      return reply.status(204).send();
    },
  );

  app.get(
    "/auth/invite/:token",
    {
      schema: {
        tags: ["auth"],
        summary: "Inspect a workspace invite",
      },
    },
    async (request, reply) => {
      const { token } = request.params as { token: string };
      const invite = await prisma.invite.findUnique({
        where: { tokenHash: sha256(token) },
        include: { workspace: true, invitedBy: true },
      });

      if (!invite) throw notFound("Invite");
      if (invite.acceptedAt)
        throw conflict("This invite has already been accepted");
      if (invite.expiresAt.getTime() <= Date.now()) {
        throw new AppError(
          410,
          ERROR_CODES.NOT_FOUND,
          "This invite has expired. Ask an admin for a new one.",
        );
      }

      return reply.status(200).send({
        email: invite.email,
        workspaceName: invite.workspace.name,
        role: invite.role,
        invitedByName: invite.invitedBy?.name ?? null,
      });
    },
  );

  app.post(
    "/auth/accept-invite",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Accept an invite and start a session",
      },
    },
    async (request, reply) => {
      const body = parseOrThrow(acceptInviteSchema, request.body);

      const invite = await prisma.invite.findUnique({
        where: { tokenHash: sha256(body.token) },
        include: { workspace: true },
      });
      if (!invite) throw notFound("Invite");
      if (invite.acceptedAt)
        throw conflict("This invite has already been accepted");
      if (invite.expiresAt.getTime() <= Date.now()) {
        throw new AppError(
          410,
          ERROR_CODES.NOT_FOUND,
          "This invite has expired. Ask an admin for a new one.",
        );
      }

      const existingUser = await prisma.user.findUnique({
        where: { email: invite.email },
        select: { id: true },
      });
      if (existingUser) {
        throw conflict(
          "An account with this email already exists. One workspace per account in this version.",
        );
      }

      const name = body.name;
      const password = body.password;
      if (!name || !password) {
        throw badRequest(
          "Name and password are required to accept this invite",
        );
      }
      if (password.length < 10) {
        throw badRequest("Password must be at least 10 characters");
      }

      const passwordHash = await hashPassword(password);
      const role = invite.role as Role;

      const user = await prisma.$transaction(async (tx) => {
        const now = new Date();
        const claim = await tx.invite.updateMany({
          where: { id: invite.id, acceptedAt: null },
          data: { acceptedAt: now },
        });
        if (claim.count !== 1) {
          throw conflict("This invite has already been accepted");
        }

        const created = await tx.user.create({
          data: { email: invite.email, name, passwordHash },
        });
        await tx.membership.create({
          data: {
            userId: created.id,
            workspaceId: invite.workspaceId,
            role: invite.role,
          },
        });
        await tx.auditLog.create({
          data: {
            workspaceId: invite.workspaceId,
            actorId: created.id,
            action: "member.joined",
            entityType: "membership",
            entityId: null,
            metadata: JSON.stringify({
              email: invite.email,
              role: invite.role,
            }),
          },
        });
        return created;
      });

      const tokens = await createSession(
        user,
        invite.workspaceId,
        role,
        userAgentOf(request),
      );
      setRefreshCookie(reply, tokens.refreshToken);

      return reply
        .status(201)
        .send(sessionBody(tokens, user, invite.workspace, role));
    },
  );
}
