// Picks a working review API key from the *_ANT_REVIEW_KEY secrets and exports it as ANTHROPIC_REVIEW_API_KEY.
// Runs before npm ci, so it imports node built-ins only.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const KEY_NAME = /_ANT_REVIEW_KEY$/i;
// The shape check also keeps a newline out of the GITHUB_ENV line.
const KEY_SHAPE = /^sk-ant-[A-Za-z0-9_-]+$/;
const DEFAULT_BASE = "https://api.anthropic.com";
const DEFAULT_MODEL = "claude-sonnet-5-5";
const PROBE_TIMEOUT_MS = 15_000;
// Read only to classify a 400; the message itself is never logged.
const DRY_MESSAGE = /credit balance is too low|reached your specified (workspace )?API usage limits/i;

export function candidateKeys(secrets, log = () => {}) {
  const named = Object.entries(secrets ?? {})
    .filter(([name, value]) => KEY_NAME.test(name) && typeof value === "string" && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return named.filter(([name, value]) => {
    if (KEY_SHAPE.test(value)) return true;
    log(`${name}: skipped, value is not an Anthropic API key`);
    return false;
  }).map(([name, value]) => ({ name, value }));
}

export function rotate(list, runId, random = Math.random) {
  if (list.length === 0) return [];
  const id = Number(runId);
  const start = runId !== undefined && runId !== "" && Number.isFinite(id) ? Math.abs(Math.trunc(id)) % list.length : Math.floor(random() * list.length);
  return [...list.slice(start), ...list.slice(0, start)];
}

export function classify(status, error) {
  if (status === 200) return "ok";
  const message = typeof error?.message === "string" ? error.message : "";
  if (status === 402) return "dry";
  if (status === 400 && DRY_MESSAGE.test(message)) return "dry";
  if (status === 429 && error?.details?.error_code === "enforced_spend_limit_reached") return "dry";
  if (status === 429 || typeof status !== "number" || status >= 500) return "transient";
  return "invalid";
}

export async function probeKey(value, { base = DEFAULT_BASE, model = DEFAULT_MODEL, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": value, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let error;
    if (!res.ok) {
      try {
        error = (await res.json())?.error;
      } catch {}
    }
    return { kind: classify(res.status, error), status: res.status };
  } catch (err) {
    const status = err?.name === "TimeoutError" ? "timeout" : "network";
    return { kind: classify(status), status };
  }
}

const describe = ({ kind, status }) => {
  const http = typeof status === "number" ? `HTTP ${status}` : status;
  if (kind === "dry") return `out of credit (${http})`;
  if (kind === "transient") return `rate limited or unavailable (${http})`;
  return `invalid key (${http})`;
};

export async function selectKey({ secrets, runId, base, model, timeoutMs, log = console.log }) {
  const candidates = rotate(candidateKeys(secrets, log), runId);
  if (candidates.length === 0) return { error: "no *_ANT_REVIEW_KEY secret in the ai-review environment" };
  const failed = { dry: [], transient: [], invalid: [] };
  for (const [i, { name, value }] of candidates.entries()) {
    const result = await probeKey(value, { base, model, timeoutMs });
    if (result.kind === "ok") return { name, value, index: i + 1, total: candidates.length };
    log(`${name}: ${describe(result)}`);
    failed[result.kind].push({ name, value, index: i + 1, status: result.status });
  }
  // A blip must not fail the review; the engine retries transient model errors itself.
  const fallback = failed.transient[0];
  if (fallback) {
    log(`::warning::no key probed healthy, using ${fallback.name}: probe was transient`);
    return { name: fallback.name, value: fallback.value, index: fallback.index, total: candidates.length };
  }
  const parts = [];
  if (failed.dry.length) {
    parts.push(`${failed.dry.length} keys out of credit (they are re-checked on every run and rejoin once topped up): ${failed.dry.map(k => k.name).join(", ")}`);
  }
  if (failed.invalid.length) parts.push(`invalid keys: ${failed.invalid.map(k => `${k.name} (HTTP ${k.status})`).join(", ")}`);
  return { error: `no working review key.\n${parts.join("\n")}` };
}

async function main() {
  let secrets;
  try {
    secrets = JSON.parse(process.env.ALL_SECRETS || "{}");
  } catch {
    console.error("::error::ALL_SECRETS is not valid JSON");
    process.exit(1);
  }
  const picked = await selectKey({
    secrets,
    runId: process.env.GITHUB_RUN_ID,
    base: process.env.ANT_API_BASE || DEFAULT_BASE,
    model: process.env.ANT_PROBE_MODEL || DEFAULT_MODEL,
  });
  if (picked.error) {
    console.error(`::error::${picked.error.replace(/\n/g, "%0A")}`);
    process.exit(1);
  }
  console.log(`::add-mask::${picked.value}`);
  if (!process.env.GITHUB_ENV) {
    console.error("::error::GITHUB_ENV is not set");
    process.exit(1);
  }
  appendFileSync(process.env.GITHUB_ENV, `ANTHROPIC_REVIEW_API_KEY=${picked.value}\n`);
  console.log(`Selected ${picked.name} (${picked.index} of ${picked.total} candidates)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
