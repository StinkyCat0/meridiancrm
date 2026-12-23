#!/usr/bin/env bash
# Enable automatic production deploy after `git pull` on this checkout.
# Run only on the production host. Disable with:
#   git config --unset meridian.autoDeploy
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

if [ ! -x "$ROOT/scripts/deploy.sh" ]; then
  printf 'error: %s/scripts/deploy.sh must exist and be executable\n' "$ROOT" >&2
  exit 1
fi
if [ ! -x "$ROOT/.githooks/post-merge" ]; then
  printf 'error: %s/.githooks/post-merge must exist and be executable\n' "$ROOT" >&2
  exit 1
fi

git config --local core.hooksPath "$ROOT/.githooks"
git config --local meridian.autoDeploy true
printf 'Enabled pull-to-deploy for %s\n' "$ROOT"
printf 'Latest deploy log: /home/ssourin/meridian-crm-logs/deploy.log\n'
printf 'Disable with: git config --local --unset meridian.autoDeploy\n'
