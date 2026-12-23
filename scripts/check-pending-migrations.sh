#!/usr/bin/env bash
# Read-only Prisma migration status check used by scripts/deploy.sh.
#
# Exit codes:
#   0  database schema is up to date
#   3  one or more migrations are pending (deploy must fail closed)
#   2  status could not be determined (treat as unsafe/fail closed)
#
# This script never runs migrate deploy or writes to the database.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SCHEMA="${PRISMA_SCHEMA:-$ROOT/apps/api/prisma/schema.prisma}"
CONFIG="${PRISMA_CONFIG:-$ROOT/apps/api/prisma.config.ts}"
DB_PATH="${DB_PATH:-${CRM_DB_PATH:-/home/ssourin/meridian-crm-data/meridian.db}}"
PRISMA_BIN="${PRISMA_BIN:-$ROOT/node_modules/.bin/prisma}"

die() {
  printf 'check-pending-migrations: %s\n' "$*" >&2
  exit 2
}

[ -x "$PRISMA_BIN" ] || die "Prisma CLI not found: $PRISMA_BIN"
[ -f "$SCHEMA" ] || die "Prisma schema not found: $SCHEMA"
[ -f "$CONFIG" ] || die "Prisma config not found: $CONFIG"
[ -f "$DB_PATH" ] || die "SQLite database not found: $DB_PATH"

set +e
OUTPUT="$(DATABASE_URL="file:$DB_PATH" "$PRISMA_BIN" migrate status --schema "$SCHEMA" --config "$CONFIG" 2>&1)"
STATUS=$?
set -e
printf '%s\n' "$OUTPUT"

if [ "$STATUS" -eq 0 ] && printf '%s' "$OUTPUT" | grep -q 'Database schema is up to date'; then
  exit 0
fi
if printf '%s' "$OUTPUT" | grep -qE 'have not yet been applied|pending migration'; then
  exit 3
fi
exit 2
