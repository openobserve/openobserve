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

import { memoryLine, type MemoryLine } from "@/components/ai_memory/memory";
import type { ChatMessage, ContentBlock, NavigationAction } from "@/ts/interfaces/chat";
import {
  epochMs,
  isSqlStatement,
  sqlStreamOf,
  streamTypeOf,
} from "@/utils/assistant/explorerRoutes";

import { raw } from "@/types/i18n";
import { redactText } from "@/utils/assistant/prompts/redact";
import { maskSignedParams } from "@/utils/assistant/resultPreview";
import { gt } from "@/types/i18n";
import { parseSearchError } from "@/utils/query/searchError";

import type { QueryRef } from "./actions/types";
import { approvalFailureText } from "./approvalRefusal";
import type { ContextChip } from "./context/types";
import {
  buildNavigationRoute,
  isFirstPartyTool,
  isWriteTool,
  navigationObjectKey,
} from "./navigationRoutes";
import { isVendorLabel } from "./vendorTools";

/** A typed query from a `query` frame or a tool result's `query`; times are epoch ms. */
export interface QueryBlockData {
  language: QueryRef["language"];
  text: string;
  stream?: string;
  streamType?: string;
  from?: number;
  to?: number;
  validated?: boolean;
  callId?: string;
}

/** A `navigation_action` as the reducer keeps it: never its label, ids bounded. */
export interface LinkBlockData {
  resourceType: string;
  action: string;
  target: Record<string, unknown>;
  /** A redacted reader's copy: it names the kind of view, never its query, stream or window. */
  redacted?: boolean;
}

/** C4 `chart_series` as the transcript keeps it: x in microseconds, at most 10 series of 120 points. */
export interface ChartSeries {
  xUnit: "us";
  series: ChartLine[];
}

export interface ChartLine {
  name: string;
  points: [number, number][];
}

/** What `complete` says about its turn, kept on the answer so a reload shows the same footer and vote. */
export interface FooterData {
  traceId?: string;
  /** The server's id of the turn, from `turn_started`; the vote names it. */
  serverTurnId?: string;
  usage?: FooterUsage;
  contextUsed?: string[];
  persisted?: boolean;
  durationMs?: number;
  /** C4: the chart `complete` carried; not stored by the server, so a reloaded turn has none. */
  chartSeries?: ChartSeries;
}

export interface FooterUsage {
  credits?: number;
}

/** A tool result cut to what the trail shows: the first rows, counts and CLI output. */
export interface StepResult {
  hits?: Record<string, string>[];
  /** A listing tool's first rows, in the column order its preview names. */
  items?: Record<string, string>[];
  columns?: string[];
  /** An object read's scalar fields, in order. */
  fields?: [string, string][];
  total?: number;
  took?: number;
  scannedBytes?: number;
  stdout?: string;
  exitCode?: number;
  /** CLI output line counts and VRL test input events, from the tool's summary. */
  stdoutLines?: number;
  stderrLines?: number;
  inputEvents?: number;
  truncated?: boolean;
}

export interface FindingsData {
  likelyCause: string;
  confidence: "high" | "medium" | "low" | "inconclusive";
  evidence: { text: string; callId?: string; kind: "verified" | "inferred" }[];
  ruledOut: string[];
  unknowns: string[];
  nextSteps: string[];
}

export type StepKind =
  | "query"
  | "promql"
  | "traces"
  | "stream_list"
  | "schema"
  | "cli"
  | "create"
  | "update"
  | "delete"
  | "delete_request"
  | "tool";

/** `waiting`: a queued delete whose card nobody has decided yet. */
export type StepStateName = "running" | "done" | "failed" | "interrupted" | "waiting";

/** The chat an answer sits in: a later turn may decide or withdraw its delete card. */
export interface StepChat {
  messages: readonly ChatMessage[];
  live: boolean;
}

/** One trail row's facts; the component composes the sentence from them. */
export interface StepFacts {
  callId: string;
  /** 1-based position in the trail. */
  n: number;
  tool: string;
  kind: StepKind;
  state: StepStateName;
  target: string | null;
  query: QueryRef | null;
  range: { from: number; to: number } | null;
  rows: number | null;
  count: number | null;
  tookMs: number | null;
  /** The tool's own failure message, bounded; shown as text, never as HTML. */
  error: string | null;
  /** The failure's own sentence for the row's title; `error` keeps the whole body for the open row. */
  errorLine: string | null;
  suggestion: string | null;
  result: StepResult | null;
  command: string | null;
  /** An `update_memory` call's own one-line outcome, which the trail shows as is. */
  memory?: MemoryLine | null;
  /** The resource a read or write named, as the reducer routed it; null when it named none. */
  link: NavigationAction | null;
  /** The folder a listing step was scoped to. */
  folder?: string;
}

/** One row of an answer's trail: its first step and the steps folded under it. */
export interface TrailGroup {
  step: StepFacts;
  folded: StepFacts[];
}

/** A fence of the answer as a runnable query. */
export interface FenceQuery {
  query: QueryRef;
  rangeSource: "step" | "turn" | "page";
  sourceStep: StepFacts | null;
}

export const MAX_HIT_ROWS = 10;

export const MAX_RESULT_ROWS = 50;

const MAX_HIT_COLUMNS = 20;

const MAX_PREVIEW_FIELDS = 12;

const MAX_CELL_CHARS = 500;

const MAX_TEXT_CHARS = 20_000;

const MAX_OUTPUT_CHARS = 16_000;

const MAX_MESSAGE_CHARS = 300;

const MAX_LIST_ITEMS = 20;

const QUERY_KINDS: ReadonlySet<StepKind> = new Set(["query", "promql", "traces"]);

const POLICY_CODES: ReadonlySet<string> = new Set(["permission_denied_tool", "data_level_blocked"]);

const CLI_TOOL = /command|cli|shell|kubectl|exec/i;

// o2-ai words a failed call as "Error {status}: {body}", the body often the server's JSON error.
const HTTP_ERROR = /^Error (\d{3}):\s*([\s\S]*)$/;

const STREAM_CHIPS: ReadonlySet<string> = new Set([
  "stream",
  "log_row",
  "field",
  "cell",
  "query_error",
  "span",
]);

const ROW_WINDOW_MS = 60_000;

const NUMERIC_TIME = /^\d+(\.\d+)?$/;

export const MAX_CHART_SERIES = 10;

// The card is a glance at an untrusted wire; the explorer one click away draws every point.
export const MAX_CHART_POINTS = 120;

const MAX_SERIES_NAME_CHARS = 200;

const ARG_KEYS = [
  "stream_name",
  "stream",
  "stream_type",
  "sql",
  "query",
  "start_time",
  "end_time",
  "start",
  "end",
  "command",
  "name",
] as const;

/** The call arguments the trail and the query block read, each string bounded. */
export function boundedArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, any>;
  const body = source.request_body?.query ?? {};
  const out: Record<string, unknown> = {};
  for (const key of ARG_KEYS) {
    const value =
      source[key] ??
      (key === "sql" || key === "start_time" || key === "end_time" ? body[key] : undefined);
    const kept = boundedValue(value);
    if (kept !== undefined) out[key] = kept;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A tool response cut to the first rows and the counts; anything else is dropped. */
export function boundedResult(raw: unknown): StepResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  const out: StepResult = {};
  if (Array.isArray(source.hits)) out.hits = source.hits.slice(0, MAX_HIT_ROWS).map(boundedRow);
  if (Array.isArray(source.items)) out.items = source.items.slice(0, MAX_HIT_ROWS).map(boundedRow);
  if (Array.isArray(source.columns))
    out.columns = source.columns
      .filter((column): column is string => typeof column === "string")
      .slice(0, MAX_HIT_COLUMNS)
      .map((column) => column.slice(0, 100));
  if (Array.isArray(source.fields)) out.fields = boundedFields(source.fields);
  const total = finite(source.total);
  if (total !== null) out.total = total;
  const took = finite(source.took);
  if (took !== null) out.took = took;
  const scanned = finite(source.scan_size);
  if (scanned !== null) out.scannedBytes = scanned * 1024 * 1024;
  const stdout =
    typeof source.stdout === "string"
      ? source.stdout
      : typeof source.output === "string"
        ? source.output
        : null;
  if (stdout !== null) out.stdout = stdout.slice(0, MAX_OUTPUT_CHARS);
  const exit = finite(source.exit_code);
  if (exit !== null) out.exitCode = exit;
  if (source.truncated === true || (stdout?.length ?? 0) > MAX_OUTPUT_CHARS) out.truncated = true;
  return Object.keys(out).length ? out : undefined;
}

// Each field is a `[name, value]` pair; anything else on the wire is dropped.
function boundedFields(raw: unknown[]): [string, string][] {
  return raw
    .filter(
      (pair): pair is [string, unknown] =>
        Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string",
    )
    .slice(0, MAX_PREVIEW_FIELDS)
    .map(([key, value]) => [key.slice(0, 100), cellText(value)]);
}

/** One result row as display strings, at most 20 columns of 500 characters. */
export function boundedRow(row: unknown): Record<string, string> {
  if (!row || typeof row !== "object") return {};
  return Object.fromEntries(
    Object.entries(row as Record<string, unknown>)
      .slice(0, MAX_HIT_COLUMNS)
      .map(([key, value]) => [key.slice(0, 100), cellText(value)]),
  );
}

/** A typed query payload, or null when it has no text. */
export function boundedQuery(raw: unknown, callId?: string): QueryBlockData | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, any>;
  const text = typeof source.text === "string" ? source.text.trim().slice(0, MAX_TEXT_CHARS) : "";
  if (!text) return null;
  const language = languageOf(source.language);
  const range = source.time_range ?? source;
  const from = epochMs(range.from);
  const to = epochMs(range.to);
  return {
    language,
    text,
    ...(typeof source.stream === "string" &&
      source.stream && { stream: source.stream.slice(0, 200) }),
    ...(streamTypeOf(source.stream_type) && { streamType: streamTypeOf(source.stream_type) }),
    ...(from !== null && to !== null && to > from && { from, to }),
    ...(typeof source.validated === "boolean" && { validated: source.validated }),
    ...(callId && { callId }),
  };
}

const NON_MEASURE_NAME =
  /(^|[\s_.])(timestamp|time|ts|date|id|uuid)$|^_?timestamp$|_(time|at|id)$/i;
const EPOCH_RANGES: [number, number][] = [
  [1e9, 4.1e9],
  [1e12, 4.1e12],
  [1e15, 4.1e15],
];

// A column that is a time or an id, or whose values are all epochs, is not a measure to plot.
function isNonMeasure(name: string, points: [number, number][]): boolean {
  if (NON_MEASURE_NAME.test(name.split(" / ").at(-1) ?? name)) return true;
  return EPOCH_RANGES.some(([lo, hi]) => points.every(([, y]) => y >= lo && y <= hi));
}

// The wire is untrusted: a set past the series cap, or a point that is not two finite numbers, is dropped, never the answer.
export function boundedChartSeries(value: unknown): ChartSeries | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { x_unit?: unknown; series?: unknown };
  if (raw.x_unit !== "us" || !Array.isArray(raw.series)) return null;
  if (raw.series.length > MAX_CHART_SERIES) return null;
  const series = raw.series.flatMap((entry): ChartLine[] => {
    const line = entry as { name?: unknown; points?: unknown } | null;
    if (!line || !Array.isArray(line.points)) return [];
    const valid = line.points.filter(
      (point): point is [number, number] =>
        Array.isArray(point) &&
        point.length === 2 &&
        Number.isFinite(point[0]) &&
        Number.isFinite(point[1]),
    );
    const points = downsample(valid, MAX_CHART_POINTS).map(([x, y]) => [x, y] as [number, number]);
    if (!points.length) return [];
    const name = typeof line.name === "string" && line.name ? line.name : "value";
    if (isNonMeasure(name, points)) return [];
    return [{ name: name.slice(0, MAX_SERIES_NAME_CHARS), points }];
  });
  return series.some((line) => line.points.length >= 2) ? { xUnit: "us", series } : null;
}

// Each bucket keeps its min and max, so a one-point spike survives; the first and last points keep the whole range.
function downsample(items: [number, number][], cap: number): [number, number][] {
  if (items.length <= cap) return items;
  const middle = items.slice(1, -1);
  const size = Math.ceil(middle.length / ((cap - 2) / 2));
  const kept: [number, number][] = [items[0]];
  for (let i = 0; i < middle.length; i += size) {
    const bucket = middle.slice(i, i + size);
    const lo = bucket.reduce((a, p) => (p[1] < a[1] ? p : a));
    const hi = bucket.reduce((a, p) => (p[1] > a[1] ? p : a));
    kept.push(...(lo === hi ? [lo] : lo[0] < hi[0] ? [lo, hi] : [hi, lo]));
  }
  kept.push(items.at(-1)!);
  return kept;
}

/** A findings frame as the card reads it; `null` when it is not a usable payload. */
export function boundedFindings(raw: unknown): FindingsData | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const confidence = source.confidence;
  if (
    typeof source.likely_cause !== "string" ||
    (confidence !== "high" &&
      confidence !== "medium" &&
      confidence !== "low" &&
      confidence !== "inconclusive")
  )
    return null;
  const list = (value: unknown) =>
    Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === "string" && !!item.trim())
          .slice(0, MAX_LIST_ITEMS)
          .map((item) => item.slice(0, MAX_MESSAGE_CHARS))
      : [];
  const evidence = Array.isArray(source.evidence)
    ? source.evidence.slice(0, MAX_LIST_ITEMS).flatMap((item) => {
        const entry = item as Record<string, unknown>;
        if (
          typeof entry?.text !== "string" ||
          (entry.kind !== "verified" && entry.kind !== "inferred")
        )
          return [];
        return [
          {
            text: entry.text.slice(0, MAX_MESSAGE_CHARS),
            kind: entry.kind as "verified" | "inferred",
            ...(typeof entry.call_id === "string" &&
              entry.call_id && { callId: entry.call_id.slice(0, 64) }),
          },
        ];
      })
    : [];
  return {
    likelyCause: source.likely_cause.slice(0, MAX_MESSAGE_CHARS),
    confidence,
    evidence,
    ruledOut: list(source.ruled_out),
    unknowns: list(source.unknowns),
    nextSteps: list(source.next_steps),
  };
}

/** The `usage` of `complete`; only the credit count is read, and only when the server says one. */
export function footerUsage(raw: unknown): FooterUsage | undefined {
  const credits = finite((raw as { credits?: unknown } | null | undefined)?.credits);
  return credits === null ? undefined : { credits };
}

/** The answer's steps in order; a policy refusal renders as its notice, not as a row. */
export function stepsOf(
  message: ChatMessage | null | undefined,
  org: string,
  chat?: StepChat,
): StepFacts[] {
  return stepsOfBlocks(message?.contentBlocks ?? [], org, chat);
}

/** How many steps an answer took, counted as the rows its trail opens to. */
export function answerStepCount(blocks: ContentBlock[] | null | undefined): number {
  return trailRowCount(stepsOfBlocks(blocks ?? [], ""));
}

/** A block that is one row of the steps trail; a held or policy-refused call is not. */
export function isStepBlock(block: ContentBlock): boolean {
  return (
    block.type === "tool_call" &&
    !!block.tool &&
    !block.pendingConfirmation &&
    !POLICY_CODES.has(block.errorType ?? "")
  );
}

function stepsOfBlocks(all: ContentBlock[], org: string, chat?: StepChat): StepFacts[] {
  const blocks = all.filter(isStepBlock);
  const decisions = chat ? chat.messages.flatMap((message) => message.contentBlocks ?? []) : all;
  return blocks.map((block, index) =>
    withDeleteDecision(stepFacts(block, index + 1, org), all, decisions, chat?.live ?? false),
  );
}

/** Only a live step is running; a stored one without its result never reads as done. */
export function stateOf(block: ContentBlock): StepStateName {
  if (block.stepState) return block.stepState;
  if (block.success === true) return "done";
  if (block.success === false) return "failed";
  return "interrupted";
}

/** The ranges the turn's query steps evaluated, first seen first. */
export function windowsOf(steps: StepFacts[]): { step: StepFacts; from: number; to: number }[] {
  const seen = new Set<string>();
  const out: { step: StepFacts; from: number; to: number }[] = [];
  for (const step of steps) {
    if (!QUERY_KINDS.has(step.kind) || !step.range || step.state === "failed") continue;
    const key = `${step.range.from}:${step.range.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ step, ...step.range });
  }
  return out;
}

/** How many queries the turn ran to a result. */
export function queryCount(steps: StepFacts[]): number {
  return steps.filter((step) => QUERY_KINDS.has(step.kind) && step.state === "done").length;
}

/** Rows the finished trail shows, as `trailGroups` folds them; the live status counts the same. */
export function trailRowCount(steps: StepFacts[]): number {
  return trailGroups(steps).length;
}

/** The trail's rows for every view: read schemas fold into the first, and a run of identical finished non-query steps into its first. */
export function trailGroups(steps: StepFacts[]): TrailGroup[] {
  const schemas = steps.filter((step) => step.kind === "schema" && step.state === "done");
  const out: TrailGroup[] = [];
  let lastKey: string | null = null;
  for (const step of steps) {
    if (schemas.length > 1 && schemas.includes(step)) {
      if (step === schemas[0]) out.push({ step, folded: schemas.slice(1) });
      lastKey = null;
      continue;
    }
    // Each query stays its own row, so "N queries" counts the rows it opens to.
    const key = step.state === "done" && !QUERY_KINDS.has(step.kind) ? sameStepKey(step) : null;
    if (key !== null && key === lastKey) out.at(-1)!.folded.push(step);
    else out.push({ step, folded: [] });
    lastKey = key;
  }
  return out;
}

/** Every query of the answer ran and reported zero rows; a policy-denied call or an unknown count is never empty (PO A26). */
export function answerQueriesAllEmpty(
  message: ChatMessage | null | undefined,
  org: string,
): boolean {
  // The trail drops policy-denied calls, so they are looked for on the raw blocks.
  const denied = (message?.contentBlocks ?? []).some(
    (block) => block.type === "tool_call" && POLICY_CODES.has(block.errorType ?? ""),
  );
  if (denied) return false;
  const queries = stepsOf(message, org).filter((step) => QUERY_KINDS.has(step.kind));
  return queries.length > 0 && queries.every((step) => step.state === "done" && step.rows === 0);
}

/** Newest data the answer's queries read, epoch ms; `null` when no query ran. */
export function answerDataAt(steps: StepFacts[]): number | null {
  const ends = steps.flatMap((step) => (step.range ? [step.range.to] : []));
  return ends.length ? Math.max(...ends) : null;
}

/** Past this the answer says how old its data is, and the last turn offers Re-run. */
export const STALE_AFTER_MS = 60 * 60_000;

/** True when the data behind an answer is old enough to say so. */
export function isStaleAnswer(steps: StepFacts[], now: number): boolean {
  const at = answerDataAt(steps);
  return at !== null && now - at >= STALE_AFTER_MS;
}

/** Claim numbers by distinct `call_id` in order of first citation. */
export function claimNumbers(claims: string[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const id of claims) if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
  return numbers;
}

/** A closed fence as a query: its step when the text matches, else the turn's window on its stream, else the page's. */
export function fenceQuery(
  code: string,
  lang: string,
  steps: StepFacts[],
  org: string,
  page: { from: number; to: number } | null,
): FenceQuery | null {
  const language = fenceLanguage(lang);
  if (!language || !code.trim()) return null;
  const text = code.trim().slice(0, MAX_TEXT_CHARS);
  const normal = normalise(text);
  // The agent's last run of a query is the one its answer reports, so a retry over a wider window wins.
  const exact =
    steps.findLast((step) => step.query && normalise(step.query.text) === normal) ?? null;
  const named = language === "sql" ? sqlStreamOf(text) : undefined;
  const sameStream =
    exact ??
    steps.findLast((step) => step.range && !!named && step.query?.stream === named) ??
    null;
  const stream = exact?.query?.stream ?? named;
  const streamType =
    exact?.query?.streamType ?? (language === "promql" ? "metrics" : sameStream?.query?.streamType);
  const range = sameStream?.range ?? page;
  return {
    query: {
      language,
      text,
      ...(stream && { stream }),
      ...(streamType && { streamType }),
      ...(range && { from: range.from, to: range.to }),
      org,
    },
    rangeSource: exact ? "step" : sameStream ? "turn" : "page",
    sourceStep: exact,
  };
}

/** The window a prompt asked about: its time chip, else the page's window when it was sent. */
export function promptRange(
  prompt: ChatMessage | null | undefined,
  sent?: { from: number; to: number } | null,
): { from: number; to: number } | null {
  const chip = prompt?.chips?.find((candidate) => candidate.kind === "time");
  const from = chip?.ref?.from;
  const to = chip?.ref?.to;
  if (typeof from === "number" && typeof to === "number" && to > from) return { from, to };
  return prompt?.sentWindow ?? sent ?? null;
}

/** The non-AI path of a failed turn: its last query step over its own or the prompt's window. */
export function manualRouteOf(
  answer: ChatMessage | null | undefined,
  range: { from: number; to: number } | null,
  org: string,
): QueryRef | null {
  const steps = stepsOf(answer, org).filter((step) => step.query && QUERY_KINDS.has(step.kind));
  const last = steps.at(-1)?.query;
  if (!last) return null;
  return last.from && last.to ? last : { ...last, ...(range ?? {}) };
}

/** The tool-result routes worth a card: a first-party create or update result whose object has a page. */
export function toolLinksOf(message: ChatMessage | null | undefined): NavigationAction[] {
  const blocks = message?.contentBlocks ?? [];
  // A navigation frame for the same object is the agent's own link, so the derived one steps aside.
  const framed = new Set(
    blocks.flatMap((block) => {
      const link = block.type === "link" && !block.link?.redacted ? block.link : undefined;
      const key = link
        ? navigationObjectKey({ resource_type: link.resourceType, target: link.target })
        : null;
      return key ? [key] : [];
    }),
  );
  return blocks.flatMap((block) =>
    block.type === "tool_call" &&
    block.navigationAction?.action === "navigate_direct" &&
    isFirstPartyTool(block.tool) &&
    isWriteTool(block.tool) &&
    stateOf(block) === "done" &&
    !!buildNavigationRoute(block.navigationAction, "") &&
    !framed.has(navigationObjectKey(block.navigationAction) ?? "")
      ? [block.navigationAction]
      : [],
  );
}

/** The footer data `complete` left on the answer, if any. */
export function footerOf(message: ChatMessage | null | undefined): FooterData | null {
  const block = message?.contentBlocks?.find((candidate) => candidate.type === "footer");
  return block?.footer ?? null;
}

/** A chip's Open in {page}: its query, else its stream, over its range or one minute around its row. */
export function chipOpenQuery(chip: ContextChip, org: string): QueryRef | null {
  const ref = chip.ref;
  const stream = ref?.stream;
  const streamType = streamTypeOf(ref?.streamType);
  const sql = chip.kind === "query" && typeof chip.data === "string" ? chip.data.trim() : "";
  if (!sql && (!stream || !STREAM_CHIPS.has(chip.kind))) return null;
  const range =
    ref?.from && ref?.to && ref.to > ref.from
      ? { from: ref.from, to: ref.to }
      : rowWindow(chip.data);
  return {
    language: streamType === "metrics" && sql && !isSqlStatement(sql) ? "promql" : "sql",
    text: sql ? sql.slice(0, MAX_TEXT_CHARS) : `SELECT * FROM "${stream!.replace(/"/g, "")}"`,
    ...(stream && { stream }),
    ...(streamType && { streamType }),
    ...(range ?? {}),
    org,
  };
}

/** Where a turn's asked window is kept beside its blocks. */
export function turnAnnotationKey(turnId: string, what: "window"): string {
  return `turn:${turnId}:${what}`;
}

// Everything a row shows of a finished step but its timing; equal keys read as the same row.
function sameStepKey(step: StepFacts): string {
  const { tool, kind, target, query, range, rows, count, result, command, memory, folder } = step;
  return JSON.stringify([
    tool,
    kind,
    target,
    query?.text,
    range,
    rows,
    count,
    result,
    command,
    memory,
    folder,
  ]);
}

function stepFacts(block: ContentBlock, n: number, org: string): StepFacts {
  const tool = block.tool ?? "";
  const args = {
    ...(block.context ?? {}),
    ...flatContext(block.context),
    ...(block.callArgs ?? {}),
  };
  const kind = kindOf(tool, args);
  const query = stepQuery(block, kind, args, org);
  const summary = block.summary as unknown;
  const summaryRecord =
    summary && typeof summary === "object" ? (summary as Record<string, unknown>) : null;
  const summaryCount = summaryRecord ? finite(summaryRecord.count) : firstNumber(summary);
  const result = withSummaryCounts(block.result ?? null, summaryRecord);
  const rows = QUERY_KINDS.has(kind)
    ? (summaryCount ?? result?.total ?? result?.hits?.length ?? null)
    : null;
  const failed = stateOf(block) === "failed";
  return {
    callId: block.call_id || `step-${n}`,
    n,
    tool,
    kind,
    state: stateOf(block),
    target: text(args.stream_name) ?? text(args.stream) ?? query?.stream ?? text(args.name) ?? null,
    query,
    range: query?.from && query?.to ? { from: query.from, to: query.to } : null,
    rows,
    count: QUERY_KINDS.has(kind) ? null : summaryCount,
    tookMs: (summaryRecord ? finite(summaryRecord.took) : null) ?? result?.took ?? null,
    error: failed ? redactedText(block.resultMessage) : null,
    errorLine: failed ? redactedText(errorLineOf(block.resultMessage)) : null,
    suggestion: failed ? redactedText(block.suggestion) : null,
    result,
    command: kind === "cli" ? (text(args.command) ?? null) : null,
    memory: tool === "update_memory" && !failed ? memoryLine(block.resultMessage) : null,
    link:
      block.navigationAction?.action === "navigate_direct" && isFirstPartyTool(tool)
        ? block.navigationAction
        : null,
    ...(folderOf(args) && { folder: folderOf(args) }),
  };
}

// A queued delete deleted nothing yet: its row follows the decision on the card that holds it.
// o2-ai sends no card for a stopped, errored or refused turn, so a finished turn without one deleted nothing.
function withDeleteDecision(
  step: StepFacts,
  own: ContentBlock[],
  decisions: ContentBlock[],
  live: boolean,
): StepFacts {
  if (step.kind !== "delete_request" || step.state === "running" || step.state === "failed")
    return step;
  const card = deleteCard(step, own);
  const resolved = card
    ? latestResolution(decisions, (entry) => entry.id === card.id)
    : latestResolution(own, (entry) => !!entry.items?.some((item) => item.name === step.target));
  if (!resolved) {
    if (card?.recorded)
      return { ...step, state: card.recorded.status === "approved" ? "done" : "interrupted" };
    const pending = card ? !card.noDecision : live && step.state === "done";
    return { ...step, state: pending ? "waiting" : "interrupted" };
  }
  const item = resolved.items?.find((entry) => entry.name === step.target);
  const status =
    !resolved.approved || resolved.outcome === "denied"
      ? "skipped"
      : (item?.status ?? (resolved.outcome === "failed" ? "failed" : "done"));
  if (status === "done") return { ...step, state: "done" };
  if (status === "failed") {
    const message = item?.message ?? resolved.detail;
    const why =
      message || item?.code ? approvalFailureText({ code: item?.code, message }, gt) : null;
    return { ...step, state: "failed", error: redactedText(why) };
  }
  return { ...step, state: "interrupted" };
}

function deleteCard(step: StepFacts, own: ContentBlock[]) {
  const cards = own.flatMap((block) =>
    block.type === "approval" && block.approval?.kind === "delete" ? [block.approval] : [],
  );
  return (
    cards.find((candidate) => candidate.callId === step.callId) ??
    cards.find((candidate) => candidate.targets.some((target) => target.name === step.target))
  );
}

function latestResolution(
  blocks: ContentBlock[],
  ours: (resolved: NonNullable<ContentBlock["resolved"]>) => boolean,
) {
  let latest: NonNullable<ContentBlock["resolved"]> | null = null;
  for (const block of blocks)
    if (block.type === "approval_result" && block.resolved && ours(block.resolved))
      latest = block.resolved;
  return latest;
}

// CLI and VRL tool results carry their counts in the summary, not the response.
const SUMMARY_COUNTS = {
  return_code: "exitCode",
  stdout_lines: "stdoutLines",
  stderr_lines: "stderrLines",
  input_count: "inputEvents",
} as const;

function withSummaryCounts(
  result: StepResult | null,
  summary: Record<string, unknown> | null,
): StepResult | null {
  if (!summary) return result;
  const counts: StepResult = {};
  for (const [from, to] of Object.entries(SUMMARY_COUNTS)) {
    const value = finite(summary[from]);
    if (value !== null) counts[to] = value;
  }
  return Object.keys(counts).length ? { ...counts, ...result } : result;
}

// A row chip opens its stream one minute either side of the row.
function rowWindow(data: unknown): { from: number; to: number } | null {
  const row = Array.isArray(data) ? data[0] : data;
  const ts = epochMs((row as Record<string, unknown> | null)?._timestamp);
  return ts === null ? null : { from: ts - ROW_WINDOW_MS, to: ts + ROW_WINDOW_MS };
}

function stepQuery(
  block: ContentBlock,
  kind: StepKind,
  args: Record<string, unknown>,
  org: string,
): QueryRef | null {
  const typed = block.query;
  if (typed) return { ...typed, org };
  if (!QUERY_KINDS.has(kind)) return null;
  const sql = text(args.sql) ?? text(args.query);
  if (!sql) return null;
  const stream =
    text(args.stream_name) ??
    text(args.stream) ??
    (kind === "promql" ? undefined : sqlStreamOf(sql));
  const from = timeArg(args.start_time ?? args.start);
  const to = timeArg(args.end_time ?? args.end);
  // SearchSQL names its stream type `type`.
  const streamType =
    streamTypeOf(args.stream_type) ??
    streamTypeOf(args.type) ??
    (kind === "promql" ? "metrics" : kind === "traces" ? "traces" : undefined);
  return {
    language: kind === "promql" ? "promql" : "sql",
    text: sql.slice(0, MAX_TEXT_CHARS),
    ...(stream && { stream }),
    ...(streamType && { streamType }),
    ...(from !== null && to !== null && to > from && { from, to }),
    org,
  };
}

// The model picks the unit of a window it sends, so seconds, ms, µs, ns and ISO all arrive; magnitude tells them apart after 1973.
function timeArg(value: unknown): number | null {
  const raw = typeof value === "string" ? value.trim() : value;
  const n =
    typeof raw === "string" && raw !== ""
      ? NUMERIC_TIME.test(raw)
        ? Number(raw)
        : Date.parse(raw)
      : raw;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  if (n > 1e17) return Math.round(n / 1e6);
  if (n > 1e14) return Math.round(n / 1000);
  if (n < 1e11) return Math.round(n * 1000);
  return Math.round(n);
}

// The `tool_call` context nests the search under `request_body.query` in some shapes.
function flatContext(context: Record<string, any> | undefined): Record<string, unknown> {
  const query = context?.request_body?.query;
  if (!query || typeof query !== "object") return {};
  return { sql: query.sql, start_time: query.start_time, end_time: query.end_time };
}

// A tool's error can echo the credential it was sent, so every view reads it redacted.
function redactedText(value: unknown): string | null {
  const text = bounded(value);
  return text === null ? null : maskSignedParams(redactText(text));
}

// Read before the cut, which can break the JSON; the search reader unwraps its envelope too.
function errorLineOf(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  const http = HTTP_ERROR.exec(text);
  const error = http ? { response: { status: Number(http[1]), data: jsonOr(http[2]) } } : text;
  return String(parseSearchError(error, raw(text)).message);
}

function jsonOr(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function folderOf(args: Record<string, unknown>): string | undefined {
  return text(args.folder) ?? text(args.folder_id) ?? undefined;
}

function kindOf(tool: string, args: Record<string, unknown>): StepKind {
  if (isVendorLabel(tool)) return "tool";
  const name = tool.replace(/^o2_/, "");
  if (/^searchsql$/i.test(name)) return "query";
  if (/promql|prometheus/i.test(name)) return "promql";
  if (/trace/i.test(name) && /search|latest/i.test(name)) return "traces";
  if (/^streamlist$/i.test(name)) return "stream_list";
  if (/^streamschema$/i.test(name)) return "schema";
  // `o2_delete` only queues the target for an end-of-turn card; named deletes run after approval.
  if (/^delete$/i.test(name)) return "delete_request";
  if (/^delete/i.test(name)) return "delete";
  if (/^update/i.test(name)) return "update";
  if (/^create/i.test(name)) return "create";
  if (CLI_TOOL.test(name) || typeof args.command === "string") return "cli";
  return "tool";
}

function fenceLanguage(lang: string): QueryRef["language"] | null {
  const name = lang.toLowerCase();
  if (name === "sql") return "sql";
  if (name === "promql") return "promql";
  if (name === "vrl") return "vrl";
  return null;
}

function languageOf(value: unknown): QueryRef["language"] {
  const name = String(value ?? "").toLowerCase();
  return name === "promql" || name === "vrl" || name === "regex" ? name : "sql";
}

function normalise(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/;\s*$/, "").trim().toLowerCase();
}

function boundedValue(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, MAX_TEXT_CHARS);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string"))
    return value.slice(0, 10).join(",").slice(0, 400);
  return undefined;
}

function cellText(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : JSON.stringify(value);
  return (raw ?? "").slice(0, MAX_CELL_CHARS);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function bounded(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, MAX_MESSAGE_CHARS)
    : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// "Found 3 log streams" → 3: a string summary still carries its count.
function firstNumber(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /\d[\d,]*/.exec(value);
  return match ? Number(match[0].replace(/,/g, "")) : null;
}
