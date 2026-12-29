#!/usr/bin/env bash
set -euo pipefail

script=$(cd "$(dirname "$0")" && pwd)/chromium-deps-ready.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir -p node_modules/.bin
export PATH="$tmp:$PATH"
cat > node_modules/.bin/playwright <<'CLI'
#!/usr/bin/env bash
[[ "$*" == 'install-deps --dry-run chromium' ]] || exit 2
printf '%s\n' "$PLAN"
CLI
cat > dpkg-query <<'DPKG'
#!/usr/bin/env bash
[[ "${*:4}" == 'libx11-6 libasound2t64 fonts-liberation' ]] || exit 1
printf '%s\n' "$STATES"
exit "${RESULT:-0}"
DPKG
chmod +x dpkg-query node_modules/.bin/playwright

export PLAN='sudo -- sh -c "apt-get update&& apt-get install -y --no-install-recommends libx11-6 libasound2t64 fonts-liberation"'
export STATES=$'installed\ninstalled\ninstalled'
bash "$script"
PLAN=${PLAN#sudo -- } bash "$script"
fallback() {
  if bash "$script"; then echo "Expected full installation" >&2; exit 1; fi
}
STATES=$'installed\ninstalled' fallback
STATES=$'installed\nconfig-files\ninstalled' fallback
RESULT=1 fallback
PLAN='' fallback
PLAN='apt-get install -y libx11-6' fallback
PLAN="$PLAN; touch unsafe" fallback
[[ ! -e unsafe ]]
