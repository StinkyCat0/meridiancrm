# CRM live hardening and safe website coupling

## Context

The website and CRM must stay in dual mode: `meridianstudios.org/login` authenticates against the website's MongoDB/bcrypt/JWT users; verified staff with `access.canAccessCrm` are handed to the CRM at `crm.meridianstudios.org`; customers stay on the website. The CRM is the staff backend, not a replacement for the customer account/chat backend.

A critical containment issue exists. The local website API started during this session is bound to `127.0.0.1:2000`, which nginx proxies for the live site. The live `/api` is therefore currently served by that local process against the local MongoDB on `27018`, while PM2 `meridian-backend` still points at the missing `/home/ssourin/meridian-project/backend/server.js`. Evidence: live `/api/demos` returns the local seed counts (24/17/12/8), live `/api/health` uptime matches the local process, and `ss` shows only the local PID on `2000`. This must be corrected before any UI polish or deployment.

The production `apps/api/.env` currently points `MONGO_URI` at `127.0.0.1:27017/meridian`, and no process listens on 27017. That is why the website API was broken and why the accidental local API on 2000 appeared to work. Production must use the real managed MongoDB account (TLS URI, dedicated database user, IP allowlist, backups), not localhost. Local development continues to use `mongodb://127.0.0.1:27018/...`. No production MongoDB data is copied or seeded; the CRM never opens MongoDB: it calls the website API through `WEBSITE_STUDIO_URL`, so the CRM automatically sees the production database once that URL points at the production API.

## Approach

### Phase 0 — contain the live port collision

1. Stop only the two local services started in this session:
   - `proc://website-smoke/kill` (fallback: find the PID on `127.0.0.1:2000` whose cwd is `/home/ssourin/meridian-project` and whose command is `node apps/api/server.js`, then `kill <pid>`). Never use `fuser -k 2000/tcp`.
   - `proc://crm-api-dev/kill` (it is bound to `0.0.0.0:4000` and exposes dev SQLite on the LAN).
   - Verify `ss -ltnp | grep -E ':2000|:4000'` shows no listeners. The public API is intentionally down at this point.

2. Back up PM2 and nginx state before restoring production:
   - `cp ~/.pm2/dump.pm2 ~/.pm2/dump.pm2.pre-crm-studio-$(date +%Y%m%d-%H%M%S)` if the dump exists.
   - `sudo cp /etc/nginx/conf.d/meridianstudios.org.conf /etc/nginx/conf.d/meridianstudios.org.conf.pre-crm-studio-$(date +%Y%m%d-%H%M%S)`.

2b. Configure the real production MongoDB before starting any API:

- Back up the current env: `cp apps/api/.env apps/api/.env.pre-managed-mongo-$(date +%Y%m%d-%H%M%S)` and `chmod 600` the copy.
- Replace `MONGO_URI` in `apps/api/.env` with the managed production URI (Atlas or equivalent, `mongodb+srv://`, TLS, `retryWrites=true&w=majority`, database `meridian`). Enter it locally; never paste it into chat, a commit, a log, or a terminal command that echoes it.
- Use a dedicated database user with `readWrite` on `meridian` only. Add the host's current egress IP to the cluster allowlist; do not use `0.0.0.0/0` unless the provider enforces separate network controls.
- Verify without printing the URI:
  `set -a; . apps/api/.env; set +a; node -e 'const u=new URL(process.env.MONGO_URI); if(["127.0.0.1","localhost"].includes(u.hostname)) { console.error("MONGO_URI is still local"); process.exit(1); } console.log("mongo host verified");'`
  and `mongosh "$MONGO_URI" --quiet --eval 'db.runCommand({ping:1})'` (expect `{ ok: 1 }`).
- Take a provider snapshot (Atlas) or `mongodump` before any write. Record the snapshot/backup timestamp.
- If the managed database already contains the real website users/messages/chat, use it unchanged. If the chosen staff account is not verified or lacks CRM access, update only that record after the snapshot:
  `mongosh "$MONGO_URI" --quiet --eval 'db.users.updateOne({email:"<real-staff-email>"},{$set:{isVerified:true,"access.canAccessCrm":true,"access.canLogin":true}})'`.
  If the managed database is empty, do not run `seed:demo`; after the API starts, create or update the real admin with `ADMIN_EMAIL`/`ADMIN_PASSWORD` via `npm run seed:admin -w @meridian/website-api`, which sets `role=admin`, `isVerified=true`, `access.canAccessCrm=true`. Use the real staff email that will map to the CRM owner.
- If the managed URI cannot be reached, stop here: keep the API down and do not start a local-Mongo process on 2000.

3. Restore the real website API from the current repo under PM2:
   - Confirm `apps/api/.env` contains non-empty `MONGO_URI`, `JWT_SECRET`, `FRONTEND_URL`, and `EMAIL_*`; do not print their values. The new `MONGO_URI` host must not be localhost.
   - From `/home/ssourin/meridian-project`: `pm2 delete meridian-backend || true`, then
     `pm2 start deploy/pm2/ecosystem.config.cjs --only meridian-backend --env production`,
     then `pm2 save`.
   - The ecosystem file sets `NODE_ENV=production`, `HOST=127.0.0.1`, `PORT=2000`, `TRUST_PROXY=1`, cwd `apps/api`.
   - Verify `curl -fsS http://127.0.0.1:2000/api/health` returns 200 with `"database":"up"` and `pm2 describe meridian-backend` shows `pm_exec_path` ending in `/apps/api/server.js`.
   - Verify production data is live, not local: `curl -fsS https://meridianstudios.org/api/demos` must not return the local counts `24/17/12/8`; expected production counts are zero or real production history. If local counts persist, stop and repeat PID discovery.
   - Do not run `npm run seed:demo`, `seed:admin`, or any write script against production.

4. Block the public Studio service API at nginx:
   - In both server blocks of `/etc/nginx/conf.d/meridianstudios.org.conf`, add before the existing `/api/` location:
     `location ^~ /api/studio { return 404; }`
   - `sudo nginx -t && sudo systemctl reload nginx`.
   - Verify public `https://meridianstudios.org/api/studio/overview` returns 404; loopback `curl -sS -o /dev/null -w '%{http_code}' -H 'x-meridian-studio-token: invalid' http://127.0.0.1:2000/api/studio/overview` returns 401. The CRM will use the loopback URL directly.

5. Isolate local development from live ports:
   - `apps/web/vite.config.js` (website): add
     `const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:2000';`
     and use `apiProxyTarget` for the `/api`, `/socket.io`, and `/uploads` proxy targets.
   - `apps/api/server.js` (website): before `start()` in the `require.main === module` block, refuse to bind a local Mongo API to port 2000:
     ```js
     const localMongo = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(
       process.env.MONGO_URI || "",
     );
     const requestedPort = Number.parseInt(process.env.PORT || "2000", 10);
     if (
       process.env.NODE_ENV !== "production" &&
       requestedPort === 2000 &&
       localMongo &&
       process.env.ALLOW_LOCAL_PORT_2000 !== "1"
     ) {
       console.error(
         "Refusing to bind a local Mongo API to live port 2000; use PORT=2100.",
       );
       process.exit(1);
     }
     ```
   - Create/update ignored `apps/web/.env.development.local`:
     `VITE_API_PROXY_TARGET=http://127.0.0.1:2100`, `VITE_CRM_URL=http://localhost:5173`, `VITE_DEV_LOGIN_EMAIL=demo@meridian.studio`, `VITE_DEV_LOGIN_PASSWORD=Meridian2026!`.
   - `apps/api/src/config.ts` (CRM): change `host` to
     `process.env.HOST ?? (isProduction ? "0.0.0.0" : "127.0.0.1")`.
   - Restart local services on isolated ports with explicit env:
     - Website API:
       `MONGO_URI=mongodb://127.0.0.1:27018/meridian_smoke STUDIO_API_TOKEN=local-studio-token-0123456789-abcdefghijklmnop CRM_URL=http://localhost:5173 FRONTEND_URL=http://localhost:5174 JWT_SECRET=local-website-jwt-secret-0123456789abcdef EMAIL_ENABLED=false NODE_ENV=development PORT=2100 HOST=127.0.0.1 node apps/api/server.js`
     - Website Vite: `VITE_API_PROXY_TARGET=http://127.0.0.1:2100 npm run dev -w @meridian/website-web -- --port 5174`.
     - CRM API: `DATABASE_URL=file:./dev.db JWT_SECRET=local-crm-jwt-secret-0123456789abcdef COOKIE_SECURE=0 NODE_ENV=development CORS_ORIGINS=http://localhost:5173 WEBSITE_STUDIO_URL=http://127.0.0.1:2100 WEBSITE_STUDIO_TOKEN=local-studio-token-0123456789-abcdefghijklmnop WEBSITE_PUBLIC_URL=http://localhost:5174 HOST=127.0.0.1 PORT=4000 npm start` from the CRM repo root.
     - CRM Vite stays `5173` proxying `127.0.0.1:4000`.
   - Verify `ss -ltnp`: 2000 is the PM2 production API only; 2100 is local website API; 4000 is loopback CRM; 5173/5174 are browsers. Re-run the dev login → handoff → Studio flow against `http://localhost:5174/login`.

### Phase 1 — production configuration and safety

6. Website production `apps/api/.env` additions (do not print values):
   - `CRM_URL=https://crm.meridianstudios.org`
   - `STUDIO_API_TOKEN=<openssl rand -base64 48>`
   - `CRM_INTAKE_URL=http://127.0.0.1:4000/api/v1/public/intake`
   - `CRM_INTAKE_SECRET=<openssl rand -base64 48>`
   - Keep `MONGO_URI`, `JWT_SECRET`, `EMAIL_*` unchanged. Keep `FRONTEND_URL=https://meridianstudios.org,https://www.meridianstudios.org`.
   - `pm2 reload meridian-backend --update-env` after editing. Verify health.

7. CRM environment separation:
   - Change `apps/api/src/config.ts` from `import "dotenv/config";` to:
     ```ts
     import dotenv from "dotenv";
     dotenv.config({ path: process.env.DOTENV_CONFIG_PATH || ".env" });
     ```
   - Create `/home/ssourin/meridian-crm-data/` mode 700 and `/home/ssourin/meridian-crm-logs/`.
   - Create `/home/ssourin/meridian-crm-data/crm.env` mode 600 with:
     `JWT_SECRET=<openssl rand -base64 48>`, `WEBSITE_STUDIO_TOKEN=<same value as website STUDIO_API_TOKEN>`,
     `WEBSITE_INTAKE_SECRET=<same value as website CRM_INTAKE_SECRET>`,
     `WEBSITE_INTAKE_WORKSPACE_SLUG=<owner workspace slug>`, `WEBSITE_JWT_SECRET=`.
   - Set `DOTENV_CONFIG_PATH=/home/ssourin/meridian-crm-data/crm.env` in the CRM PM2 config.
   - Production non-secret values: `NODE_ENV=production`, `HOST=127.0.0.1`, `PORT=4000`, `COOKIE_SECURE=1`, `TRUST_PROXY=127.0.0.1`, `CORS_ORIGINS=https://crm.meridianstudios.org`, `SERVE_WEB=0`, `DATABASE_URL=file:/home/ssourin/meridian-crm-data/meridian.db`, `WEB_APP_URL=https://crm.meridianstudios.org`, `WEBSITE_STUDIO_URL=http://127.0.0.1:2000`, `WEBSITE_PUBLIC_URL=https://meridianstudios.org`, `ALLOW_PUBLIC_REGISTRATION=0`.
   - Leaving `WEBSITE_JWT_SECRET` empty disables the older direct JWT exchange; the one-time handoff remains enabled.

8. Disable public CRM registration in production:
   - Add to `config.ts`:
     `allowPublicRegistration: process.env.ALLOW_PUBLIC_REGISTRATION !== undefined ? process.env.ALLOW_PUBLIC_REGISTRATION === "1" : !isProduction`.
   - At the top of `POST /auth/register` in `apps/api/src/routes/auth.ts`, before parsing:
     `if (!config.allowPublicRegistration) throw forbidden("Public registration is disabled");`
   - Add `ALLOW_PUBLIC_REGISTRATION=1` with a comment to `apps/api/.env.example`.

9. Add a production owner bootstrap script `apps/api/scripts/create-owner.ts`:
   - Env: `OWNER_EMAIL`, `OWNER_PASSWORD` (min 10 chars), `OWNER_NAME` (default `Workspace Owner`), `WORKSPACE_NAME`, `WORKSPACE_SLUG`.
   - Upsert `User` by lowercase email with `hashPassword`; upsert workspace by slug; upsert `Membership` role `OWNER`; if the workspace has no pipeline, create `Growth` with the same six stages as auth registration. Reuse the exported `STAGE_SEEDS` from `src/routes/auth.ts` by changing its declaration to `export const STAGE_SEEDS`.
   - Print the email and workspace slug only; never print the password.
   - Run once: `DATABASE_URL=file:/home/ssourin/meridian-crm-data/meridian.db DOTENV_CONFIG_PATH=/home/ssourin/meridian-crm-data/crm.env npx tsx apps/api/scripts/create-owner.ts`.

10. Backups before first production write:
    - Website MongoDB: take a provider snapshot if the URI is managed; otherwise install `mongodb-database-tools` and run `mongodump --uri="$MONGO_URI" --archive=/home/ssourin/backups/website-$(date +%Y%m%d-%H%M).archive --gzip`. Record the path. Never print the URI.
    - CRM SQLite after creation: `DB_PATH=/home/ssourin/meridian-crm-data/meridian.db BACKUP_DIR=/home/ssourin/meridian-crm-backups scripts/backup-sqlite.sh`.
    - Keep the nginx and PM2 backups from Phase 0.

### Phase 2 — deploy the CRM at crm.meridianstudios.org

11. Add `deploy/pm2/crm.config.cjs` in the CRM repo:
    - `name: "meridian-crm"`, cwd `/home/ssourin/Projects/meridianCRM/apps/api`, `script: "dist/server.js"`, fork, one instance, restart bounds, logs in `/home/ssourin/meridian-crm-logs`.
    - `env_production` contains the non-secret values from step 7 and `DOTENV_CONFIG_PATH=/home/ssourin/meridian-crm-data/crm.env`.
    - Create the log directory with `fs.mkdirSync(..., { recursive: true, mode: 0o700 })`.

12. Add `deploy/nginx/crm.meridianstudios.org.conf` in the CRM repo:
    - One server block: `listen 127.0.0.1:80; listen [::1]:80; server_name crm.meridianstudios.org; root /usr/share/nginx/crm.meridianstudios.org; index index.html; client_max_body_size 2m;`
    - Security headers plus `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`.
    - `location /api/ { proxy_pass http://127.0.0.1:4000; proxy_http_version 1.1; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header X-Forwarded-Proto $scheme; }`
    - `location = /docs { return 404; }` and `location ^~ /docs/ { return 404; }`.
    - `location / { try_files $uri $uri/ /index.html; }`.
    - Install to `/etc/nginx/conf.d/crm.meridianstudios.org.conf`, `sudo nginx -t`, `sudo systemctl reload nginx`.

13. Cloudflare Tunnel and DNS:
    - Add public hostname `crm.meridianstudios.org` to tunnel `townhousefirsttunnel`, service `http://127.0.0.1:80`.
    - `cloudflared tunnel route dns townhousefirsttunnel crm.meridianstudios.org`.
    - Do not commit tunnel credentials. Verify `getent hosts crm.meridianstudios.org` resolves and `curl -I https://crm.meridianstudios.org` reaches nginx.

14. Prepare and start the CRM:
    - `mkdir -p /home/ssourin/meridian-crm-data /home/ssourin/meridian-crm-logs /usr/share/nginx/crm.meridianstudios.org`; chmod 700 data/log dirs.
    - `DATABASE_URL=file:/home/ssourin/meridian-crm-data/meridian.db npx prisma migrate deploy --schema apps/api/prisma/schema.prisma`.
    - Run `create-owner.ts` with the live staff website email so the handoff resolves to a CRM membership. Use a temporary password, then rotate it after first login.
    - `npm run build -w @meridian/api` and `VITE_WEBSITE_URL=https://meridianstudios.org npm run build -w @meridian/web`.
    - `rsync -a --delete apps/web/dist/ /usr/share/nginx/crm.meridianstudios.org/`.
    - `pm2 start deploy/pm2/crm.config.cjs --only meridian-crm --env production && pm2 save`.
    - Health: `curl -fsS http://127.0.0.1:4000/api/v1/health` returns 200; `curl -fsS https://crm.meridianstudios.org/api/v1/health` returns 200 through nginx.
    - Verify direct login at `https://crm.meridianstudios.org/login` and one-time handoff preview at `/login/website?code=...` only after the website web build in step 15.

15. Publish the website web build with the CRM handoff enabled:
    - `cd /home/ssourin/meridian-project && VITE_CRM_URL=https://crm.meridianstudios.org npm run deploy`.
    - The deploy script builds the SPA, backs up the existing web root, rsyncs, reloads the already-migrated PM2 API, and health-checks it. Do not set `VITE_DEV_LOGIN_*`; production builds omit the dev block.
    - If the deploy script reports the PM2 script mismatch, stop and inspect before allowing it to recreate the process.

16. Live verification:
    - `https://meridianstudios.org/login` shows the CRM-style form; no dev button.
    - Login with a verified staff account whose email has a CRM membership and `access.canAccessCrm`; the browser lands on `crm.meridianstudios.org/app/studio` after Continue.
    - Studio overview shows live website accounts/inquiries/chat, not the local demo users. `/api/demos` is production data, not 24/17/12/8.
    - Submit a contact form and confirm a CRM lead/inquiry appears; this requires `CRM_INTAKE_URL`/secret and the owner workspace pipeline.
    - Direct CRM login works; `/docs` returns 404; public `/api/studio/*` returns 404; loopback Studio API returns 401 with a bad token.
    - `pm2 describe meridian-crm` shows the loopback production process; `ss` shows 4000 on `127.0.0.1` only.

17. Rollback:
    - Website web: restore the newest `/usr/share/nginx/meridianstudios.org.backup-*` with `rsync -a --delete <backup>/ /usr/share/nginx/meridianstudios.org/`.
    - Website API: `pm2 reload meridian-backend --update-env` from the restored env; if the current API is failing, stop it and keep the site static rather than restarting a local Mongo API.
    - CRM: `pm2 stop meridian-crm`; remove `/etc/nginx/conf.d/crm.meridianstudios.org.conf` and reload nginx; restore the CRM SQLite backup if schema/data changed.
    - Tunnel/DNS: remove the `crm` hostname only if the CRM must be withdrawn.

### Phase 3 — local CRM polish after go-live

18. Studio overview polish in `apps/web/src/features/studio/Overview.tsx`:
    - Replace raw integration status text with human labels: `up`→`Connected`, `down`→`Unavailable`, `enabled`→`Enabled`, `disabled`→`Disabled`, `configured`→`Configured`, `missing`→`Not configured`.
    - Add a manual `Refresh` button using `overviewQuery.refetch()` and show `formatDateTime(overview.generatedAt)` as the last refreshed time.
    - Keep the existing KPI cards and quick links unchanged.

19. Studio account safety in `apps/web/src/features/studio/Accounts.tsx`:
    - When toggling `canAccessCrm` off or `isActive` off, open the existing `Modal` and require a confirm button before calling the mutation. No confirmation for granting access or reactivating.
    - Add the account email to the modal body; keep the existing toast and audit behavior.

20. Studio chat context in `apps/web/src/features/studio/Chat.tsx`:
    - Above the composer, show `Posting as {user.email}` from `useAuth()`.
    - Disable the composer when no room is selected or the room is archived/read-only; show the existing room status text.

21. Main dashboard Studio shortcut:
    - In `apps/web/src/features/dashboard/index.tsx`, wrap a new `Studio` card in `RequireRole minimum="ADMIN"`. Query `api.studio.overview()` and show website accounts, new inquiries, and chat messages with a link to `/app/studio`. If the query fails, render a muted link without counts.

## Critical files & anchors

- `/home/ssourin/meridian-project/apps/api/server.js` — `start()` and `require.main` block; add the port guard before `start()`.
- `/home/ssourin/meridian-project/apps/web/vite.config.js` — `server.proxy`; replace the three `http://127.0.0.1:2000` targets with `apiProxyTarget`.
- `/home/ssourin/Projects/meridianCRM/apps/api/src/config.ts` — dotenv import and `host` default; add `allowPublicRegistration`.
- `/home/ssourin/Projects/meridianCRM/apps/api/src/routes/auth.ts` — `STAGE_SEEDS` export and `/auth/register` guard.
- `/home/ssourin/Projects/meridianCRM/apps/web/src/features/studio/{Overview,Accounts,Chat}.tsx` and `features/dashboard/index.tsx` — Phase 3 UI only.

## Verification

- Containment: `ss -ltnp` shows no local process on 2000/4000; live `/api/demos` no longer matches local 24/17/12/8.
- Managed Mongo: `node -e` host check rejects `127.0.0.1`/`localhost`; `mongosh "$MONGO_URI" --quiet --eval 'db.runCommand({ping:1})'` returns `{ ok: 1 }`; `apps/api/.env` is mode 600; a provider snapshot or `mongodump` archive exists before the first write.
- Real account: login on `https://meridianstudios.org/login` with the managed admin/staff account succeeds; the account is `isVerified` and `access.canAccessCrm`; the local demo account does not authenticate on live.
- Production API: `curl -fsS http://127.0.0.1:2000/api/health` and `https://meridianstudios.org/api/health` return 200 `database: up`; `pm2 describe meridian-backend` points at `apps/api/server.js`.
- Public Studio block: `curl -sS -o /dev/null -w '%{http_code}' https://meridianstudios.org/api/studio/overview` = 404; loopback bad token = 401.
- Local isolation: run local website API on 2100 and local CRM on loopback 4000; dev login → handoff → Studio works from `http://localhost:5174/login`; no local data appears on 2000.
- CRM deploy: health 200 on loopback and `https://crm.meridianstudios.org`; `/docs` 404; direct login and website handoff both succeed.
- End-to-end: a real staff website login lands in Studio with live counts; a contact form creates a CRM inquiry/lead; customer login stays on the website dashboard.
- Phase 3: overview labels/refresh, account confirm modal, chat posting identity, and dashboard shortcut render without console errors; existing web typecheck/build passes.

## Assumptions & contingencies

- The real managed `MONGO_URI` is reachable from this host and is not localhost. If it is not, stop after Phase 0 and do not serve local data; fix connectivity before starting PM2.
- Initial production target is one CRM API instance with SQLite at `/home/ssourin/meridian-crm-data/meridian.db`, WAL enabled, and verified nightly backups. Do not run multiple CRM instances against that file. If HA/multiple instances are required, stop and plan a Postgres migration separately.
- The production website has at least one verified account with `access.canAccessCrm`; if not, grant it through the existing admin seed/console **after** the Mongo snapshot, then record the change.
- The host uses PM2 + nginx, not Docker. If PM2 is unavailable, use the equivalent systemd unit with the same env; do not bind publicly.
- `crm.meridianstudios.org` can be added to tunnel `townhousefirsttunnel`. If DNS/ingress is not ready, stop after the website API restoration and keep the CRM local; do not expose port 4000.
- If the current website API fails its health check after the PM2 migration, leave it stopped and restore the PM2 dump; do not fall back to a local-Mongo process on 2000.
- If the website web deploy causes any route regression, restore the web-root backup and reload nginx; the CRM subdomain remains independently revertible.
