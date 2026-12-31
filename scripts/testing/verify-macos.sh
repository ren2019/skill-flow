#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "Native verification requires macOS." >&2
  exit 1
fi

cd "$(dirname "$0")/../.."
revision="$(git rev-parse --verify HEAD)"
if ! git diff --quiet HEAD --; then
  echo "Commit or set aside tracked changes before verifying HEAD." >&2
  exit 1
fi

work="$(mktemp -d /tmp/skill-flow-verify.XXXXXXXX)"
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/src" "$work/home" "$work/tmp"
git archive "$revision" | tar -xf - -C "$work/src"

export npm_config_cache="$(npm config get cache)"
export HOME="$work/home" TMPDIR="$work/tmp" SKILL_FLOW_STATE_ROOT="$work/state"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export VITEST_MAX_WORKERS=2

cd "$work/src"
echo "Verifying $revision on macOS $(sw_vers -productVersion) ($(uname -m))"
echo "Node $(node --version), npm $(npm --version), $(git --version)"
swift --version
sqlite3 --version
for script in scripts/release/*.sh scripts/testing/*.sh; do
  bash -n "$script"
done
npm ci --prefer-offline --no-audit --no-fund
npm run check
bash scripts/testing/smoke-desktop-updater.sh
echo "macOS verification passed for $revision"
