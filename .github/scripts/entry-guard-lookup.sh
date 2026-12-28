#!/usr/bin/env bash
# Picks the commit this run's web build is compared with, and finds what playwright.yml published for it: the entry
# reports (entry-report-<web key>) and the base build (base-dist-<web key>). Reads env, appends to $GITHUB_OUTPUT.
set -euo pipefail

: "${EVENT_NAME:?}" "${GITHUB_REPOSITORY:?}" "${REPO_ID:?}" "${CURRENT_RUN_ID:?}" "${GITHUB_SHA:?}" "${FRONTEND_REUSE:?}" "${GITHUB_OUTPUT:?}"
DS_CONTENT_SHA="${DS_CONTENT_SHA:-}"
WORKFLOW_PATH=.github/workflows/playwright.yml

out() { printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"; }

# Same recipe as the web tree key in resolve_binary's key_of.
tree_key() {
  local p id acc=""
  for p in web "$WORKFLOW_PATH"; do
    id="$(git rev-parse --verify --quiet "$1:$p")" || return 1
    acc+="$p $id"$'\n'
  done
  printf '%s' "$acc" | sha256sum | cut -c1-40
}

find_artifact_run() {
  local run_id path
  gh api --method GET "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=$1&per_page=100" \
    --jq "[.artifacts[] | select(.expired == false and ((.expires_at | fromdateiso8601) > (now + 3600)) and .workflow_run.head_repository_id == ${REPO_ID})] | sort_by(.created_at) | reverse | .[0:5][].workflow_run.id" \
    2>/dev/null |
  while IFS= read -r run_id; do
    path="$(gh api --method GET "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}" --jq .path 2>/dev/null || true)"
    if [ "${path%%@*}" = "$WORKFLOW_PATH" ]; then echo "$run_id"; break; fi
  done || true
}

# The web key of resolve_binary: tree key mixed with the data-source content commit the build is pinned to.
web_key() {
  [ -n "$1" ] && [ -n "$DS_CONTENT_SHA" ] || return 0
  printf '%s %s' "$1" "$DS_CONTENT_SHA" | sha256sum | cut -c1-40
}

# Without a web key (no resolved content commit) a report is named by the commit it was built from.
report_name() { local k; k="$(web_key "$1")"; echo "entry-report-${k:-sha-$2}"; }

head_key="$(tree_key HEAD)" || head_key=""
head_name="$(report_name "$head_key" "$GITHUB_SHA")"
out head_report_name "$head_name"

case "$EVENT_NAME" in
  pull_request) base_sha="$(git rev-parse --verify "HEAD^1")" ;;
  *) out guard false; exit 0 ;;
esac

base_key="$(tree_key "$base_sha")" || base_key=""
base_name="$(report_name "$base_key" "$base_sha")"
base_dist_name="base-dist-${base_name#entry-report-}"

head_run="$CURRENT_RUN_ID"
if [ "$FRONTEND_REUSE" = true ]; then
  head_run="$(find_artifact_run "$head_name")"
  # A fork's own earlier run is never searched by name, but the frontend reused from it has its report beside it.
  [ -n "$head_run" ] || head_run="${FRONTEND_RUN_ID:-}"
fi

unchanged=false base_run="$CURRENT_RUN_ID" base_dist_run="$CURRENT_RUN_ID" base_build=false
if [ -n "$head_key" ] && [ "$head_key" = "$base_key" ]; then
  unchanged=true
else
  found="$(find_artifact_run "$base_name")"
  if [ -n "$found" ]; then base_run="$found"; else base_build=true; fi
  # perf_guard runs the base build itself, so a report without its build is not enough.
  found="$(find_artifact_run "$base_dist_name")"
  if [ -n "$found" ]; then base_dist_run="$found"; else base_build=true; fi
fi

if [ "$unchanged" = true ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '### Entry bundle: ✅ unchanged\n\nThe web inputs are identical to the base commit %s, so this PR does not change the entry bundle.\n' "${base_sha:0:12}" >> "$GITHUB_STEP_SUMMARY"
fi

echo "base ${base_sha} (key ${base_key:-none}), head key ${head_key:-none}, unchanged=${unchanged}, base_build=${base_build}"
out guard true
out base_sha "$base_sha"
out unchanged "$unchanged"
out head_report_name "$head_name"
out head_report_run_id "$head_run"
out base_report_name "$base_name"
out base_report_run_id "$base_run"
out base_dist_name "$base_dist_name"
out base_dist_run_id "$base_dist_run"
out base_build "$base_build"
