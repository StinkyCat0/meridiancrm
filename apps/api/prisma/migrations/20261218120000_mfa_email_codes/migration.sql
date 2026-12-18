-- Email-delivered MFA codes. Additive: existing TOTP columns remain for compatibility.
ALTER TABLE "User" ADD COLUMN "mfaEmailCodeHash" TEXT;
ALTER TABLE "User" ADD COLUMN "mfaEmailCodeExpiresAt" DATETIME;
ALTER TABLE "User" ADD COLUMN "mfaEmailCodeAttempts" INTEGER NOT NULL DEFAULT 0;
