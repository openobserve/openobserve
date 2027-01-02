#!/usr/bin/env bash
set -euo pipefail

# Only skip apt when the pinned Playwright CLI lists a complete, recognizable install command.
cmd=$(./node_modules/.bin/playwright install-deps --dry-run chromium)
pattern='^(sudo -- )?sh -c "apt-get update&& apt-get install -y --no-install-recommends( [a-z0-9][a-z0-9.+-]+)+"$'
[[ "$cmd" =~ $pattern ]] || exit 1
packages=${cmd##*--no-install-recommends }
read -ra names <<< "${packages%\"}"
status=$(dpkg-query -W -f='${db:Status-Status}\n' -- "${names[@]}")
[[ "$status" == "$(printf 'installed\n%.0s' "${names[@]}")" ]]
