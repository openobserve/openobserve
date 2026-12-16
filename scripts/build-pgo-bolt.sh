#!/usr/bin/env bash
# Opt-in x86-64-v3+aes PGO (+ optional BOLT) release build script for OpenObserve.
# Leaves default generic SSE4.2 release builds untouched.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TARGET="x86_64-unknown-linux-gnu"
PROFILE="release-prod"
FEATURES="mimalloc-override"
NO_DEFAULT_FEATURES=0
OUTPUT_BIN=""
WORK_DIR=""
KEEP_WORK_DIR=0
SKIP_BOLT=0
TRAIN_PORT="${O2_TRAIN_PORT:-5089}"
TRAIN_GRPC_PORT="${O2_TRAIN_GRPC_PORT:-}"
TRAIN_BATCHES="${O2_TRAIN_BATCHES:-20}"
TRAIN_BATCH_SIZE="${O2_TRAIN_BATCH_SIZE:-500}"
TRAIN_QUERY_ROUNDS="${O2_TRAIN_QUERY_ROUNDS:-5}"
TRAIN_FLUSH_TIMEOUT="${O2_TRAIN_FLUSH_TIMEOUT:-30}"
EXTRA_RUSTFLAGS="${EXTRA_RUSTFLAGS:-}"

usage() {
  cat <<'EOF'
Usage: scripts/build-pgo-bolt.sh [OPTIONS]

Builds an x86-64-v3+aes PGO-optimized (and optionally BOLT-optimized) OpenObserve binary.

Options:
  --target <triple>       Rust target triple (default: x86_64-unknown-linux-gnu)
  --profile <name>        Cargo profile (default: release-prod)
  --features <list>       Comma-separated Cargo features (default: mimalloc-override)
  --no-default-features   Pass --no-default-features to cargo build
  --output <path>         Destination path for the final binary
  --work-dir <dir>        Parent directory for a unique run-XXXXXX work directory
  --keep-work-dir         Preserve temporary working directory on exit
  --skip-bolt             Skip Stage 4 (BOLT) even if llvm-bolt and perf exist
  -h, --help              Show this help message

Environment:
  CARGO_TARGET_DIR        Custom Cargo target directory (default: <repo>/target)
  EXTRA_RUSTFLAGS         Extra flags appended to RUSTFLAGS (e.g. "-C link-arg=-fuse-ld=mold")
  O2_TRAIN_PORT           Local HTTP port for the training server (default: 5089)
  O2_TRAIN_GRPC_PORT      Local gRPC port for the training server (default: O2_TRAIN_PORT + 1)
  O2_TRAIN_BATCHES        Number of deterministic log batches to ingest (default: 20)
  O2_TRAIN_BATCH_SIZE     Records per ingested batch (default: 500)
  O2_TRAIN_QUERY_ROUNDS   Repetitions of the SQL query suite (default: 5)
  O2_TRAIN_FLUSH_TIMEOUT  Max seconds to wait for Parquet files to flush (default: 30)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:?missing value for --target}"
      shift 2
      ;;
    --profile)
      PROFILE="${2:?missing value for --profile}"
      shift 2
      ;;
    --features)
      FEATURES="${2:?missing value for --features}"
      shift 2
      ;;
    --no-default-features)
      NO_DEFAULT_FEATURES=1
      shift
      ;;
    --output)
      OUTPUT_BIN="${2:?missing value for --output}"
      shift 2
      ;;
    --work-dir)
      WORK_DIR="${2:?missing value for --work-dir}"
      KEEP_WORK_DIR=1
      shift 2
      ;;
    --keep-work-dir)
      KEEP_WORK_DIR=1
      shift
      ;;
    --skip-bolt)
      SKIP_BOLT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for cmd in cargo rustc curl python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "error: required tool not found in PATH: ${cmd}" >&2
    exit 1
  fi
done

if ! [[ "${TRAIN_PORT}" =~ ^[0-9]+$ ]] || (( TRAIN_PORT < 1 || TRAIN_PORT > 65535 )); then
  echo "error: O2_TRAIN_PORT must be a valid TCP port (got: ${TRAIN_PORT})" >&2
  exit 2
fi
if [[ -z "${TRAIN_GRPC_PORT}" ]]; then
  TRAIN_GRPC_PORT="$((TRAIN_PORT + 1))"
fi
if ! [[ "${TRAIN_GRPC_PORT}" =~ ^[0-9]+$ ]] || (( TRAIN_GRPC_PORT < 1 || TRAIN_GRPC_PORT > 65535 )) || (( TRAIN_GRPC_PORT == TRAIN_PORT )); then
  echo "error: O2_TRAIN_GRPC_PORT must be a valid TCP port distinct from O2_TRAIN_PORT (got: ${TRAIN_GRPC_PORT})" >&2
  exit 2
fi

find_llvm_profdata() {
  local sysroot host candidate
  sysroot="$(rustc --print sysroot)"
  host="$(rustc -vV | awk '/^host:/{print $2}')"
  candidate="${sysroot}/lib/rustlib/${host}/bin/llvm-profdata"
  if [[ -x "${candidate}" ]]; then
    echo "${candidate}"
    return 0
  fi
  if command -v llvm-profdata >/dev/null 2>&1; then
    command -v llvm-profdata
    return 0
  fi
  return 1
}

LLVM_PROFDATA="$(find_llvm_profdata)" || {
  echo "error: llvm-profdata not found. Install via 'rustup component add llvm-tools' or system LLVM." >&2
  exit 1
}

TARGET_DIR="${CARGO_TARGET_DIR:-${REPO_ROOT}/target}"
if [[ "${TARGET_DIR}" != /* ]]; then
  TARGET_DIR="${REPO_ROOT}/${TARGET_DIR}"
fi
TARGET_DIR="${TARGET_DIR%/}"

CREATED_TEMP_WORK_DIR=0
if [[ -z "${WORK_DIR}" ]]; then
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/o2-pgo-bolt.XXXXXX")"
  CREATED_TEMP_WORK_DIR=1
else
  mkdir -p "${WORK_DIR}"
fi
WORK_DIR="$(cd "${WORK_DIR}" && pwd)"
# Isolate each invocation in a unique run dir so user-supplied --work-dir contents are never deleted.
RUN_DIR="$(mktemp -d "${WORK_DIR}/run-XXXXXX")"

if [[ -z "${OUTPUT_BIN}" ]]; then
  OUTPUT_BIN="${TARGET_DIR}/${TARGET}/${PROFILE}/openobserve-x86_64-v3-pgo"
fi

SERVER_PID=""
PERF_PID=""

stop_process_gracefully() {
  local pid="$1"
  local signal="${2:-TERM}"
  local label="${3:-process}"
  local i
  if [[ -z "${pid}" ]] || ! kill -0 "${pid}" 2>/dev/null; then
    return 0
  fi
  kill "-${signal}" "${pid}" 2>/dev/null || true
  for ((i = 0; i < 30; i++)); do
    if ! kill -0 "${pid}" 2>/dev/null; then
      wait "${pid}" 2>/dev/null || true
      return 0
    fi
    sleep 1
  done
  echo "warning: ${label} (pid ${pid}) did not exit on SIG${signal}; sending SIGKILL" >&2
  kill -KILL "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
}

cleanup() {
  stop_process_gracefully "${PERF_PID}" INT "perf"
  stop_process_gracefully "${SERVER_PID}" TERM "openobserve"
  if [[ "${CREATED_TEMP_WORK_DIR}" -eq 1 && "${KEEP_WORK_DIR}" -eq 0 ]]; then
    rm -rf "${WORK_DIR}"
  fi
}
trap cleanup EXIT

CARGO_ARGS=(build --profile "${PROFILE}" --target "${TARGET}")
if [[ "${NO_DEFAULT_FEATURES}" -eq 1 ]]; then
  CARGO_ARGS+=(--no-default-features)
fi
if [[ -n "${FEATURES}" ]]; then
  CARGO_ARGS+=(--features "${FEATURES}")
fi

BASE_ISA_FLAGS="-C target-cpu=x86-64-v3 -C target-feature=+aes"
if [[ -n "${EXTRA_RUSTFLAGS}" ]]; then
  BASE_ISA_FLAGS="${BASE_ISA_FLAGS} ${EXTRA_RUSTFLAGS}"
fi

BOLT_TOOLS_READY=0
if [[ "${SKIP_BOLT}" -eq 0 ]] \
  && command -v llvm-bolt >/dev/null 2>&1 \
  && command -v perf2bolt >/dev/null 2>&1 \
  && command -v perf >/dev/null 2>&1; then
  BOLT_TOOLS_READY=1
fi

BUILT_BIN="${TARGET_DIR}/${TARGET}/${PROFILE}/openobserve"
PGO_RAW_DIR="${RUN_DIR}/pgo-raw"
PGO_MERGED="${RUN_DIR}/pgo-merged.profdata"
BOLT_DIR="${RUN_DIR}/bolt"
STAGE1_BIN="${RUN_DIR}/openobserve-stage1"
STAGE3_BIN="${RUN_DIR}/openobserve-stage3"
BOLT_BIN="${RUN_DIR}/openobserve-bolt"

mkdir -p "${PGO_RAW_DIR}" "${BOLT_DIR}"

wait_for_parquet_flush() {
  local data_dir="$1"
  local elapsed found
  for ((elapsed = 0; elapsed < TRAIN_FLUSH_TIMEOUT; elapsed++)); do
    found="$(find "${data_dir}" -type f -name '*.parquet' -print -quit 2>/dev/null || true)"
    if [[ -n "${found}" ]]; then
      echo "==> Flushed Parquet file detected (${elapsed}s): ${found}"
      return 0
    fi
    sleep 1
  done
  echo "warning: no .parquet files observed in ${data_dir} within ${TRAIN_FLUSH_TIMEOUT}s; proceeding with queries" >&2
  return 0
}

run_training_workload() {
  local data_dir="$1"
  local base_url="http://127.0.0.1:${TRAIN_PORT}"
  local auth="root@example.com:Complexpass#123"
  local stream="pgo_train_logs"
  local payload_dir="${RUN_DIR}/payloads"
  mkdir -p "${payload_dir}"

  local start_us end_us
  read -r start_us end_us < <(
    python3 - "${payload_dir}" "${TRAIN_BATCHES}" "${TRAIN_BATCH_SIZE}" <<'PY'
import json, os, sys, time

out_dir = sys.argv[1]
batches = int(sys.argv[2])
batch_size = int(sys.argv[3])
services = ["api-gateway", "ingester", "querier", "compactor", "alert-manager", "router"]
levels = ["info", "info", "info", "warn", "error", "debug"]
hosts = [f"node-{i:02d}" for i in range(16)]
statuses = [200, 200, 200, 201, 204, 400, 404, 429, 500, 503]
messages = [
    "request completed cleanly",
    "upstream timeout while reading partition",
    "cache miss falling back to object store",
    "parquet batch flushed to local storage",
    "query plan optimized and dispatched",
    "retryable connection reset from peer",
]

# Anchor timestamps near now so OpenObserve's ingestion window accepts every record deterministically.
end_us = int(time.time() * 1_000_000)
total_records = batches * batch_size
start_us = end_us - total_records * 1_000

for b in range(batches):
    records = []
    for j in range(batch_size):
        idx = b * batch_size + j
        ts = start_us + idx * 1_000
        records.append({
            "_timestamp": ts,
            "service": services[idx % len(services)],
            "level": levels[(idx * 7 + b) % len(levels)],
            "host": hosts[(idx * 3 + b) % len(hosts)],
            "status": statuses[(idx * 11 + b) % len(statuses)],
            "latency_ms": float(((idx * 37 + b * 13) % 2500) / 10.0),
            "bytes_out": (idx * 97 + 128) % 65536,
            "trace_id": f"trace-{(idx % 2048):08x}",
            "message": messages[(idx * 5 + b) % len(messages)],
        })
    with open(os.path.join(out_dir, f"batch_{b:03d}.json"), "w", encoding="utf-8") as fh:
        json.dump(records, fh, separators=(",", ":"))

print(f"{start_us - 60_000_000} {end_us + 60_000_000}")
PY
  )

  echo "==> Ingesting ${TRAIN_BATCHES} deterministic batches (${TRAIN_BATCH_SIZE} records/batch)"
  local b batch_file
  for ((b = 0; b < TRAIN_BATCHES; b++)); do
    printf -v batch_file "%s/batch_%03d.json" "${payload_dir}" "${b}"
    curl -sSf -u "${auth}" \
      -H "Content-Type: application/json" \
      -X POST "${base_url}/api/default/${stream}/_json" \
      --data-binary "@${batch_file}" >/dev/null
  done

  wait_for_parquet_flush "${data_dir}"

  local -a sql_queries=(
    "SELECT _timestamp, service, level, message FROM \"${stream}\" WHERE level = 'error' ORDER BY _timestamp DESC LIMIT 100"
    "SELECT service, status, count(*) AS cnt, avg(latency_ms) AS avg_lat, max(latency_ms) AS max_lat FROM \"${stream}\" GROUP BY service, status ORDER BY cnt DESC"
    "SELECT histogram(_timestamp, '1 minute') AS bucket, count(*) AS cnt FROM \"${stream}\" GROUP BY bucket ORDER BY bucket"
    "SELECT service, count(*) AS cnt FROM \"${stream}\" WHERE str_match(message, 'timeout') GROUP BY service"
    "SELECT host, count(DISTINCT trace_id) AS traces, sum(bytes_out) AS total_bytes FROM \"${stream}\" GROUP BY host ORDER BY traces DESC LIMIT 50"
  )

  echo "==> Running ${TRAIN_QUERY_ROUNDS} rounds of uncached SQL training queries"
  local round sql body
  for ((round = 0; round < TRAIN_QUERY_ROUNDS; round++)); do
    for sql in "${sql_queries[@]}"; do
      body="$(python3 - "${sql}" "${start_us}" "${end_us}" <<'PY'
import json, sys
print(json.dumps({
    "query": {
        "sql": sys.argv[1],
        "start_time": int(sys.argv[2]),
        "end_time": int(sys.argv[3]),
        "from": 0,
        "size": 100,
    }
}))
PY
)"
      curl -sSf -u "${auth}" \
        -H "Content-Type: application/json" \
        -X POST "${base_url}/api/default/_search?type=logs" \
        -d "${body}" >/dev/null
    done
  done
}

ensure_port_free() {
  local port="$1"
  local label="$2"
  if ! python3 - "${port}" <<'PY'
import socket, sys

port = int(sys.argv[1])
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
    probe.settimeout(0.5)
    if probe.connect_ex(("127.0.0.1", port)) == 0:
        sys.exit(1)

with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as binder:
    binder.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        binder.bind(("127.0.0.1", port))
    except OSError:
        sys.exit(1)
PY
  then
    echo "error: ${label} port 127.0.0.1:${port} is already bound; refusing to run training server" >&2
    return 1
  fi
}

server_owns_port() {
  local pid="$1"
  local port="$2"
  if [[ -d "/proc/${pid}/fd" ]]; then
    python3 - "${pid}" "${port}" <<'PY'
import os, sys

pid = sys.argv[1]
target_port = f"{int(sys.argv[2]):04X}"
inodes = set()
fd_dir = f"/proc/{pid}/fd"
try:
    for entry in os.listdir(fd_dir):
        try:
            target = os.readlink(os.path.join(fd_dir, entry))
        except OSError:
            continue
        if target.startswith("socket:[") and target.endswith("]"):
            inodes.add(target[8:-1])
except OSError:
    sys.exit(1)

if not inodes:
    sys.exit(1)

for proc_net in ("/proc/net/tcp", "/proc/net/tcp6"):
    try:
        with open(proc_net, "r", encoding="utf-8") as fh:
            next(fh, None)
            for line in fh:
                parts = line.split()
                if len(parts) < 10:
                    continue
                local_addr, state, inode = parts[1], parts[3], parts[9]
                if state == "0A" and local_addr.endswith(f":{target_port}") and inode in inodes:
                    sys.exit(0)
    except OSError:
        continue

sys.exit(1)
PY
    return
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -a -p "${pid}" -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
    return
  fi
  kill -0 "${pid}" 2>/dev/null
}

start_training_server() {
  local bin="$1"
  local data_dir="$2"
  local log_file="$3"
  local extra_env_profile="${4:-}"
  local server_cwd="${data_dir}/cwd"
  local empty_env="${server_cwd}/.env"
  local i

  ensure_port_free "${TRAIN_PORT}" "HTTP"
  ensure_port_free "${TRAIN_GRPC_PORT}" "gRPC"

  mkdir -p "${data_dir}" "${server_cwd}"
  # Pin CWD and --config to an empty .env so an ambient repo .env never overrides ZO_HTTP_PORT.
  : > "${empty_env}"

  local -a env_args=(
    "PATH=${PATH}"
    "HOME=${RUN_DIR}"
    "TMPDIR=${RUN_DIR}"
    "ZO_DATA_DIR=${data_dir}"
    "ZO_HTTP_ADDR=127.0.0.1"
    "ZO_HTTP_PORT=${TRAIN_PORT}"
    "ZO_GRPC_ADDR=127.0.0.1"
    "ZO_GRPC_PORT=${TRAIN_GRPC_PORT}"
    "ZO_ROOT_USER_EMAIL=root@example.com"
    "ZO_ROOT_USER_PASSWORD=Complexpass#123"
    "ZO_RESULT_CACHE_ENABLED=false"
    "ZO_FILE_PUSH_INTERVAL=2"
    "ZO_MEM_PERSIST_INTERVAL=2"
    "ZO_MAX_FILE_RETENTION_TIME=2"
    "ZO_MAX_FILE_SIZE_ON_DISK=1"
    "ZO_MAX_FILE_SIZE_IN_MEMORY=1"
    "ZO_TELEMETRY=false"
  )
  if [[ -n "${extra_env_profile}" ]]; then
    env_args+=("LLVM_PROFILE_FILE=${extra_env_profile}")
  fi

  # Clean env prevents ambient ZO_DATA_*_DIR or cluster env vars from touching external data.
  (
    cd "${server_cwd}"
    exec env -i "${env_args[@]}" "${bin}" --config "${empty_env}"
  ) >"${log_file}" 2>&1 &
  SERVER_PID=$!

  for ((i = 0; i < 60; i++)); do
    if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
      echo "error: training server exited prematurely; tail of ${log_file}:" >&2
      tail -n 50 "${log_file}" >&2 || true
      return 1
    fi
    if server_owns_port "${SERVER_PID}" "${TRAIN_PORT}" \
      && curl -sf "http://127.0.0.1:${TRAIN_PORT}/healthz" >/dev/null 2>&1 \
      && kill -0 "${SERVER_PID}" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done

  echo "error: training server failed health check within 60s; tail of ${log_file}:" >&2
  tail -n 50 "${log_file}" >&2 || true
  return 1
}

ensure_port_free "${TRAIN_PORT}" "HTTP"
ensure_port_free "${TRAIN_GRPC_PORT}" "gRPC"

echo "=== Stage 1: Building PGO-instrumented x86-64-v3+aes binary ==="
(
  cd "${REPO_ROOT}"
  # Keep symbols/relocs unstripped during PGO/BOLT builds so profile tools resolve every function.
  RUSTFLAGS="-C profile-generate=${PGO_RAW_DIR} ${BASE_ISA_FLAGS}" \
    cargo "${CARGO_ARGS[@]}" --config "profile.${PROFILE}.strip=false"
)
cp -f "${BUILT_BIN}" "${STAGE1_BIN}"
chmod +x "${STAGE1_BIN}"

echo "=== Stage 2: Running deterministic local training workload & merging PGO profile ==="
PGO_DATA_DIR="${RUN_DIR}/data-pgo"
start_training_server "${STAGE1_BIN}" "${PGO_DATA_DIR}" "${RUN_DIR}/server-pgo.log" "${PGO_RAW_DIR}/openobserve-%p-%m.profraw"
run_training_workload "${PGO_DATA_DIR}"
# SIGTERM lets the LLVM profiling runtime flush .profraw files cleanly on exit.
stop_process_gracefully "${SERVER_PID}" TERM "openobserve"
SERVER_PID=""

shopt -s nullglob
profraw_files=("${PGO_RAW_DIR}"/*.profraw)
shopt -u nullglob
if [[ "${#profraw_files[@]}" -eq 0 ]]; then
  echo "error: no .profraw files produced in ${PGO_RAW_DIR}" >&2
  exit 1
fi
"${LLVM_PROFDATA}" merge -o "${PGO_MERGED}" "${profraw_files[@]}"
echo "==> Merged ${#profraw_files[@]} raw profile(s) into ${PGO_MERGED}"

echo "=== Stage 3: Building PGO-optimized x86-64-v3+aes binary ==="
(
  cd "${REPO_ROOT}"
  if [[ "${BOLT_TOOLS_READY}" -eq 1 ]]; then
    # Keep symbols and relocs unstripped for BOLT; strip OUTPUT_BIN after Stage 4.
    RUSTFLAGS="-C profile-use=${PGO_MERGED} ${BASE_ISA_FLAGS} -C link-arg=-Wl,--emit-relocs" \
      cargo "${CARGO_ARGS[@]}" --config "profile.${PROFILE}.strip=false"
  else
    RUSTFLAGS="-C profile-use=${PGO_MERGED} ${BASE_ISA_FLAGS}" \
      cargo "${CARGO_ARGS[@]}" --config "profile.${PROFILE}.strip=\"symbols\""
  fi
)
cp -f "${BUILT_BIN}" "${STAGE3_BIN}"
chmod +x "${STAGE3_BIN}"

FINAL_BIN="${STAGE3_BIN}"

if [[ "${SKIP_BOLT}" -eq 1 ]]; then
  echo "=== Stage 4: Skipped (--skip-bolt) ==="
elif [[ "${BOLT_TOOLS_READY}" -eq 1 ]]; then
  echo "=== Stage 4: Running BOLT post-link optimization ==="
  perf_data="${BOLT_DIR}/perf.data"
  perf_fdata="${BOLT_DIR}/perf.fdata"
  perf_log="${BOLT_DIR}/perf.log"
  perf_mode=""
  if perf record -e cycles:u -j any,u -o /dev/null -- true >/dev/null 2>&1; then
    perf_mode="lbr"
    echo "==> Hardware LBR available; recording branch profile"
  elif perf record -e cycles:u -o /dev/null -- true >/dev/null 2>&1; then
    perf_mode="nl"
    echo "==> Hardware LBR unavailable; falling back to non-LBR sampling (perf2bolt --nl)"
  else
    echo "warning: perf record is blocked or unsupported on this host; preserving Stage 3 PGO binary" >&2
  fi

  if [[ -n "${perf_mode}" ]]; then
    BOLT_DATA_DIR="${RUN_DIR}/data-bolt"
    start_training_server "${STAGE3_BIN}" "${BOLT_DATA_DIR}" "${RUN_DIR}/server-bolt.log"
    if [[ "${perf_mode}" == "lbr" ]]; then
      perf record -e cycles:u -j any,u -o "${perf_data}" -p "${SERVER_PID}" >"${perf_log}" 2>&1 &
    else
      perf record -e cycles:u -o "${perf_data}" -p "${SERVER_PID}" >"${perf_log}" 2>&1 &
    fi
    PERF_PID=$!

    sleep 1
    if ! kill -0 "${PERF_PID}" 2>/dev/null; then
      wait "${PERF_PID}" 2>/dev/null || true
      PERF_PID=""
      stop_process_gracefully "${SERVER_PID}" TERM "openobserve"
      SERVER_PID=""
      echo "warning: perf record failed to attach (see ${perf_log}); preserving Stage 3 PGO binary" >&2
    else
      run_training_workload "${BOLT_DATA_DIR}"

      stop_process_gracefully "${PERF_PID}" INT "perf"
      PERF_PID=""
      stop_process_gracefully "${SERVER_PID}" TERM "openobserve"
      SERVER_PID=""

      if [[ ! -s "${perf_data}" ]]; then
        echo "warning: perf record produced no profile data (see ${perf_log}); preserving Stage 3 PGO binary" >&2
      else
        bolt_ok=0
        if [[ "${perf_mode}" == "lbr" ]]; then
          if perf2bolt -p "${perf_data}" -o "${perf_fdata}" "${STAGE3_BIN}"; then
            bolt_ok=1
          fi
        else
          if perf2bolt --nl -p "${perf_data}" -o "${perf_fdata}" "${STAGE3_BIN}"; then
            bolt_ok=1
          fi
        fi

        if [[ "${bolt_ok}" -eq 1 ]] && llvm-bolt "${STAGE3_BIN}" \
          -o "${BOLT_BIN}" \
          -data="${perf_fdata}" \
          -reorder-blocks=ext-tsp \
          -reorder-functions=cdsort \
          -split-functions \
          -split-all-cold \
          && chmod +x "${BOLT_BIN}" \
          && "${BOLT_BIN}" --version >/dev/null; then
          FINAL_BIN="${BOLT_BIN}"
          echo "==> BOLT optimization complete"
        else
          echo "warning: BOLT optimization failed; preserving Stage 3 PGO binary" >&2
        fi
      fi
    fi
  fi
else
  echo "=== Stage 4: Skipped (llvm-bolt, perf2bolt, and/or perf not installed); keeping Stage 3 PGO binary ==="
fi

mkdir -p "$(dirname "${OUTPUT_BIN}")"
cp -f "${FINAL_BIN}" "${OUTPUT_BIN}"
chmod +x "${OUTPUT_BIN}"
if [[ "${BOLT_TOOLS_READY}" -eq 1 ]]; then
  if command -v strip >/dev/null 2>&1; then
    strip --strip-unneeded "${OUTPUT_BIN}"
  elif command -v llvm-strip >/dev/null 2>&1; then
    llvm-strip --strip-unneeded "${OUTPUT_BIN}"
  fi
fi
echo "==> Final binary written to ${OUTPUT_BIN}"
