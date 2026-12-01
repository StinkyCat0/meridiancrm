#!/usr/bin/env bash
# Bootstrap the production CRM owner without putting the password in shell
# history or process arguments. Run after migrations and after crm.env exists.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

: "${OWNER_EMAIL:?set OWNER_EMAIL to the website staff email}"
: "${WORKSPACE_NAME:?set WORKSPACE_NAME}"
: "${WORKSPACE_SLUG:?set WORKSPACE_SLUG}"
OWNER_NAME="${OWNER_NAME:-Workspace Owner}"

printf 'Owner password (hidden): '
IFS= read -r -s OWNER_PASSWORD
printf '\n'

if [ "${#OWNER_PASSWORD}" -lt 10 ]; then
  echo "error: password must be at least 10 characters" >&2
  unset OWNER_PASSWORD
  exit 1
fi

# An interactive shell may export stale production secrets; the deployment
# env file must be the source of truth for this one-off script.
unset JWT_SECRET WEBSITE_STUDIO_TOKEN WEBSITE_INTAKE_SECRET WEBSITE_JWT_SECRET

export OWNER_EMAIL OWNER_NAME OWNER_PASSWORD WORKSPACE_NAME WORKSPACE_SLUG
export DATABASE_URL="${DATABASE_URL:-file:/home/ssourin/meridian-crm-data/meridian.db}"
export DOTENV_CONFIG_PATH="${DOTENV_CONFIG_PATH:-/home/ssourin/meridian-crm-data/crm.env}"
export NODE_ENV=production

cd "$ROOT"
npx tsx apps/api/scripts/create-owner.ts
unset OWNER_PASSWORD
