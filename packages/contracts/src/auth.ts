import { z } from "zod";
import { BUSINESS_TYPES, ROLES } from "./enums.js";
import { emailSchema, optionalText, optionalUrl } from "./common.js";
import type { PublicUser, WorkspaceSummary } from "./entities.js";

export const passwordSchema = z
  .string()
  .min(10, "Password must be at least 10 characters")
  .max(200)
  .regex(/[a-zA-Z]/, "Password must contain a letter")
  .regex(/[0-9]/, "Password must contain a number");

export const registerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: emailSchema,
  password: passwordSchema,
  workspaceName: z.string().trim().min(2).max(80),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
});

export const mfaChallengeSchema = z.object({
  mfaRequired: z.literal(true),
  challengeToken: z.string().min(20).max(4000),
  expiresIn: z.number(),
});
export type MfaChallenge = z.infer<typeof mfaChallengeSchema>;

export const mfaVerifySchema = z.object({
  challengeToken: z.string().min(20).max(4000),
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code"),
});
export type MfaVerifyInput = z.infer<typeof mfaVerifySchema>;

export const mfaCodeSchema = z.object({
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code"),
});
export type MfaCodeInput = z.infer<typeof mfaCodeSchema>;

export const mfaEmailRequestSchema = z.object({
  purpose: z.enum(["enable", "disable"]),
});
export type MfaEmailRequestInput = z.infer<typeof mfaEmailRequestSchema>;

export interface MfaEmailSent {
  sent: true;
  expiresIn: number;
}

export const websiteExchangeSchema = z.object({
  token: z.string().min(20).max(4000),
});
export type WebsiteExchange = z.infer<typeof websiteExchangeSchema>;

export const acceptInviteSchema = z.object({
  token: z.string().min(20).max(500),
  name: z.string().trim().min(2).max(80).optional(),
  password: z.string().min(10).max(200).optional(),
});

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  avatarUrl: optionalUrl,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(10).max(200),
});

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

export interface ForgotPasswordResponse {
  sent: true;
}

export const resetPasswordSchema = z.object({
  token: z.string().min(20).max(500),
  password: passwordSchema,
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

export const workspaceUpdateSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  currency: z.enum(["USD", "EUR", "GBP", "CAD", "AUD", "JPY"]).optional(),
  businessType: z.enum(BUSINESS_TYPES).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  serviceArea: optionalText(160),
  depotLatitude: z.coerce.number().min(-90).max(90).nullable().optional(),
  depotLongitude: z.coerce.number().min(-180).max(180).nullable().optional(),
});

export interface AuthSession {
  accessToken: string;
  expiresIn: number;
  user: PublicUser;
  workspace: WorkspaceSummary;
  role: (typeof ROLES)[number];
}

export interface MfaStatus {
  enabled: boolean;
}

export interface MfaSetup {
  secret: string;
  otpauthUrl: string;
}

export interface MeResponse {
  user: PublicUser;
  workspace: WorkspaceSummary;
  role: (typeof ROLES)[number];
  members: number;
}
