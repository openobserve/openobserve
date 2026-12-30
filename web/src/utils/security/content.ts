// Copyright 2026 OpenObserve Inc.

import type { DetectionRow } from "@/composables/security/useSiemDetections";
import { isErrorOutcome } from "@/utils/alerts/runOutcome";
import type {
  ApplicableRule,
  CatalogRule,
  CompiledSigma,
  ContentState,
} from "@/services/securitySigma";
import type { SourceType } from "@/services/securitySources";
import { hashOf } from "@/utils/assistant/prompts/format";
import { detectionName } from "@/utils/security/detection";

/** Sigma ids already running as a SIEM detection, with the detections using each. */
export function installedBySigmaId(rows: DetectionRow[]): Map<string, DetectionRow[]> {
  const map = new Map<string, DetectionRow[]>();
  for (const row of rows) {
    const id = row.meta.sigmaId;
    if (!row.meta.isSiem || !id) continue;
    map.set(id, [...(map.get(id) ?? []), row]);
  }
  return map;
}

/** Per Sigma id, the streams a SIEM detection already runs it on; a two-stream rule installs per stream. */
export function installedStreamsBySigmaId(rows: DetectionRow[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    const id = row.meta.sigmaId;
    const stream = String(row.alert.stream_name ?? "");
    if (!row.meta.isSiem || !id || !stream) continue;
    map.set(id, (map.get(id) ?? new Set<string>()).add(stream));
  }
  return map;
}

/** The streams no detection runs the rule on yet. */
export function notInstalledOn(streams: string[], installed: Set<string> | undefined): string[] {
  return installed ? streams.filter((stream) => !installed.has(stream)) : streams;
}

/** A rule some detection runs that still has ready streams without one, so it is also ready. */
export function isPartlyInstalled(row: { installed: boolean; pending: string[] }): boolean {
  return row.installed && row.pending.length > 0;
}

export interface StreamSchema {
  name: string;
  fields: string[];
  /** The server's schema-only match, `null` when nothing fits. */
  sourceId: string | null;
}

/** A stream counts once, under its best match, so the generic catch-all does not also claim it. */
export function streamsBySource(streams: StreamSchema[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const stream of streams) {
    if (!stream.sourceId) continue;
    map.set(stream.sourceId, [...(map.get(stream.sourceId) ?? []), stream.name]);
  }
  return map;
}

export function rulesForSource(source: SourceType, rules: CatalogRule[]): CatalogRule[] {
  return rules.filter((rule) => rule.sources.includes(source.id));
}

/** The org's streams a rule could run on, via the source types it applies to. */
export function streamsForRule(rule: CatalogRule, bySource: Map<string, string[]>): string[] {
  return rule.sources.flatMap((id) => bySource.get(id) ?? []);
}

/** Streams a rule applies to: its log source's streams plus any stream the server compiled it for, so a rule ready to run is always counted as applying. */
export function ruleStreams(
  rule: CatalogRule,
  bySource: Map<string, string[]>,
  checks: StreamCheck[],
): string[] {
  return [...new Set([...streamsForRule(rule, bySource), ...checks.map((c) => c.stream)])];
}

/** One definition for the Content counters: "ready" is always a subset of "applies". */
export function ruleCounts(
  rows: {
    streams: string[];
    runnable: string[];
    matched?: string[];
    /** Ready streams with no detection of the rule yet; without it, any detection counts as installed. */
    pending?: string[];
    installed: boolean;
  }[],
) {
  const isReady = (r: (typeof rows)[number]) =>
    r.pending ? r.pending.length > 0 : (r.matched ?? r.runnable).length > 0 && !r.installed;
  return {
    ready: rows.filter(isReady).length,
    installed: rows.filter((r) => r.installed).length,
    applies: rows.filter((r) => r.streams.length > 0).length,
  };
}

/** Runnable streams whose source the rule was written for; a rule only compiling on another source's shared names is not ready. */
export function matchedRunnable(rule: CatalogRule, checks: StreamCheck[]): string[] {
  return checks
    .filter((c) => c.compiled.runnable && rule.sources.includes(c.source.id))
    .map((c) => c.stream);
}

export interface StreamCheck {
  stream: string;
  source: SourceType;
  compiled: CompiledSigma;
}

/** One stream's compile of its source's whole pack, as the compile API returns it. */
export interface StreamCompile {
  stream: string;
  source: SourceType;
  applicable: ApplicableRule[];
}

/** For every rule key, how it compiles on each of the org's streams it applies to. */
export function checksByRule(compiles: StreamCompile[]): Map<string, StreamCheck[]> {
  const map = new Map<string, StreamCheck[]>();
  for (const { stream, source, applicable } of compiles) {
    for (const { key, compiled } of applicable) {
      map.set(key, [...(map.get(key) ?? []), { stream, source, compiled }]);
    }
  }
  return map;
}

export interface LogsourceGroup {
  key: string;
  label: string;
  count: number;
}

/** Rules grouped by their Sigma logsource, busiest first. */
export function groupByLogsource(rules: CatalogRule[]): LogsourceGroup[] {
  const counts = new Map<string, number>();
  for (const rule of rules) {
    const key = rule.logsourceLabel || "unspecified";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, label: key, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export const logsourceKey = (rule: CatalogRule) => rule.logsourceLabel || "unspecified";

export const DETECTED_RAIL = "var(--color-status-positive)";

export type DetectionState = "erroring" | "notifyFailing" | "disabled" | "enabled";

/** `*_at` fields are microseconds on the v2 list; older rows may carry ms. */
export function toMicros(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e14 ? n : n * 1000;
}

/** `last_outcome` is overwritten every run, so erroring clears on success, unlike a lingering `last_error`. */
export function detectionState(alert: Record<string, any>): DetectionState {
  if (!alert.enabled) return "disabled";
  if (isErrorOutcome(alert.last_outcome)) return "erroring";
  // The rule matched but its notification never landed, so nobody was told.
  if (alert.last_outcome === "notify_failed") return "notifyFailing";
  return "enabled";
}

const CONTENT_STATES: ContentState[] = [
  "current",
  "update_available",
  "edited",
  "deprecated",
  "custom",
];

/** The server's `sigma_content` state for a detection; a server that predates it sends none. */
export function contentStateOf(row: DetectionRow): ContentState | null {
  const value = row.alert.context_attributes?.sigma_content;
  return (CONTENT_STATES as unknown[]).includes(value) ? (value as ContentState) : null;
}

/** The released version the detection runs; unrecorded installs came from v1. */
export function installedVersionOf(row: DetectionRow): number {
  const n = Number(row.alert.context_attributes?.sigma_version);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

/** An edited detection still has a newer version to offer, as a separate detection. */
export function hasNewerVersion(row: DetectionRow, latest: number | null | undefined): boolean {
  const state = contentStateOf(row);
  if (state === "update_available") return true;
  return state === "edited" && !!latest && latest > installedVersionOf(row);
}

export type ContentBadge = "deprecated" | "update" | "edited";

/** The one badge a rule shows for its detections: deprecated, then an update, then an edit. */
export function contentBadge(
  rows: DetectionRow[],
  latest: number | null | undefined,
): ContentBadge | null {
  if (rows.some((r) => contentStateOf(r) === "deprecated")) return "deprecated";
  if (rows.some((r) => hasNewerVersion(r, latest))) return "update";
  if (rows.some((r) => contentStateOf(r) === "edited")) return "edited";
  return null;
}

/** Detections of a rule that the Content page should offer a review for. */
export function needsReview(
  rows: DetectionRow[],
  latest: number | null | undefined,
): DetectionRow[] {
  return rows.filter((r) => contentStateOf(r) === "deprecated" || hasNewerVersion(r, latest));
}

/** The fork keeps the edited detection, so the new one needs a name of its own, at most 100 long. */
export function forkDetectionName(title: string, version: number, stream: string): string {
  const name = detectionName(title);
  const target = detectionName(stream);
  // The version is kept whole: truncating it away would give back the original's name.
  const middle = `_v${version}__`;
  const whole = `${name}${middle}${target}`;
  if (whole.length <= 100) return whole;
  // A cut name ends in a hash of the whole, so two rules on one long stream never share a fork name.
  const tag = `_${hashOf(whole)}`;
  const budget = Math.max(0, 100 - middle.length - tag.length);
  const titleRoom = Math.min(name.length, Math.max(budget - target.length, Math.floor(budget / 2)));
  return `${name.slice(0, titleRoom)}${middle}${target.slice(0, budget - titleRoom)}${tag}`;
}

export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

/** Past this many line pairs the diff shows every line as replaced instead of aligning them. */
const MAX_DIFF_CELLS = 1_000_000;

/** A line diff by longest common subsequence; rule files are short enough to align whole. */
export function yamlLineDiff(before: string, after: string): DiffLine[] {
  const a = before.replace(/\s+$/, "").split("\n");
  const b = after.replace(/\s+$/, "").split("\n");
  if (a.length * b.length > MAX_DIFF_CELLS) {
    return [
      ...a.map((text) => ({ kind: "removed" as const, text })),
      ...b.map((text) => ({ kind: "added" as const, text })),
    ];
  }
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      out.push({ kind: "removed", text: a[i++] });
    } else {
      out.push({ kind: "added", text: b[j++] });
    }
  }
  while (i < a.length) out.push({ kind: "removed", text: a[i++] });
  while (j < b.length) out.push({ kind: "added", text: b[j++] });
  return out;
}

export type DiffRow = DiffLine | { kind: "folded"; count: number };

/** Unchanged runs longer than twice the context fold into one row, so the change stays in view. */
export function foldDiff(lines: DiffLine[], context = 3): DiffRow[] {
  const out: DiffRow[] = [];
  let run: DiffLine[] = [];
  const flush = (atStart: boolean, atEnd: boolean) => {
    const keepHead = atStart ? 0 : context;
    const keepTail = atEnd ? 0 : context;
    if (run.length > keepHead + keepTail + 1) {
      out.push(...run.slice(0, keepHead));
      out.push({ kind: "folded", count: run.length - keepHead - keepTail });
      out.push(...run.slice(run.length - keepTail));
    } else {
      out.push(...run);
    }
    run = [];
  };
  for (const line of lines) {
    if (line.kind === "same") {
      run.push(line);
      continue;
    }
    flush(out.length === 0, false);
    out.push(line);
  }
  flush(out.length === 0, true);
  return out;
}
