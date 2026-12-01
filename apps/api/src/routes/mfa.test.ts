import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { prisma } from "../lib/db.js";
import { generateTotp } from "../lib/mfa.js";
import {
  authHeaders,
  createTestApp,
  registerAccount,
  resetDatabase,
  type TestAccount,
} from "../test/helpers.js";

let app: FastifyInstance;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDatabase();
});

const PASSWORD = "Meridian1234";

async function login(email: string) {
  return app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password: PASSWORD },
  });
}

async function enableMfa(account: TestAccount): Promise<string> {
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/mfa/setup",
    headers: authHeaders(account),
  });
  expect(setup.statusCode).toBe(200);
  const { secret } = setup.json() as { secret: string };

  const enable = await app.inject({
    method: "POST",
    url: "/api/v1/auth/mfa/enable",
    headers: authHeaders(account),
    payload: { code: generateTotp(secret) },
  });
  expect(enable.statusCode).toBe(200);
  expect(enable.json()).toEqual({ enabled: true });
  return secret;
}

/** A six-digit code that is not the current one. */
function wrongCode(secret: string): string {
  const current = Number(generateTotp(secret));
  return String((current + 1) % 1_000_000).padStart(6, "0");
}

function refreshCookie(response: {
  cookies: { name: string; value: string }[];
}): string | undefined {
  const cookie = response.cookies.find(
    (candidate) => candidate.name === "meridian_refresh",
  );
  return cookie?.value;
}

describe("MFA enrollment", () => {
  it("requires authentication to start setup", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
    });
    expect(response.statusCode).toBe(401);
  });

  it("sets up a pending secret, enables it with a code, and reports status", async () => {
    const account = await registerAccount(app, { password: PASSWORD });

    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: authHeaders(account),
    });
    expect(setup.statusCode).toBe(200);
    const body = setup.json() as { secret: string; otpauthUrl: string };
    expect(body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(body.otpauthUrl).toContain("otpauth://totp/");
    expect(body.otpauthUrl).toContain("issuer=Meridian%20CRM");
    expect(body.otpauthUrl).toContain("digits=6");
    expect(body.otpauthUrl).toContain("period=30");

    const pending = await app.inject({
      method: "GET",
      url: "/api/v1/auth/mfa",
      headers: authHeaders(account),
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual({ enabled: false });

    const wrong = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: authHeaders(account),
      payload: { code: wrongCode(body.secret) },
    });
    expect(wrong.statusCode).toBe(401);

    const enable = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: authHeaders(account),
      payload: { code: generateTotp(body.secret) },
    });
    expect(enable.statusCode).toBe(200);
    expect(enable.json()).toEqual({ enabled: true });

    const status = await app.inject({
      method: "GET",
      url: "/api/v1/auth/mfa",
      headers: authHeaders(account),
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ enabled: true });

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEnabled).toBe(true);
    expect(stored.mfaEnabledAt).toBeTruthy();
    expect(stored.mfaSecret).toBeTruthy();
    expect(stored.mfaSecret).not.toBe(body.secret);
    expect(stored.mfaSecret).toMatch(/^v1:/);

    const enabledAgain = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: authHeaders(account),
    });
    expect(enabledAgain.statusCode).toBe(409);
  });

  it("revokes refresh tokens created before enrollment", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    const otherSession = await login(account.email);
    expect(otherSession.statusCode).toBe(200);
    const otherCookie = refreshCookie(otherSession);
    expect(otherCookie).toBeTruthy();

    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: authHeaders(account),
    });
    expect(setup.statusCode).toBe(200);
    const { secret } = setup.json() as { secret: string };

    const enable = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: authHeaders(account),
      payload: { code: generateTotp(secret) },
    });
    expect(enable.statusCode).toBe(200);
    const freshCookie = refreshCookie(enable);
    expect(freshCookie).toBeTruthy();
    expect(freshCookie).not.toBe(otherCookie);

    const newRefresh = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      cookies: { meridian_refresh: freshCookie as string },
    });
    expect(newRefresh.statusCode).toBe(200);

    // Reuse of a token revoked at enrollment is rejected. The refresh route
    // treats reuse as a breach and revokes the whole family, including the
    // token just rotated above.
    const oldRefresh = await app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      cookies: { meridian_refresh: otherCookie as string },
    });
    expect(oldRefresh.statusCode).toBe(401);
  });
});

describe("MFA login", () => {
  it("returns a challenge instead of a session for an MFA user", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    const secret = await enableMfa(account);

    const response = await login(account.email);
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      mfaRequired?: boolean;
      challengeToken?: string;
      expiresIn?: number;
      accessToken?: string;
    };
    expect(body.mfaRequired).toBe(true);
    expect(body.challengeToken).toEqual(expect.any(String));
    expect(body.expiresIn).toBe(300);
    expect(body.accessToken).toBeUndefined();
    expect(refreshCookie(response)).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("mfaSecret");
    expect(JSON.stringify(body)).not.toContain("passwordHash");

    // A challenge token is not an access token.
    const me = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${body.challengeToken}` },
    });
    expect(me.statusCode).toBe(401);

    const verify = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      payload: {
        challengeToken: body.challengeToken,
        code: generateTotp(secret),
      },
    });
    expect(verify.statusCode).toBe(200);
    const session = verify.json() as {
      accessToken?: string;
      user?: { email?: string };
      role?: string;
    };
    expect(session.accessToken).toEqual(expect.any(String));
    expect(session.user?.email).toBe(account.email);
    expect(session.role).toBe("OWNER");
    expect(refreshCookie(verify)).toBeTruthy();
    expect(JSON.stringify(session)).not.toContain("mfaSecret");
    expect(JSON.stringify(session)).not.toContain("passwordHash");

    const meWithSession = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    expect(meWithSession.statusCode).toBe(200);

    const logged = await prisma.auditLog.findFirst({
      where: { action: "auth.mfa_verified", actorId: account.userId },
    });
    expect(logged).toBeTruthy();
  });

  it("rejects a wrong TOTP code with 401", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    const secret = await enableMfa(account);

    const loginResponse = await login(account.email);
    const { challengeToken } = loginResponse.json() as {
      challengeToken: string;
    };

    const verify = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      payload: { challengeToken, code: wrongCode(secret) },
    });
    expect(verify.statusCode).toBe(401);
  });

  it("rejects an access token used as a challenge", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableMfa(account);

    const verify = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      payload: {
        challengeToken: account.accessToken,
        code: "123456",
      },
    });
    expect(verify.statusCode).toBe(401);
  });

  it("keeps password-only login working for users without MFA", async () => {
    const account = await registerAccount(app, { password: PASSWORD });

    const response = await login(account.email);
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body.accessToken).toEqual(expect.any(String));
    expect(body.mfaRequired).toBeUndefined();
    expect(refreshCookie(response)).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain("mfaSecret");
  });
});

describe("MFA disable", () => {
  it("turns MFA off with a valid code and restores password-only login", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    const secret = await enableMfa(account);

    const disable = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/disable",
      headers: authHeaders(account),
      payload: { code: generateTotp(secret) },
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json()).toEqual({ enabled: false });

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEnabled).toBe(false);
    expect(stored.mfaSecret).toBeNull();
    expect(stored.mfaEnabledAt).toBeNull();

    const response = await login(account.email);
    expect(response.statusCode).toBe(200);
    expect(response.json().accessToken).toEqual(expect.any(String));

    const logged = await prisma.auditLog.findFirst({
      where: { action: "auth.mfa_disabled", actorId: account.userId },
    });
    expect(logged).toBeTruthy();
  });

  it("rejects disabling with a wrong code", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    const secret = await enableMfa(account);

    const disable = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/disable",
      headers: authHeaders(account),
      payload: { code: wrongCode(secret) },
    });
    expect(disable.statusCode).toBe(401);
  });
});
