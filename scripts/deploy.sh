#!/usr/bin/env bash
# Build and publish the checked-out CRM revision to the single-host production
# runtime. Only the production host should run this; local development must
# keep using its own database and dev servers.
#
# Usage: scripts/deploy.sh
#
# Environment overrides:
#   CRM_DATA_DIR       production data directory (default: /home/ssourin/meridian-crm-data)
#   CRM_ENV_FILE       runtime secrets file, mode 600 (default: $CRM_DATA_DIR/crm.env)
#   CRM_DB_PATH        SQLite database path (default: $CRM_DATA_DIR/meridian.db)
#   WEB_ROOT           nginx document root (default: /usr/share/nginx/crm.meridianstudios.org)
#   PM2_NAME           PM2 process name (default: meridian-crm)
#   API_PORT           loopback API port (default: 4000)
#   NGINX_CHECK_URL    local nginx check URL (default: http://[::1]/, matching cloudflared localhost)
#   DEPLOY_RUN_TESTS   set to 1 to run the full test suite on the host (default: 0; PR CI is the test gate)
#   DEPLOY_APPROVE_MIGRATIONS  set to 1 only after manual review to apply pending Prisma migrations;
#                      pending migrations otherwise abort before live changes
#   ALLOW_NON_MAIN     set to 1 to deploy a non-main branch intentionally
#
# Safety properties:
#   - refuses to deploy dirty tracked files or a non-main branch
#   - verifies the production secret file is private before doing anything
#   - serializes deploys with a lock so concurrent pulls cannot race
#   - runs typechecks and builds before publishing (host tests opt-in; PR CI is
#     the test gate), backs up SQLite (WAL-safe), stops PM2 around approved
#     migrations, and checks API + nginx health after restart
#   - pending Prisma migrations abort before live service, web files, or DB changes
#   - never runs sudo, never edits nginx config, never binds a public port
set -euo pipefail
unset uid
umask 022

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

DATA_DIR="${CRM_DATA_DIR:-/home/ssourin/meridian-crm-data}"
ENV_FILE="${CRM_ENV_FILE:-$DATA_DIR/crm.env}"
DB_PATH="${CRM_DB_PATH:-$DATA_DIR/meridian.db}"
WEB_ROOT="${WEB_ROOT:-/usr/share/nginx/crm.meridianstudios.org}"
WEB_ROOT="${WEB_ROOT%/}"
PM2_NAME="${PM2_NAME:-meridian-crm}"
API_PORT="${API_PORT:-4000}"
NGINX_CHECK_URL="${NGINX_CHECK_URL:-http://[::1]/}"
ECOSYSTEM="${ECOSYSTEM:-$ROOT/deploy/pm2/crm.config.cjs}"
DEPLOY_LOCK="${DEPLOY_LOCK:-$DATA_DIR/deploy.lock}"

die() {
  printf 'deploy: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '==> %s\n' "$*"
}

command -v node >/dev/null 2>&1 || die "node is not installed"
command -v npm >/dev/null 2>&1 || die "npm is not installed"
command -v pm2 >/dev/null 2>&1 || die "pm2 is not installed"
command -v curl >/dev/null 2>&1 || die "curl is not installed"
command -v rsync >/dev/null 2>&1 || die "rsync is not installed"
command -v flock >/dev/null 2>&1 || die "flock is not installed"

BRANCH="$(git symbolic-ref --short -q HEAD || true)"
if [ "${ALLOW_NON_MAIN:-0}" != "1" ] && [ "$BRANCH" != "main" ]; then
  die "refusing to deploy branch '${BRANCH:-detached}'; pull main first"
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  die "tracked working tree changes are present; commit or stash before deploying"
fi

[ -d "$DATA_DIR" ] || die "production data directory not found: $DATA_DIR"
[ -w "$DATA_DIR" ] || die "production data directory is not writable: $DATA_DIR"
[ -f "$ENV_FILE" ] || die "runtime env file not found: $ENV_FILE"
ENV_MODE="$(stat -c '%a' "$ENV_FILE")"
case "$ENV_MODE" in
  600|400) ;;
  *) die "runtime env file $ENV_FILE must be mode 600 (found $ENV_MODE)" ;;
esac
[ -f "$DB_PATH" ] || die "production database not found: $DB_PATH"
if [ -z "$WEB_ROOT" ] || [ "$WEB_ROOT" = "/" ]; then
  die "refusing to deploy to the filesystem root"
fi
if [ "${ALLOW_CUSTOM_WEB_ROOT:-0}" != "1" ] && [[ "$WEB_ROOT" != *crm.meridianstudios* ]]; then
  die "WEB_ROOT ($WEB_ROOT) does not look like the Meridian CRM web root"
fi
[ -f "$ECOSYSTEM" ] || die "PM2 ecosystem config not found: $ECOSYSTEM"
[ -f "$ROOT/scripts/backup-sqlite.sh" ] || die "database backup script not found"

exec 9>"$DEPLOY_LOCK"
flock -n 9 || die "another deploy is already running"

# Install dependencies before the migration probe so a checked-out Prisma major
# upgrade runs with its matching CLI. This does not touch the live PM2 process,
# web files, or database yet.
# Test/build processes must not inherit a production shell environment. The
# PM2 config supplies production values on restart.
unset NODE_ENV JWT_SECRET WEBSITE_STUDIO_TOKEN WEBSITE_INTAKE_SECRET \
  WEBSITE_JWT_SECRET MFA_ENCRYPTION_KEY DATABASE_URL DOTENV_CONFIG_PATH
export VITE_WEBSITE_URL="${VITE_WEBSITE_URL:-https://meridianstudios.org}"

log "Deploying $(git rev-parse --short HEAD) ($BRANCH)"

LOCK_HASH="$(sha256sum package-lock.json | awk '{print $1}')"
LOCK_STATE="$DATA_DIR/.deploy-package-lock-sha256"
NEED_INSTALL=0
if [ ! -d node_modules ] || [ ! -f "$LOCK_STATE" ] || [ "$(cat "$LOCK_STATE" 2>/dev/null || true)" != "$LOCK_HASH" ]; then
  NEED_INSTALL=1
fi
if [ "$NEED_INSTALL" = "1" ]; then
  log "Installing dependencies for package-lock.json"
  npm ci --no-audit --no-fund
  printf '%s\n' "$LOCK_HASH" > "$LOCK_STATE"
else
  log "Dependencies already match package-lock.json"
fi

MIGRATIONS_PENDING=0
set +e
DB_PATH="$DB_PATH" PRISMA_SCHEMA="$ROOT/apps/api/prisma/schema.prisma" \
  "$ROOT/scripts/check-pending-migrations.sh"
MIGRATION_CHECK=$?
set -e
case "$MIGRATION_CHECK" in
  0)
    ;;
  3)
    if [ "${DEPLOY_APPROVE_MIGRATIONS:-0}" != "1" ]; then
      die "pending Prisma migrations detected; live service, web files, and database were not changed. Review and apply them manually, or rerun with DEPLOY_APPROVE_MIGRATIONS=1 after approval"
    fi
    MIGRATIONS_PENDING=1
    log "Pending Prisma migrations explicitly approved by DEPLOY_APPROVE_MIGRATIONS=1"
    ;;
  *)
    die "could not determine Prisma migration status; live service, web files, and database were not changed"
    ;;
esac

log "Generating Prisma client"
"$ROOT/node_modules/.bin/prisma" generate \
  --schema "$ROOT/apps/api/prisma/schema.prisma" \
  --config "$ROOT/apps/api/prisma.config.ts"

# Preserve ignored build output so a failed local build cannot damage a running
# PM2 process's files on disk.
DIST_STAGE="$(mktemp -d)"
STAGE=""
cleanup() {
  rm -rf "$DIST_STAGE"
  if [ -n "$STAGE" ]; then
    rm -rf "$STAGE"
  fi
}
trap cleanup EXIT HUP INT TERM
for dist in apps/api/dist apps/web/dist; do
  if [ -d "$ROOT/$dist" ]; then
    mkdir -p "$DIST_STAGE/$dist"
    cp -a "$ROOT/$dist/." "$DIST_STAGE/$dist/"
  fi
done
restore_local_dist() {
  for dist in apps/api/dist apps/web/dist; do
    rm -rf "$ROOT/$dist"
    if [ -d "$DIST_STAGE/$dist" ]; then
      mkdir -p "$ROOT/$dist"
      cp -a "$DIST_STAGE/$dist/." "$ROOT/$dist/"
    fi
  done
}

if [ "${DEPLOY_RUN_TESTS:-0}" = "1" ]; then
  log "Running tests"
  if ! npm run test; then
    restore_local_dist
    die "tests failed; live services were not touched"
  fi
else
  log "Skipping host tests (required PR CI Verify gate runs them; set DEPLOY_RUN_TESTS=1 to run locally)"
fi
log "Running typechecks"
if ! npm run typecheck; then
  restore_local_dist
  die "typechecks failed; live services were not touched"
fi
log "Building API and web"
if ! npm run build; then
  restore_local_dist
  die "build failed; live services were not touched"
fi
[ -f "$ROOT/apps/api/dist/server.js" ] || die "API build did not produce apps/api/dist/server.js"
[ -f "$ROOT/apps/web/dist/index.html" ] || die "web build did not produce apps/web/dist/index.html"
[ -d "$ROOT/apps/web/dist/assets" ] || die "web build did not produce apps/web/dist/assets"
node --check "$ROOT/deploy/pm2/crm.config.cjs"

EXPECTED_SCRIPT="$(cd "$ROOT/apps/api" && pwd -P)/dist/server.js"
CURRENT_SCRIPT="$(pm2 jlist 2>/dev/null | node -e '
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    try {
      const proc = JSON.parse(raw).find((entry) => entry.name === process.argv[1]);
      process.stdout.write((proc && proc.pm2_env && proc.pm2_env.pm_exec_path) || "");
    } catch {
      process.stdout.write("");
    }
  });
' "$PM2_NAME" || true)" || true

log "Backing up SQLite database"
DB_PATH="$DB_PATH" BACKUP_DIR="$DATA_DIR/backups" "$ROOT/scripts/backup-sqlite.sh"

PM2_WAS_PRESENT=0
if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
  PM2_WAS_PRESENT=1
fi
if [ "$PM2_WAS_PRESENT" = "1" ]; then
  log "Stopping PM2 process $PM2_NAME before SQLite migration"
  if ! pm2 stop "$PM2_NAME" >/dev/null 2>&1; then
    die "could not stop PM2 process $PM2_NAME"
  fi
  if [ "$CURRENT_SCRIPT" != "$EXPECTED_SCRIPT" ]; then
    if ! pm2 delete "$PM2_NAME" >/dev/null 2>&1; then
      die "could not remove stale PM2 process $PM2_NAME"
    fi
  fi
  sleep 1
fi

restart_previous_api() {
  if [ "$PM2_WAS_PRESENT" = "1" ]; then
    pm2 start "$ECOSYSTEM" --only "$PM2_NAME" --env production >/dev/null 2>&1 ||
      log "warning: could not restart previous API process"
  fi
}

if [ "$MIGRATIONS_PENDING" = "1" ]; then
  log "Applying approved Prisma migrations"
  if ! DATABASE_URL="file:$DB_PATH" "$ROOT/node_modules/.bin/prisma" migrate deploy \
    --schema "$ROOT/apps/api/prisma/schema.prisma" \
    --config "$ROOT/apps/api/prisma.config.ts"; then
    restore_local_dist
    restart_previous_api
    die "Prisma migration failed; previous API build restored"
  fi
else
  log "No pending Prisma migrations; migration step skipped"
fi

log "Starting PM2 process $PM2_NAME"
if ! pm2 start "$ECOSYSTEM" --only "$PM2_NAME" --env production; then
  restore_local_dist
  restart_previous_api
  pm2 logs "$PM2_NAME" --nostream --lines 30 2>&1 || true
  die "PM2 start failed"
fi

log "Waiting for loopback API health"
HEALTHY=0
for _ in $(seq 1 20); do
  BODY="$(curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:${API_PORT}/api/v1/health" 2>/dev/null || true)"
  if printf '%s' "$BODY" | grep -q '"status":"ok"' && printf '%s' "$BODY" | grep -q '"database":"up"'; then
    HEALTHY=1
    break
  fi
  sleep 1
done
if [ "$HEALTHY" != "1" ]; then
  pm2 logs "$PM2_NAME" --nostream --lines 30 2>&1 || true
  pm2 delete "$PM2_NAME" >/dev/null 2>&1 || true
  restore_local_dist
  restart_previous_api
  die "API health check did not return 200/ok within 20s; previous API build restored"
fi

EXPECTED_ASSET="$(grep -oE 'assets/index-[^"]+\.js' "$ROOT/apps/web/dist/index.html" | head -1 || true)"
[ -n "$EXPECTED_ASSET" ] || die "could not identify the built web entry asset"

STAGE="$(mktemp -d)"
cp -a "$ROOT/apps/web/dist/." "$STAGE/"
chmod -R a+rX "$STAGE"
[ -f "$STAGE/index.html" ] || die "staged web build is missing index.html"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
WEB_BACKUP="${WEB_ROOT}.backup-${TIMESTAMP}"
BACKUP_CREATED=0
install -d "$WEB_ROOT"
if [ -d "$WEB_ROOT" ] && [ -n "$(ls -A "$WEB_ROOT" 2>/dev/null)" ]; then
  cp -a "$WEB_ROOT" "$WEB_BACKUP"
  BACKUP_CREATED=1
fi

restore_web() {
  if [ "$BACKUP_CREATED" = "1" ] && [ -d "$WEB_BACKUP" ]; then
    rsync -a --delete "$WEB_BACKUP/" "$WEB_ROOT/" || true
    log "restored previous web build from $WEB_BACKUP"
  fi
}

log "Publishing web build to $WEB_ROOT"
# Do not --delete: keep old hashed assets and PWA workbox files for browsers
# that still hold the previous index.html. New index.html is overwritten.
if ! rsync -a --delay-updates --chmod=F644,D755 "$STAGE/" "$WEB_ROOT/"; then
  restore_web
  die "web publish failed; previous web build restored"
fi

log "Checking nginx serves the new index"
SERVED_HTML="$(curl --noproxy '*' -g -fsS --max-time 3 -H 'Host: crm.meridianstudios.org' "$NGINX_CHECK_URL" 2>/dev/null || true)"
if ! printf '%s' "$SERVED_HTML" | grep -Fq "$EXPECTED_ASSET"; then
  restore_web
  die "nginx did not serve the new entry asset $EXPECTED_ASSET"
fi

pm2 save >/dev/null 2>&1 || log "warning: pm2 save failed"

log "Deployed $BRANCH at $(git rev-parse --short HEAD)"
if [ "$BACKUP_CREATED" = "1" ]; then
  log "Web backup retained at $WEB_BACKUP"
fi
