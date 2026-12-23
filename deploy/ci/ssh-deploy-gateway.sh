#!/usr/bin/env bash
# Forced-command entry point for GitHub Actions production deploys.
#
# Install at /home/ssourin/.ssh/meridian-deploy-gateway.sh and reference it
# from authorized_keys with a per-repository key:
#   restrict,command="/home/ssourin/.ssh/meridian-deploy-gateway.sh website" ssh-ed25519 ... github-actions-website
#   restrict,command="/home/ssourin/.ssh/meridian-deploy-gateway.sh meridiancrm" ssh-ed25519 ... github-actions-meridiancrm
#
# The key can only request `deploy <40-hex sha>` for the commit that is
# currently origin/main for its own repository. No shell command, arbitrary
# path, existing hooks, or arbitrary ref is accepted.
set -euo pipefail
umask 027

SCOPE="${1:-}"
case "$SCOPE" in
  website)
    ROOT="/home/ssourin/meridian-project"
    LOCK="/home/ssourin/.meridian-website-deploy.lock"
    ;;
  meridiancrm)
    ROOT="/home/ssourin/Projects/meridianCRM"
    LOCK="/home/ssourin/.meridian-crm-deploy.lock"
    ;;
  *)
    printf 'deploy gateway: unknown scope\n' >&2
    exit 1
    ;;
esac

die() {
  printf 'deploy gateway (%s): %s\n' "$SCOPE" "$*" >&2
  exit 1
}

ORIGINAL="${SSH_ORIGINAL_COMMAND:-}"
if [[ ! "$ORIGINAL" =~ ^deploy[[:space:]]+([0-9a-f]{40})$ ]]; then
  die "allowed command is 'deploy <40-char main SHA>'"
fi
SHA="${BASH_REMATCH[1]}"

cd "$ROOT" 2>/dev/null || die "production checkout not found: $ROOT"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git checkout"
command -v flock >/dev/null 2>&1 || die "flock is unavailable"
exec 9>"$LOCK"
flock -n 9 || die "another deployment is already running"

BRANCH="$(git symbolic-ref --short -q HEAD || true)"
[ "$BRANCH" = "main" ] || die "production checkout must be on main (found ${BRANCH:-detached})"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  die "tracked working tree changes are present"
fi

git fetch --quiet origin main || die "could not fetch origin/main"
REMOTE_SHA="$(git rev-parse --verify --quiet refs/remotes/origin/main || true)"
[ -n "$REMOTE_SHA" ] || die "origin/main is missing"
[ "$REMOTE_SHA" = "$SHA" ] || die "requested $SHA is not origin/main ($REMOTE_SHA); refusing"

# Never let a local post-merge hook start a second deployment.
git -c core.hooksPath=/dev/null merge --ff-only --quiet "$SHA" ||
  die "could not fast-forward main to $SHA"
[ "$(git rev-parse HEAD)" = "$SHA" ] || die "checkout did not reach $SHA"

# CI deploys never inherit an explicit migration approval or non-main override.
unset DEPLOY_APPROVE_MIGRATIONS ALLOW_NON_MAIN DEPLOY_RUN_TESTS
export MERIDIAN_CI_DEPLOY=1

"$ROOT/scripts/deploy.sh"
[ "$(git rev-parse HEAD)" = "$SHA" ] || die "checkout moved during deploy"
printf 'CI deploy completed (%s %s)\n' "$SCOPE" "$SHA"
