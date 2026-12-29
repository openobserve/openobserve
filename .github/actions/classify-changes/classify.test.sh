#!/usr/bin/env bash
set -euo pipefail

unset BASE DEFAULT_BASE
export GITHUB_ACTION_PATH
GITHUB_ACTION_PATH=$(cd "$(dirname "$0")" && pwd)
run=$(sed '1,/^      run: |$/d' "$GITHUB_ACTION_PATH/action.yml")
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
export GITHUB_OUTPUT="$repo/output"
cd "$repo"
git init --bare --quiet --initial-branch=docs

blob=$(echo content | git hash-object -w --stdin)
revision() {
  echo "commit refs/heads/$1"
  echo 'committer Test <ci@example.com> 1700000000 +0000'
  echo 'data 0'
  if [[ -n $2 ]]; then echo "from refs/heads/$2"; fi
  echo "$3"
  echo
}
{
  revision start '' "M 100644 $blob src/old.rs"
  revision docs start "M 100644 $blob README.md"
  revision ui start "M 100644 $blob web/index.html"
  revision multi ui "M 100644 $blob tests/db-testing/test.py"
  revision backend start "M 100644 $blob src/new.rs"
  revision rename start 'R src/old.rs docs/old.md'
  revision workflow start "M 100644 $blob .github/workflows/unit-tests.yml
M 100644 $blob .github/workflows/db-testing.yml"
  revision shared start "M 100644 $blob config/prebuilt-ai-toolsets.json"
  revision unknown start "M 100644 $blob new-directory/file"
} | git fast-import --quiet
git update-ref refs/remotes/origin/main docs
start=$(git rev-parse start)
backend=$(git rev-parse backend)

check() {
  local event=$1 before=$2 head=$3
  shift 3
  : > "$GITHUB_OUTPUT"
  GITHUB_EVENT_NAME=$event BEFORE=$before HEAD=$(git rev-parse "$head") \
    BASE=${BASE:-} DEFAULT_BASE=${DEFAULT_BASE:-origin/main} bash -eo pipefail -c "$run" >/dev/null
  expect "$event $before -> $head" "$@"
}

expect() {
  local label=$1 expected
  shift
  for expected in "$@"; do
    if ! grep -Fxq "$expected" "$GITHUB_OUTPUT"; then
      echo "$label expected $expected" >&2
      cat "$GITHUB_OUTPUT" >&2
      exit 1
    fi
  done
}

check push "$start" docs run_unit_backend=false run_unit_ui=false run_db=false
check push "$start" multi run_unit_backend=false run_unit_ui=true run_db=true
check push "$start" rename run_unit_backend=true run_db=true run_unit_ui=false
check push "$start" workflow "changed_workflows=db-testing.yml unit-tests.yml"
check push "$backend" docs run_unit_backend=true run_db=true run_unit_ui=false
for before in '' 0000000000000000000000000000000000000000 deadbeef "$(git rev-parse ui)"; do
  check push "$before" ui unknown=true run_unit_backend=true run_unit_ui=true run_db=true
done
check push "$start" unknown unknown=true run_unit_backend=true run_unit_ui=true run_db=true
DEFAULT_BASE=$backend check pull_request '' docs run_unit_backend=false run_unit_ui=false
DEFAULT_BASE=ui check merge_group '' multi run_unit_ui=false run_db=true
BASE=$start check pull_request_review '' docs run_unit_backend=false run_unit_ui=false
BASE=$start check push "$backend" docs run_unit_backend=false run_unit_ui=false

check pull_request '' shared run_unit_backend=false run_unit_ui=false run_db=false
check merge_group '' shared run_unit_backend=false run_unit_ui=false run_db=false
check push "$start" shared run_unit_backend=true run_unit_ui=true run_db=true

check_input() {
  local path=$1
  shift
  GITHUB_EVENT_NAME=push "$GITHUB_ACTION_PATH/classify.sh" <<< "$path" > "$GITHUB_OUTPUT"
  expect "$path" "$@"
}

for path in tests/ui-testing/README.md web/src/README.md scripts/translations/.translation_state.json \
    tests/test-data/query-agent/queries/basic_select.json \
    src/config/src/meta/oncall/rotation.rs src/config/src/meta/alerts/rca_runs.rs \
    src/config/src/utils/redact/tests.rs src/core/src/ai_chat/projection.rs; do
  check_input "$path" run_unit_ui=true
done
for path in web/src/utils/rum/__fixtures__/rumPaApi.json web/src/composables/assistant/record.ts \
    web/src/assets/dashboards/host_metrics.dashboard.json web/src/utils/dbm/instanceMetrics.ts \
    web/src/components/ingestion/setupCard/content/dbmShared.ts web/src/utils/internalStreams.ts \
    downloadO2.sh tests/input.json tests/trace_input.json \
    tests/test-data/dashboardAzure.json tests/sourcemaps.zip tests/api-testing/helpers/o2ai_rca_events.json; do
  check_input "$path" run_unit_backend=true run_db=false
done
for path in src/core/src/sso_mail/logo-light.png config/prebuilt-destinations.json .github/protoc.sh; do
  check_input "$path" run_unit_backend=true run_db=true
done
check_input .github/actions/classify-changes/action.yml run_unit_backend=true run_unit_ui=true run_db=true
