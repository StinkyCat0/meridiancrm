# Production security status

Last verified: 2026-12-01. Scope: Meridian website, CRM, and the host bridge.

## Current controls

- **Identity:** public users live in the website's managed MongoDB database
  (`meridian_studio`). Passwords are bcrypt hashes; website sessions are short-lived
  JWTs; CRM sessions use a 15-minute access token plus a rotating httpOnly refresh
  cookie. The CRM has no login form and `POST /auth/login` is disabled unless
  `ALLOW_PASSWORD_LOGIN=1`; production leaves it unset.
- **Staff handoff:** website login mints a 32-byte one-time code, stores only its
  SHA-256 hash with a 60-second TTL, and redirects to
  `crm.meridianstudios.org/login/website`. The CRM consumes the code server-to-server
  and resolves role/workspace only from its own `Membership` table.
- **Service bridge:** `/api/studio/*` requires a 48-byte service token compared with
  `timingSafeEqual`; the public nginx path returns 404 and the CRM calls the website
  only over loopback. The browser never receives the token.
- **CRM registration:** public self-service registration is disabled in production;
  the first owner is created with `scripts/create-owner.sh`.
- **Network:** nginx listens on loopback for HTTP; Cloudflare Tunnel is the only
  public entry point. CRM API binds `127.0.0.1:4000`. TLS terminates at Cloudflare.
- **Environment:** production env files are mode 600 and outside git. In production
  `dotenv` uses `override: true`, so stale shell exports cannot replace deployed
  secrets. Secret scanning over tracked files is clean.
- **Rate limits:** website auth/contact handoff and CRM auth/Studio routes are
  rate-limited. CRM `/docs` is not publicly exposed.
- **Backups:** CRM SQLite has a systemd user timer (03:15 daily, linger enabled)
  using `scripts/backup-sqlite.sh`; the first verified snapshot is in
  `/home/ssourin/meridian-crm-backups`. Website MongoDB is managed by the provider;
  take a provider snapshot before schema-changing work.
- **MFA:** opt-in TOTP is implemented for CRM accounts. Secrets are encrypted at
  rest with AES-256-GCM using `MFA_ENCRYPTION_KEY`; sign-in returns a 5-minute
  challenge token that is not an access token until a valid 6-digit code is
  verified. Website handoff and the legacy JWT exchange enforce the same
  challenge, so a handoff cannot bypass MFA. Enabling MFA revokes existing
  refresh tokens and issues a fresh one to the device that confirmed the code.
  Existing users remain password-only until they enroll.
 - **Dependencies:** website production audit is clean after the `engine.io` and
   `ws` updates. GitHub Dependabot counts may lag npm audit and include dev-only
   advisories; review them periodically. CRM production audit is clean after the
   2026-12-24 lockfile update. The remaining CRM dev-only `workbox-build`/`glob`/
   `minimatch` advisories are blocked on an upstream workbox dependency bump;
   `npm audit fix` would downgrade build plugins rather than resolve them, so they
   are tracked without forcing a break.

## Remaining security work

1. **Dedicated Atlas database user.** The application currently authenticates as
   the existing `ssourin` user, whose password was exposed in chat. In Atlas →
   Database Access create `meridian-app` with read/write on `meridian_studio`,
   update `apps/api/.env` via `scripts/set-mongo-uri.sh`, verify with
   `NODE_ENV=production npm run verify:mongo`, then rotate/deactivate `ssourin`.
   The current user cannot create users or change its own password (`Unauthorized`).
2. **MFA enrollment.** The production owner enrolled TOTP on 2026-12-01 and the
   website handoff requires the 6-digit code. The leaked pre-enrollment owner
   password cannot create a CRM session because direct CRM login is disabled.
   Recovery codes are not implemented; a lost authenticator requires a server-side disable after
   identity verification (clear `mfaEnabled`/`mfaSecret` on the user). Keep an
   offline copy of the enrollment secret until recovery codes exist.
3. **Managed Mongo backups.** Confirm the provider snapshot schedule and retention;
   the repository does not automate Atlas backups.
4. **Website CSP.** The live site uses a report-only policy because of Stripe,
   Cloudflare Insights, Google Fonts, and demo media. Review violations, then switch
   to enforcing without weakening `script-src`.
5. **Monitoring and alerting.** PM2 restarts and the health endpoint exist, but there
   is no external uptime alert or error tracker. Add one before relying on the CRM
   for daily operations.
6. **Session revocation.** `access.canAccessCrm` is checked only at handoff. To revoke
   a staff member immediately, remove the CRM `Membership` and revoke their refresh
   tokens; rotating `WEBSITE_JWT_SECRET` blocks future JWT exchanges but does not
   revoke existing CRM sessions.

Do not commit environment files, tunnel credentials, database URIs, or tokens.
