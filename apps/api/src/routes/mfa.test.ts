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
import { prisma } from "../lib/db.js";
import {
  createMfaChallenge,
  generateTotp,
  hashEmailMfaCode,
} from "../lib/mfa.js";
import {
  authHeaders,
  createTestApp,
  registerAccount,
  resetDatabase,
  type TestAccount,
} from "../test/helpers.js";

const STUDIO_URL = "https://studio.example.test";
const STUDIO_TOKEN = "test-studio-service-token-0123456789abcdef";
const mutableConfig = config as {
  websiteStudioUrl: string;
  websiteStudioToken: string;
};
const originalStudioUrl = mutableConfig.websiteStudioUrl;
const originalStudioToken = mutableConfig.websiteStudioToken;

let app: FastifyInstance;
let fetchMock: Mock;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  mutableConfig.websiteStudioUrl = originalStudioUrl;
  mutableConfig.websiteStudioToken = originalStudioToken;
});

beforeEach(async () => {
  await resetDatabase();
  mutableConfig.websiteStudioUrl = originalStudioUrl;
  mutableConfig.websiteStudioToken = originalStudioToken;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const PASSWORD = "Meridian1234";

async function login(email: string, remoteAddress?: string) {
  return app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password: PASSWORD },
    ...(remoteAddress ? { remoteAddress } : {}),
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function configureStudio(): void {
  mutableConfig.websiteStudioUrl = STUDIO_URL;
  mutableConfig.websiteStudioToken = STUDIO_TOKEN;
}

interface SentEmail {
  to: string;
  name: string;
  code: string;
  expiresInMinutes: number;
}

function sentEmail(callIndex: number): SentEmail {
  const [url, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
  expect(url).toBe(`${STUDIO_URL}/api/studio/mfa-email`);
  expect(init.method).toBe("POST");
  expect(new Headers(init.headers).get("x-meridian-studio-token")).toBe(
    STUDIO_TOKEN,
  );
  return JSON.parse(String(init.body)) as SentEmail;
}

async function setEmailCode(
  userId: string,
  code: string,
  options: { expiresAt?: Date; attempts?: number } = {},
): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: {
      mfaEmailCodeHash: hashEmailMfaCode(code),
      mfaEmailCodeExpiresAt:
        options.expiresAt ?? new Date(Date.now() + 10 * 60 * 1000),
      mfaEmailCodeAttempts: options.attempts ?? 0,
    },
  });
}

async function enableEmailOnlyMfa(userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { mfaEnabled: true, mfaEnabledAt: new Date(), mfaSecret: null },
  });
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

describe("MFA email codes", () => {
  it("emails a hashed code on login and completes verification", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableEmailOnlyMfa(account.userId);
    configureStudio();
    fetchMock.mockResolvedValueOnce(jsonResponse({ sent: true }));

    const response = await login(account.email, "203.0.113.20");
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      mfaRequired?: boolean;
      challengeToken?: string;
      expiresIn?: number;
      accessToken?: string;
    };
    expect(body.mfaRequired).toBe(true);
    expect(body.expiresIn).toBe(300);
    expect(body.challengeToken).toEqual(expect.any(String));
    expect(body.accessToken).toBeUndefined();
    expect(body).not.toHaveProperty("code");
    expect(refreshCookie(response)).toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const email = sentEmail(0);
    expect(email.to).toBe(account.email);
    expect(email.name).toBe("Test Owner");
    expect(email.code).toMatch(/^\d{6}$/);
    expect(email.expiresInMinutes).toBe(10);
    expect(response.body).not.toContain(`"${email.code}"`);

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEmailCodeHash).toBe(hashEmailMfaCode(email.code));
    expect(stored.mfaEmailCodeHash).not.toBe(email.code);
    expect(stored.mfaEmailCodeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.mfaEmailCodeExpiresAt).toBeTruthy();
    expect(stored.mfaEmailCodeAttempts).toBe(0);

    const verify = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: "203.0.113.20",
      payload: {
        challengeToken: body.challengeToken,
        code: email.code,
      },
    });
    expect(verify.statusCode).toBe(200);
    const session = verify.json() as { accessToken?: string };
    expect(session.accessToken).toEqual(expect.any(String));
    expect(verify.body).not.toContain(`"${email.code}"`);

    const cleared = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(cleared.mfaEmailCodeHash).toBeNull();
    expect(cleared.mfaEmailCodeExpiresAt).toBeNull();
    expect(cleared.mfaEmailCodeAttempts).toBe(0);

    const logged = await prisma.auditLog.findFirst({
      where: { action: "auth.mfa_verified", actorId: account.userId },
    });
    expect(logged).toBeTruthy();
  });

  it("stores an email code on login without calling Studio when unconfigured", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableEmailOnlyMfa(account.userId);

    const response = await login(account.email, "203.0.113.21");
    expect(response.statusCode).toBe(200);
    expect(response.json().mfaRequired).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEmailCodeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.mfaEmailCodeExpiresAt).toBeTruthy();
    expect(stored.mfaEmailCodeAttempts).toBe(0);
  });

  it("returns 502 and clears the stored code when email delivery fails", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableEmailOnlyMfa(account.userId);
    configureStudio();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: "INTERNAL" } }, 500),
    );

    const response = await login(account.email, "203.0.113.22");
    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe("BAD_GATEWAY");
    expect(response.json().error.message).toBe(
      "Could not send verification code",
    );

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEmailCodeHash).toBeNull();
    expect(stored.mfaEmailCodeExpiresAt).toBeNull();
    expect(stored.mfaEmailCodeAttempts).toBe(0);
  });

  it("counts wrong email codes and locks out after five attempts", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableEmailOnlyMfa(account.userId);
    await setEmailCode(account.userId, "123456");
    const challengeToken = await createMfaChallenge(account.userId);

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const wrong = await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/verify",
        remoteAddress: "203.0.113.23",
        payload: { challengeToken, code: "000000" },
      });
      expect(wrong.statusCode).toBe(401);
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: account.userId },
      });
      expect(stored.mfaEmailCodeAttempts).toBe(attempt);
      expect(stored.mfaEmailCodeHash).toBeTruthy();
    }

    const fifth = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: "203.0.113.23",
      payload: { challengeToken, code: "000000" },
    });
    expect(fifth.statusCode).toBe(401);

    const locked = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(locked.mfaEmailCodeHash).toBeNull();
    expect(locked.mfaEmailCodeExpiresAt).toBeNull();
    expect(locked.mfaEmailCodeAttempts).toBe(0);

    const afterLockout = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: "203.0.113.23",
      payload: { challengeToken, code: "123456" },
    });
    expect(afterLockout.statusCode).toBe(401);
  });

  it("rejects and clears an expired email code", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableEmailOnlyMfa(account.userId);
    await setEmailCode(account.userId, "123456", {
      expiresAt: new Date(Date.now() - 1_000),
    });
    const challengeToken = await createMfaChallenge(account.userId);

    const verify = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      remoteAddress: "203.0.113.24",
      payload: { challengeToken, code: "123456" },
    });
    expect(verify.statusCode).toBe(401);

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEmailCodeHash).toBeNull();
    expect(stored.mfaEmailCodeExpiresAt).toBeNull();
    expect(stored.mfaEmailCodeAttempts).toBe(0);
  });

  it("emails a code through website Studio on website handoff", async () => {
    const account = await registerAccount(app, {
      email: "handoff-mfa@example.com",
      password: PASSWORD,
    });
    await enableEmailOnlyMfa(account.userId);
    configureStudio();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        websiteUserId: "website-user-1",
        email: account.email,
        name: "Handoff Owner",
        isVerified: true,
        crmAccess: true,
        expiresAt: "2026-11-23T00:01:00.000Z",
      }),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ sent: true }));

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/website/handoff",
      remoteAddress: "203.0.113.25",
      payload: { code: "handoff-code-0123456789abcdef" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      mfaRequired?: boolean;
      challengeToken?: string;
    };
    expect(body.mfaRequired).toBe(true);
    expect(body.challengeToken).toEqual(expect.any(String));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(firstUrl).toBe(`${STUDIO_URL}/api/studio/sso/consume`);
    const email = sentEmail(1);
    expect(email.to).toBe(account.email);
    expect(email.code).toMatch(/^\d{6}$/);
    expect(response.body).not.toContain(`"${email.code}"`);
  });
});

describe("MFA email request", () => {
  it("requires authentication, validates the purpose, and reports 503 when unconfigured", async () => {
    const account = await registerAccount(app, { password: PASSWORD });

    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      remoteAddress: "203.0.113.50",
      payload: { purpose: "enable" },
    });
    expect(unauthenticated.statusCode).toBe(401);

    const unconfigured = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.50",
      payload: { purpose: "enable" },
    });
    expect(unconfigured.statusCode).toBe(503);
    expect(unconfigured.json().error.code).toBe("SERVICE_UNAVAILABLE");
    expect(fetchMock).not.toHaveBeenCalled();

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.51",
      payload: { purpose: "other" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    const disableWhenOff = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.51",
      payload: { purpose: "disable" },
    });
    expect(disableWhenOff.statusCode).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("emails a code and enables email-only MFA without returning the code", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    configureStudio();
    fetchMock.mockResolvedValueOnce(jsonResponse({ sent: true }));

    const requestResponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.52",
      payload: { purpose: "enable" },
    });
    expect(requestResponse.statusCode).toBe(200);
    expect(requestResponse.json()).toEqual({
      sent: true,
      expiresIn: 600,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const email = sentEmail(0);
    expect(email.to).toBe(account.email);
    expect(email.name).toBe("Test Owner");
    expect(email.code).toMatch(/^\d{6}$/);
    expect(email.expiresInMinutes).toBe(10);
    expect(requestResponse.body).not.toContain(`"${email.code}"`);

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(stored.mfaEnabled).toBe(false);
    expect(stored.mfaEmailCodeHash).toBe(hashEmailMfaCode(email.code));

    const wrong = email.code === "000000" ? "000001" : "000000";
    const rejected = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.52",
      payload: { code: wrong },
    });
    expect(rejected.statusCode).toBe(401);
    expect(rejected.body).not.toContain(`"${email.code}"`);

    const enable = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enable",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.52",
      payload: { code: email.code },
    });
    expect(enable.statusCode).toBe(200);
    expect(enable.json()).toEqual({ enabled: true });
    expect(enable.body).not.toContain(`"${email.code}"`);

    const enabled = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(enabled.mfaEnabled).toBe(true);
    expect(enabled.mfaEnabledAt).toBeTruthy();
    expect(enabled.mfaSecret).toBeNull();
    expect(enabled.mfaEmailCodeHash).toBeNull();
    expect(enabled.mfaEmailCodeExpiresAt).toBeNull();
    expect(enabled.mfaEmailCodeAttempts).toBe(0);

    const logged = await prisma.auditLog.findFirst({
      where: { action: "auth.mfa_enabled", actorId: account.userId },
    });
    expect(logged).toBeTruthy();

    const requestWhenEnabled = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.52",
      payload: { purpose: "enable" },
    });
    expect(requestWhenEnabled.statusCode).toBe(409);
  });

  it("disables email-only MFA with an emailed code and clears all MFA fields", async () => {
    const account = await registerAccount(app, { password: PASSWORD });
    await enableEmailOnlyMfa(account.userId);
    configureStudio();
    fetchMock.mockResolvedValueOnce(jsonResponse({ sent: true }));

    const requestResponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/email/request",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.53",
      payload: { purpose: "disable" },
    });
    expect(requestResponse.statusCode).toBe(200);
    expect(requestResponse.json()).toEqual({
      sent: true,
      expiresIn: 600,
    });
    const email = sentEmail(0);

    const disable = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/disable",
      headers: authHeaders(account),
      remoteAddress: "203.0.113.53",
      payload: { code: email.code },
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json()).toEqual({ enabled: false });
    expect(disable.body).not.toContain(`"${email.code}"`);

    const cleared = await prisma.user.findUniqueOrThrow({
      where: { id: account.userId },
    });
    expect(cleared.mfaEnabled).toBe(false);
    expect(cleared.mfaSecret).toBeNull();
    expect(cleared.mfaEnabledAt).toBeNull();
    expect(cleared.mfaEmailCodeHash).toBeNull();
    expect(cleared.mfaEmailCodeExpiresAt).toBeNull();
    expect(cleared.mfaEmailCodeAttempts).toBe(0);

    const logged = await prisma.auditLog.findFirst({
      where: { action: "auth.mfa_disabled", actorId: account.userId },
    });
    expect(logged).toBeTruthy();
  });
});
