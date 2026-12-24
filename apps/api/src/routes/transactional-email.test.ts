import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { sha256, verifyPassword } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import { emailTransportStatus } from "../lib/email.js";
import {
  authHeaders,
  createTestApp,
  registerAccount,
  resetDatabase,
} from "../test/helpers.js";

const mutableEmailConfig = config as {
  emailProvider: "log" | "http";
  emailApiUrl: string;
  emailApiKey: string;
  emailFrom: string;
};
const originalEmailConfig = {
  emailProvider: mutableEmailConfig.emailProvider,
  emailApiUrl: mutableEmailConfig.emailApiUrl,
  emailApiKey: mutableEmailConfig.emailApiKey,
  emailFrom: mutableEmailConfig.emailFrom,
};

const MAIL_URL = "https://mail.example.test/send";
const MAIL_KEY = "test-mail-api-key";

let app: FastifyInstance;
let fetchMock: Mock;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  Object.assign(mutableEmailConfig, originalEmailConfig);
});

beforeEach(async () => {
  await resetDatabase();
  Object.assign(mutableEmailConfig, originalEmailConfig);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function configureHttpEmail(): void {
  mutableEmailConfig.emailProvider = "http";
  mutableEmailConfig.emailApiUrl = MAIL_URL;
  mutableEmailConfig.emailApiKey = MAIL_KEY;
  mutableEmailConfig.emailFrom = "Meridian CRM <no-reply@example.test>";
}

interface SentEmailPayload {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  tag?: string;
}

function sentEmail(callIndex: number): SentEmailPayload {
  const [url, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
  expect(url).toBe(MAIL_URL);
  expect(init.method).toBe("POST");
  const headers = new Headers(init.headers);
  expect(headers.get("authorization")).toBe(`Bearer ${MAIL_KEY}`);
  expect(headers.get("content-type")).toBe("application/json");
  return JSON.parse(String(init.body)) as SentEmailPayload;
}

function tokenFromEmail(text: string, pathPrefix: string): string {
  const link = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("http") && line.includes(pathPrefix));
  if (!link) throw new Error(`email missing ${pathPrefix} link`);
  const token = new URL(link).pathname.split("/").pop();
  if (!token) throw new Error(`email link missing token for ${pathPrefix}`);
  return token;
}

async function login(email: string, password: string, remoteAddress: string) {
  return app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    remoteAddress,
    payload: { email, password },
  });
}

function refreshCookie(response: {
  cookies: { name: string; value: string }[];
}): string | undefined {
  return response.cookies.find(
    (candidate) => candidate.name === "meridian_refresh",
  )?.value;
}

async function requestResetLink(
  email: string,
  remoteAddress: string,
): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/auth/forgot-password",
    remoteAddress,
    payload: { email },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ sent: true });
  const payload = sentEmail(fetchMock.mock.calls.length - 1);
  expect(payload.to).toBe(email.trim().toLowerCase());
  return tokenFromEmail(payload.text, "/reset-password/");
}

describe("email transport status", () => {
  it("reports provider configuration without exposing credentials", () => {
    mutableEmailConfig.emailProvider = "log";
    expect(emailTransportStatus()).toEqual({
      provider: "log",
      configured: false,
    });

    configureHttpEmail();
    const status = emailTransportStatus();
    expect(status).toEqual({ provider: "http", configured: true });
    expect(JSON.stringify(status)).not.toContain(MAIL_URL);
    expect(JSON.stringify(status)).not.toContain(MAIL_KEY);
  });
});

describe("invite email", () => {
  it("emails the invite link and audits dispatch without exposing the token", async () => {
    const owner = await registerAccount(app, {
      name: "Invite Owner",
      email: "invite-owner@example.com",
    });
    configureHttpEmail();
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "mail-invite-1" }));

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/workspace/invites",
      headers: authHeaders(owner),
      payload: { email: "invitee@example.com", role: "MEMBER" },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      token: string;
      inviteUrl: string;
      emailSent: boolean;
      invite: { email: string };
    };
    expect(body.emailSent).toBe(true);
    expect(body.inviteUrl).toBe(`http://localhost:5173/invite/${body.token}`);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = sentEmail(0);
    expect(payload.to).toBe("invitee@example.com");
    expect(payload.tag).toBe("workspace-invite");
    expect(payload.subject).toContain("Test Workspace");
    expect(payload.text).toContain(body.inviteUrl);
    expect(payload.html).toContain(body.inviteUrl);
    expect(JSON.stringify(payload)).not.toContain(MAIL_KEY);

    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { action: "invite.created", workspaceId: owner.workspaceId },
    });
    expect(JSON.parse(entry.metadata ?? "{}")).toMatchObject({
      email: "invitee@example.com",
      role: "MEMBER",
      emailSent: true,
    });
    expect(entry.metadata ?? "").not.toContain(body.token);
  });

  it("still returns the copyable link when email delivery fails", async () => {
    const owner = await registerAccount(app, {
      email: "invite-owner-failure@example.com",
    });
    configureHttpEmail();
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "down" }, 503));

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/workspace/invites",
      headers: authHeaders(owner),
      payload: { email: "fallback@example.com", role: "ADMIN" },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      token: string;
      inviteUrl: string;
      emailSent: boolean;
    };
    expect(body.emailSent).toBe(false);
    expect(body.token).toEqual(expect.any(String));
    expect(body.inviteUrl).toContain(body.token);

    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { action: "invite.created", workspaceId: owner.workspaceId },
    });
    expect(JSON.parse(entry.metadata ?? "{}")).toMatchObject({
      emailSent: false,
    });
  });
});

describe("password reset request", () => {
  it("emails a hashed single-use link and audits the request", async () => {
    const account = await registerAccount(app, {
      email: "reset@example.com",
      password: "OldPassword123",
    });
    configureHttpEmail();
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "mail-reset-1" }));

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      remoteAddress: "203.0.113.110",
      payload: { email: "Reset@Example.com" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sent: true });
    expect(response.body).not.toContain("/reset-password/");

    const payload = sentEmail(0);
    expect(payload.to).toBe("reset@example.com");
    expect(payload.tag).toBe("password-reset");
    expect(payload.subject).toBe("Reset your Meridian CRM password");
    expect(JSON.stringify(payload)).not.toContain(MAIL_KEY);

    const token = tokenFromEmail(payload.text, "/reset-password/");
    const stored = await prisma.passwordResetToken.findUniqueOrThrow({
      where: { tokenHash: sha256(token) },
    });
    expect(stored.tokenHash).not.toBe(token);
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.userId).toBe(account.userId);
    expect(stored.usedAt).toBeNull();
    expect(stored.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const entry = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: "auth.password_reset_requested",
        actorId: account.userId,
      },
    });
    expect(entry.entityType).toBe("user");
    expect(entry.entityId).toBe(account.userId);
    expect(JSON.parse(entry.metadata ?? "{}")).toMatchObject({
      emailSent: true,
    });
    expect(entry.metadata ?? "").not.toContain(token);
  });

  it("returns the same generic response for unknown emails without sending", async () => {
    configureHttpEmail();

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      remoteAddress: "203.0.113.111",
      payload: { email: "missing@example.com" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sent: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.passwordResetToken.count()).toBe(0);
  });

  it("logs only routing metadata in the default log transport", async () => {
    const account = await registerAccount(app, {
      email: "log-mode@example.com",
    });
    mutableEmailConfig.emailProvider = "log";
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      remoteAddress: "203.0.113.112",
      payload: { email: account.email },
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalled();
    const logged = JSON.stringify(infoSpy.mock.calls);
    expect(logged).toContain(account.email);
    expect(logged).not.toContain("/reset-password/");
    expect(logged).not.toContain(MAIL_KEY);

    const row = await prisma.passwordResetToken.findFirstOrThrow({
      where: { userId: account.userId },
    });
    expect(logged).not.toContain(row.tokenHash);
  });

  it("rate limits forgot-password requests", async () => {
    configureHttpEmail();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/auth/forgot-password",
        remoteAddress: "203.0.113.113",
        payload: { email: "nobody@example.com" },
      });
      expect(response.statusCode).toBe(200);
    }

    const limited = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      remoteAddress: "203.0.113.113",
      payload: { email: "nobody@example.com" },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
  });
});

describe("password reset completion", () => {
  it("resets the password, revokes sessions, and rejects reuse", async () => {
    const account = await registerAccount(app, {
      email: "complete@example.com",
      password: "OldPassword123",
    });
    const session = await login(
      account.email,
      "OldPassword123",
      "203.0.113.120",
    );
    expect(session.statusCode).toBe(200);
    const cookie = refreshCookie(session);
    expect(cookie).toBeTruthy();

    configureHttpEmail();
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "mail-reset-2" }));
    const token = await requestResetLink(account.email, "203.0.113.121");

    const completed = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      remoteAddress: "203.0.113.122",
      payload: { token, password: "NewPassword123" },
    });
    expect(completed.statusCode).toBe(204);

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(await verifyPassword("NewPassword123", stored.passwordHash)).toBe(
      true,
    );
    expect(await verifyPassword("OldPassword123", stored.passwordHash)).toBe(
      false,
    );

    const refreshed = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      cookies: { meridian_refresh: cookie as string },
    });
    expect(refreshed.statusCode).toBe(401);

    expect(
      (await login(account.email, "OldPassword123", "203.0.113.123"))
        .statusCode,
    ).toBe(401);
    expect(
      (await login(account.email, "NewPassword123", "203.0.113.124"))
        .statusCode,
    ).toBe(200);

    const tokenRow = await prisma.passwordResetToken.findUniqueOrThrow({
      where: { tokenHash: sha256(token) },
    });
    expect(tokenRow.usedAt).toBeTruthy();

    const entry = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: "auth.password_reset_completed",
        actorId: account.userId,
      },
    });
    expect(entry.entityType).toBe("user");
    expect(entry.entityId).toBe(account.userId);
    expect(JSON.parse(entry.metadata ?? "{}")).toMatchObject({
      otherSessionsRevoked: true,
    });

    const replay = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      remoteAddress: "203.0.113.125",
      payload: { token, password: "AnotherPassword123" },
    });
    expect(replay.statusCode).toBe(409);
    const afterReplay = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(
      await verifyPassword("NewPassword123", afterReplay.passwordHash),
    ).toBe(true);
  });

  it("rejects an expired reset token without changing the password", async () => {
    const account = await registerAccount(app, {
      email: "expired-reset@example.com",
      password: "OldPassword123",
    });
    configureHttpEmail();
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "mail-reset-3" }));
    const token = await requestResetLink(account.email, "203.0.113.130");

    await prisma.passwordResetToken.updateMany({
      where: { tokenHash: sha256(token) },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    const reset = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      remoteAddress: "203.0.113.131",
      payload: { token, password: "NewPassword123" },
    });
    expect(reset.statusCode).toBe(410);
    expect(reset.json().error.code).toBe("NOT_FOUND");

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(await verifyPassword("OldPassword123", stored.passwordHash)).toBe(
      true,
    );
    expect(
      await prisma.auditLog.count({
        where: {
          action: "auth.password_reset_completed",
          actorId: account.userId,
        },
      }),
    ).toBe(0);
  });

  it("rejects an unknown reset token", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      remoteAddress: "203.0.113.140",
      payload: { token: "x".repeat(40), password: "NewPassword123" },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("NOT_FOUND");
  });

  it("rate limits reset-password attempts", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/auth/reset-password",
        remoteAddress: "203.0.113.141",
        payload: { token: "x".repeat(40), password: "NewPassword123" },
      });
      expect(response.statusCode).toBe(404);
    }

    const limited = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      remoteAddress: "203.0.113.141",
      payload: { token: "x".repeat(40), password: "NewPassword123" },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
  });
});
