// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import type { I18nKey } from "@/types/i18n";
import type { BrowserCheck, BrowserScript, SyntheticsLocation } from "@/types/synthetics";
import { placeholderNames } from "@/components/synthetics/variables/placeholders";

export const RUNTIME_PLAYWRIGHT_TEST = "playwright-test";
export const SCRIPT_MAX_BYTES = 256 * 1024;
export const SCRIPT_GREP_MAX = 200;
export const SCRIPT_OUTPUT_CAP_BYTES = 64 * 1024;
export const SCRIPT_FILENAME_RE = /^[A-Za-z0-9._-]{1,100}\.(spec|test)\.(ts|js|mjs)$/;
export const SCRIPT_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** The agent sets this one itself from the check target, so it is never a pick. */
export const SCRIPT_TARGET_ENV = "O2_TARGET_URL";

const RESERVED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TZ",
  "LANG",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "IFS",
  "CDPATH",
  "GCONV_PATH",
]);
const RESERVED_ENV_PREFIXES = [
  "NODE_",
  "LD_",
  "PLAYWRIGHT_",
  "PW",
  "O2_",
  "AGENT_",
  "PROBE_",
  "NPM_",
  "UV_",
  "OPENSSL_",
  "SSL_",
  "GLIBC_",
  "MALLOC_",
  "LC_",
  "BASH_FUNC_",
  "PYTHON",
  "PERL",
  "RUBY",
  "GIT_",
];

export function isScriptCheck(
  check: Pick<BrowserCheck, "script" | "browserConfigExtras">,
): boolean {
  return check.browserConfigExtras?.runtime === RUNTIME_PLAYWRIGHT_TEST || !!check.script;
}

export function isReservedEnvName(name: string): boolean {
  if (RESERVED_ENV_NAMES.has(name)) return true;
  return RESERVED_ENV_PREFIXES.some((p) => name.startsWith(p));
}

export function emptyScript(filename = "checkout.spec.ts"): BrowserScript {
  return {
    filename,
    source: "",
    grep: null,
    env: [],
    signature: null,
    signed_revision: null,
  };
}

/** The signature and the signed inputs it was set with, to tell when an edit breaks it. */
export interface SignatureBaseline {
  signature: string;
  inputs: string;
}

/** The inputs a script signature covers that the form can change (design section 7). */
export function signedInputsKey(check: BrowserCheck): string {
  const s = check.script;
  return JSON.stringify([
    s?.filename ?? null,
    s?.signed_revision ?? null,
    s?.source ?? null,
    [...(s?.env ?? [])].sort(),
    check.url,
    s?.grep ?? null,
    check.browserDevices ?? null,
    check.browserConfigExtras?.timeout_ms ?? null,
    check.browserConfigExtras?.journey_budget_ms ?? null,
    check.retries ?? null,
    check.waitBeforeRetrySecs ?? null,
  ]);
}

/** A new signature takes the inputs of that moment; the same one keeps them, also over a save. */
export function nextSignatureBaseline(
  prev: SignatureBaseline | null,
  check: BrowserCheck,
): SignatureBaseline | null {
  const signature = check.script?.signature;
  if (!signature) return null;
  if (prev?.signature === signature) return prev;
  return { signature, inputs: signedInputsKey(check) };
}

export function signatureIsStale(baseline: SignatureBaseline | null, check: BrowserCheck): boolean {
  return (
    !!baseline &&
    baseline.signature === check.script?.signature &&
    baseline.inputs !== signedInputsKey(check)
  );
}

/** The check to save: a stale signature goes with its revision, as the server needs both or none. */
export function withoutStaleSignature(
  check: BrowserCheck,
  baseline: SignatureBaseline | null,
): BrowserCheck {
  if (!check.script || !signatureIsStale(baseline, check)) return check;
  return { ...check, script: { ...check.script, signature: null, signed_revision: null } };
}

/** Unicode code points, as the server and the agent count the filter. */
export function grepLength(grep: string): number {
  return [...grep].length;
}

/** UTF-8 size, because the server limit counts bytes, not characters. */
export function scriptByteSize(source: string): number {
  return new TextEncoder().encode(source).length;
}

export function scriptLineCount(source: string): number {
  if (!source) return 0;
  return source.split("\n").length;
}

/** Whole KiB rounded up, so a non-empty file never reads as "0 KiB". */
export function toKiB(bytes: number): number {
  return Math.ceil(bytes / 1024);
}

export type ScriptFileError = "filename" | "tooLarge" | null;

export function validateScriptFilename(name: string): boolean {
  return SCRIPT_FILENAME_RE.test(name);
}

/** Checks an uploaded file before the editor takes it. */
export function validateScriptUpload(name: string, bytes: number): ScriptFileError {
  if (!validateScriptFilename(name)) return "filename";
  if (bytes > SCRIPT_MAX_BYTES) return "tooLarge";
  return null;
}

const ENV_REFERENCE_RE =
  /process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\])/g;

/**
 * Names the source reads from `process.env`, in first-seen order. Only names
 * the server accepts in `script.env` are offered: reserved names cannot be picked.
 */
export function findScriptEnvNames(source: string): string[] {
  const seen = new Set<string>();
  for (const m of source.matchAll(ENV_REFERENCE_RE)) {
    const name = m[1] ?? m[2];
    if (!name || name === SCRIPT_TARGET_ENV) continue;
    if (!SCRIPT_ENV_NAME_RE.test(name) || isReservedEnvName(name)) continue;
    seen.add(name);
  }
  return [...seen];
}

// ── Locations ───────────────────────────────────────────────────────────────

export type LocationScriptState = "scripts-on" | "no-script-agent" | "unknown";

/** Only private, enabled locations can run a script check. */
export function scriptEligibleLocations(locations: SyntheticsLocation[]): SyntheticsLocation[] {
  return locations.filter((l) => l.kind === "private" && l.enabled !== false);
}

/** Public locations, and private ones whose live agents run a browser. Script mode keeps every
 * enabled private location instead, also one with no live agent yet. */
export function recordedBrowserLocations(locations: SyntheticsLocation[]): SyntheticsLocation[] {
  return locations.filter(
    (l) =>
      l.enabled !== false &&
      (l.kind !== "private" ||
        (l.types ?? []).includes("browser") ||
        (l.types ?? []).includes("browser-script")),
  );
}

/** Counts only approved live agents, so a waiting agent never reads as "Scripts on". */
export function locationScriptState(loc: SyntheticsLocation): LocationScriptState {
  if (loc.live_status_unknown) return "unknown";
  return (loc.script_agents ?? 0) > 0 ? "scripts-on" : "no-script-agent";
}

export function locationRequiresSignature(loc: SyntheticsLocation): boolean {
  return !loc.live_status_unknown && !!loc.requires_signature;
}

export interface RunnerVersionEntry {
  version: string;
  locations: string[];
}

export interface RunnerVersionSummary {
  versions: RunnerVersionEntry[];
  mismatch: boolean;
}

/**
 * Runner versions of the live agents at the chosen locations. With no location
 * chosen, or no agent reporting, the current probe release stands in.
 */
export function runnerVersions(
  chosen: SyntheticsLocation[],
  releaseVersion: string,
): RunnerVersionSummary {
  const byVersion = new Map<string, string[]>();
  for (const loc of chosen) {
    for (const v of loc.playwright_versions ?? []) {
      if (!v.version) continue;
      const list = byVersion.get(v.version) ?? [];
      if (!list.includes(String(loc.label))) list.push(String(loc.label));
      byVersion.set(v.version, list);
    }
  }
  if (byVersion.size === 0) {
    return {
      versions: releaseVersion ? [{ version: releaseVersion, locations: [] }] : [],
      mismatch: false,
    };
  }
  const versions = [...byVersion.entries()]
    .map(([version, locations]) => ({ version, locations }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  return { versions, mismatch: versions.length > 1 };
}

// ── Run detail ──────────────────────────────────────────────────────────────

/** One test or step row of a script run, as the probe writes it into `last_attempt_steps`. */
export interface ScriptRowRaw {
  step_id: string;
  kind?: string;
  parent_id?: string | null;
  title?: string;
  status?: string;
  raw_status?: string;
  outcome?: string;
  duration_ms?: number;
  start_offset_ms?: number;
  error?: string | null;
  error_location?: string | null;
  screenshot_key?: string | null;
}

export interface ScriptTreeRow {
  id: string;
  kind: "test" | "step";
  parentId: string | null;
  title: string;
  rawStatus: string;
  outcome: string;
  durationMs: number;
  startOffsetMs: number;
  error: string | null;
  errorLocation: string | null;
  screenshotKey: string | null;
  depth: number;
  children: ScriptTreeRow[];
}

export function isScriptRow(row: { kind?: unknown }): boolean {
  return row.kind === "test" || row.kind === "step";
}

function toTreeRow(r: ScriptRowRaw): ScriptTreeRow {
  return {
    id: String(r.step_id),
    kind: r.kind === "test" ? "test" : "step",
    parentId: r.parent_id ? String(r.parent_id) : null,
    title: String(r.title ?? r.step_id),
    rawStatus: String(r.raw_status ?? r.status ?? ""),
    outcome: String(r.outcome ?? ""),
    durationMs: Number(r.duration_ms ?? 0),
    startOffsetMs: Number(r.start_offset_ms ?? 0),
    error: r.error ? String(r.error) : null,
    errorLocation: r.error_location ? String(r.error_location) : null,
    screenshotKey: r.screenshot_key ? String(r.screenshot_key) : null,
    depth: 0,
    children: [],
  };
}

/** Builds the test and step tree. A row whose parent is missing is kept at the top. */
export function buildScriptTree(rows: ScriptRowRaw[]): ScriptTreeRow[] {
  const nodes = rows.filter(isScriptRow).map(toTreeRow);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const roots: ScriptTreeRow[] = [];
  for (const node of nodes) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const setDepth = (list: ScriptTreeRow[], depth: number) => {
    for (const n of list) {
      n.depth = depth;
      setDepth(n.children, depth + 1);
    }
  };
  setDepth(roots, 0);
  return roots;
}

export function flattenScriptTree(roots: ScriptTreeRow[]): ScriptTreeRow[] {
  const out: ScriptTreeRow[] = [];
  const walk = (list: ScriptTreeRow[]) => {
    for (const n of list) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(roots);
  return out;
}

export type ScriptRowLabel =
  | "passed"
  | "failed"
  | "failedAsExpected"
  | "timedOut"
  | "skipped"
  | "interrupted"
  | "flaky"
  | "unknown";

/** The status label of one row, from section 10.2 "Row status labels". */
export function scriptRowLabel(row: Pick<ScriptTreeRow, "rawStatus" | "outcome">): ScriptRowLabel {
  if (row.outcome === "flaky") return "flaky";
  if (row.rawStatus === "failed" && row.outcome === "expected") return "failedAsExpected";
  switch (row.rawStatus) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "timedOut":
      return "timedOut";
    case "skipped":
      return "skipped";
    case "interrupted":
      return "interrupted";
    default:
      return "unknown";
  }
}

export const SCRIPT_ROW_LABEL_KEY: Record<ScriptRowLabel, I18nKey> = {
  passed: "synthetics.script.row.passed",
  failed: "synthetics.script.row.failed",
  failedAsExpected: "synthetics.script.row.failedAsExpected",
  timedOut: "synthetics.script.row.timedOut",
  skipped: "synthetics.script.row.skipped",
  interrupted: "synthetics.script.row.interrupted",
  flaky: "synthetics.script.row.flaky",
  unknown: "synthetics.script.row.unknown",
};

/** Only an `unexpected` outcome is a failure; a skip or an expected failure is not. */
export function isScriptRowFailure(row: { outcome?: string }): boolean {
  return row.outcome === "unexpected";
}

export function countScriptTests(rows: ScriptRowRaw[]): { total: number; failed: number } {
  const tests = rows.filter((r) => r.kind === "test");
  return { total: tests.length, failed: tests.filter(isScriptRowFailure).length };
}

export interface ErrorLocation {
  file: string;
  line: number;
  column: number;
}

/** Parses `file:line:col`. The file part may itself hold colons on Windows-style paths. */
export function parseErrorLocation(loc: string | null | undefined): ErrorLocation | null {
  if (!loc) return null;
  const m = /^(.*):(\d+):(\d+)$/.exec(loc.trim());
  if (!m) return null;
  const line = Number(m[2]);
  const column = Number(m[3]);
  if (!m[1] || line < 1) return null;
  return { file: m[1], line, column };
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/**
 * The source line to mark, or null. A line is marked only when the error file is
 * the script file and the source shown is the source that ran.
 */
export function highlightLine(
  errorLocation: string | null | undefined,
  scriptFilename: string | null | undefined,
  runSha: string | null | undefined,
  currentSha: string | null | undefined,
): number | null {
  if (scriptChangedSinceRun(runSha, currentSha)) return null;
  const loc = parseErrorLocation(errorLocation);
  if (!loc || !scriptFilename) return null;
  if (baseName(loc.file) !== scriptFilename) return null;
  return loc.line;
}

/** True when the run carries a source hash and it differs from the current one. */
export function scriptChangedSinceRun(
  runSha: string | null | undefined,
  currentSha: string | null | undefined,
): boolean {
  if (!runSha || !currentSha) return true;
  return runSha !== currentSha;
}

/** First failing row in tree order, the row the detail panel opens on. */
export function firstFailedRow(roots: ScriptTreeRow[]): ScriptTreeRow | null {
  const flat = flattenScriptTree(roots);
  const failedSteps = flat.filter((r) => r.kind === "step" && isScriptRowFailure(r) && r.error);
  if (failedSteps.length) return failedSteps[0];
  return flat.find((r) => isScriptRowFailure(r)) ?? flat[0] ?? null;
}

/** The screenshot of a row: a step shows the screenshot of its test. */
export function rowScreenshotKey(row: ScriptTreeRow, all: ScriptTreeRow[]): string | null {
  if (row.screenshotKey) return row.screenshotKey;
  let parentId = row.parentId;
  const byId = new Map(all.map((r) => [r.id, r]));
  while (parentId) {
    const p = byId.get(parentId);
    if (!p) return null;
    if (p.screenshotKey) return p.screenshotKey;
    parentId = p.parentId;
  }
  return null;
}

/** Duration as seconds with one decimal, the format the run tree uses. */
export function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

export function formatOffset(ms: number): string {
  return `+${formatSeconds(ms)}`;
}

// ── Save checks ─────────────────────────────────────────────────────────────

export interface ScriptSaveIssues {
  filename?: true;
  source?: "empty" | "tooLarge";
  grep?: true;
  /** The first target placeholder missing from `env`. */
  targetName?: string;
}

/** The checks the server also makes, run before save so the errors land on the fields. */
export function validateScriptForSave(script: BrowserScript, target = ""): ScriptSaveIssues {
  const issues: ScriptSaveIssues = {};
  // Design section 4.2: every target placeholder must be in env, as the server checks.
  const missing = placeholderNames(target).find((name) => !script.env.includes(name));
  if (missing) issues.targetName = missing;
  if (!validateScriptFilename(script.filename)) issues.filename = true;
  if (!script.source.trim()) issues.source = "empty";
  else if (scriptByteSize(script.source) > SCRIPT_MAX_BYTES) issues.source = "tooLarge";
  if (grepLength(script.grep ?? "") > SCRIPT_GREP_MAX) issues.grep = true;
  return issues;
}

// ── Agent approval ──────────────────────────────────────────────────────────

export type AgentScriptsState = "approved" | "waiting" | "notApproved";

interface AgentScriptsSource {
  scripts_approved?: boolean;
  capabilities?: { types?: string[] } | null;
}

/** The Scripts column: an agent that advertises scripts but is not approved is waiting for an admin. */
export function agentScriptsState(agent: AgentScriptsSource): AgentScriptsState {
  if (agent.scripts_approved) return "approved";
  if ((agent.capabilities?.types ?? []).includes("browser-script")) return "waiting";
  return "notApproved";
}

/** An agent on a probe token, or sharing its token, cannot run scripts, so it gets no toggle. */
export function agentCanBeApproved(agent: {
  token_kind?: string;
  shared_token?: boolean;
}): boolean {
  return agent.token_kind !== "probe" && !agent.shared_token;
}
