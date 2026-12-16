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

import { nextTick, type ComputedRef, type InjectionKey } from "vue";

import {
  answerDataAt,
  stepDoneLabel,
  stepLabelOf,
  toolWords,
  isVendorLabel,
  windowsOf,
  type QueryRef,
  type StepFacts,
  type TrailGroup,
} from "@/composables/assistant/pure";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatCount, formatElapsed, formatOrgRange, uiIntlLocale } from "@/utils/formatters";

/** One entry of an answer's Sources list, which its superscripts link to. */
export interface ClaimSource {
  n: number;
  /** The list item's element id. */
  id: string;
  step: StepFacts;
  title: I18nText;
}

/** One kind of work the summary line names, in the order it names them. */
type WorkKind = "listed" | "schema" | "queries" | "commands" | "changes" | "tools" | "failed";

const LANGUAGE_LABELS: Record<QueryRef["language"], string> = {
  sql: "SQL",
  promql: "PromQL",
  vrl: "VRL",
  regex: "Regex",
};

const QUERY_KINDS: ReadonlySet<StepFacts["kind"]> = new Set(["query", "promql", "traces"]);

const CHANGE_KINDS: ReadonlySet<StepFacts["kind"]> = new Set([
  "create",
  "update",
  "delete",
  "delete_request",
]);

const WORK_ORDER: readonly WorkKind[] = [
  "listed",
  "schema",
  "queries",
  "commands",
  "changes",
  "tools",
  "failed",
];

// The kinds whose phrase states how many rows it covers.
const COUNTED_WORK: ReadonlySet<WorkKind> = new Set([
  "queries",
  "commands",
  "changes",
  "tools",
  "failed",
]);

const HOUR_MS = 3_600_000;

// Up to two days an age reads in hours, then in days.
const HOURS_SHOWN = 48;

const MAX_DETAIL_NAMES = 3;

const SQL_SHAPE =
  /^SELECT\s+([\s\S]+?)\s+FROM\s+\S+(?:\s+WHERE\s+([\s\S]+?))?(\s+(?:GROUP|ORDER|LIMIT|HAVING)\b[\s\S]*)?;?$/i;

const AND_AT = /^\sAND\s$/i;

// The row cap the agent adds to every query tells two rows apart by nothing.
const LIMIT_TAIL = /\s*\bLIMIT\s+\d+(?:\s+OFFSET\s+\d+)?\s*$/i;

/** One answer's claim numbers by `call_id`, so prose marks and findings marks agree. */
export const claimNumbersKey: InjectionKey<ComputedRef<Map<string, number>>> =
  Symbol("claimNumbers");

/** The cited steps an answer lists under Sources, by `call_id`; a claim on any other step has none. */
export const claimSourcesKey: InjectionKey<ComputedRef<Map<string, ClaimSource>>> =
  Symbol("claimSources");

/** Opens the answer's Sources, whose items exist only while it is open, before a mark jumps there. */
export const openSourcesKey: InjectionKey<() => Promise<void>> = Symbol("openSources");

/** "13:43–13:58 IST" in the org zone, minute precision. */
export function rangeText(range: { from: number; to: number }): I18nText {
  return raw(formatOrgRange(range.from, range.to));
}

/** The language as it is written everywhere: SQL, PromQL, VRL, Regex. */
export function languageLabel(language: QueryRef["language"]): I18nText {
  return raw(LANGUAGE_LABELS[language] ?? language.toUpperCase());
}

/** The explorer's own page name, as the nav shows it. */
export function explorerLabel(explorer: "logs" | "metrics" | "traces", t: TranslateFn): I18nText {
  if (explorer === "metrics") return t("common.metrics");
  if (explorer === "traces") return t("common.traces");
  return t("common.logs");
}

/** The clock range of a window without its zone: "14:06–15:06". */
export function clockRangeText(range: { from: number; to: number }): I18nText {
  return raw(formatOrgRange(range.from, range.to).replace(/\s\S+$/, ""));
}

/** The span the steps' queries evaluated, which the walkthrough's header names once with its zone. */
export function evaluatedWindow(steps: StepFacts[]): { from: number; to: number } | null {
  const windows = windowsOf(steps);
  if (!windows.length) return null;
  return {
    from: Math.min(...windows.map((window) => window.from)),
    to: Math.max(...windows.map((window) => window.to)),
  };
}

/** A step's window under a header naming `header`: nothing when it reads the same, else its clock
 * range alone; with no header the step names its own zone. */
export function windowBeside(
  range: { from: number; to: number },
  header: { from: number; to: number } | null,
): I18nText | null {
  if (!header) return rangeText(range);
  return formatOrgRange(range.from, range.to) === formatOrgRange(header.from, header.to)
    ? null
    : clockRangeText(range);
}

/** "Data from 3 h ago": the age of the newest data the steps read. */
export function dataAgeText(steps: StepFacts[], now: number, t: TranslateFn): I18nText {
  const at = answerDataAt(steps);
  const ms = at === null ? 0 : Math.max(0, now - at);
  const hours = Math.floor(ms / HOUR_MS);
  const age =
    hours >= HOURS_SHOWN
      ? t("assistant.turn.ageDays", { n: Math.floor(hours / 24) })
      : t("assistant.turn.ageHours", { n: Math.max(hours, 1) });
  return t("assistant.turn.dataAge", { age });
}

/** The part of each query that tells it from its siblings, verbatim from the SQL; other languages stay whole. */
export function queryFragments(queries: string[]): string[] {
  const parts = queries.map(sqlParts);
  const seen = new Map<string, number>();
  for (const part of parts)
    for (const term of new Set(part?.terms ?? [])) seen.set(term, (seen.get(term) ?? 0) + 1);
  const [shared, count] = [...seen].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  // The filter most queries share is the chat's subject, not what this query asked.
  const common = queries.length > 1 && count * 2 > queries.length ? shared : null;
  return parts.map((part, index) => {
    if (!part) return queries[index];
    const own = part.terms.filter((term) => term !== common).join(" AND ");
    return [own, part.tail].filter(Boolean).join(" ") || part.select || queries[index];
  });
}

/** The one row every read schema folds into, naming each stream once. */
export function schemaLine(schemas: StepFacts[], t: TranslateFn): I18nText {
  const streams = schemas.map((step) => step.target ?? step.query?.stream ?? "").filter(Boolean);
  return t("assistant.steps.step.schema", { stream: raw([...new Set(streams)].join(", ")) });
}

/** What the trail did, as one line: "Read the checkout schema and ran 2 queries · 3 steps · 4 s". */
export function workSummary(
  groups: TrailGroup[],
  durationMs: number | null,
  t: TranslateFn,
): I18nText {
  const byKind = new Map<WorkKind, TrailGroup[]>();
  for (const group of groups) {
    const kind = workKindOf(group.step);
    if (kind) byKind.set(kind, [...(byKind.get(kind) ?? []), group]);
  }
  const streams = schemaStreams(byKind.get("schema") ?? []);
  const phrases = WORK_ORDER.flatMap((kind) => {
    const rows = byKind.get(kind);
    if (!rows) return [];
    return kind === "schema" ? [schemaPhrase(streams, t)] : [workPhrase(kind, rows.length, t)];
  });
  const locale = uiIntlLocale();
  const sentence = new Intl.ListFormat(locale, { type: "conjunction" }).format(phrases);
  // A stream name that opens the sentence keeps its own case.
  const leadsWithName = streams.length === 1 && !!streams[0] && sentence.startsWith(streams[0]);
  const done = sentence && !leadsWithName ? upperFirst(sentence, locale) : sentence;
  // "Ran 2 queries" already counts every row, so the step count would say it twice.
  const [only] = byKind.keys();
  const counted =
    byKind.size === 1 && COUNTED_WORK.has(only) && byKind.get(only)!.length === groups.length;
  const count = groups.length;
  return joined([
    done ? raw(done) : null,
    counted ? null : t("assistant.steps.summary", { count }, count),
    durationMs !== null ? raw(formatElapsed(durationMs)) : null,
  ]);
}

/** The stream most of the steps read, which a row names only when it read another. */
export function chatStreamOf(steps: StepFacts[]): string | null {
  const seen = new Map<string, number>();
  for (const step of steps)
    if (step.query?.stream) seen.set(step.query.stream, (seen.get(step.query.stream) ?? 0) + 1);
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** A trail row: what the step did, then its facts, composed from structured fields. */
export function stepLine(step: StepFacts, t: TranslateFn): I18nText {
  if (step.state === "running") {
    const label = stepLabelOf(step.tool, step.target ? { stream_name: step.target } : undefined);
    return t(label.key, label.params);
  }
  if (step.state === "failed") {
    const head = QUERY_KINDS.has(step.kind)
      ? t("assistant.steps.step.queryFailed")
      : t("assistant.steps.step.toolFailed", {
          tool: raw(isVendorLabel(step.tool) ? step.tool : upperFirst(toolWords(step.tool))),
        });
    return joined([head, step.errorLine ? raw(step.errorLine) : null]);
  }
  if (step.memory)
    return step.memory.kind === "pending" ? t("aiMemory.sentForApproval") : raw(step.memory.text);
  const verb = stepVerb(step, t);
  if (step.state === "interrupted" && step.kind !== "delete_request")
    return joined([verb, t("assistant.steps.stoppedBeforeFinish")]);
  return joined([verb, ...stepFactsText(step, t)]);
}

/** The step's verb phrase, past tense: "Queried default", "Listed streams". */
export function stepVerb(step: StepFacts, t: TranslateFn): I18nText {
  const target = raw(step.target ?? step.query?.stream ?? "");
  switch (step.kind) {
    case "query":
      return step.target || step.query?.stream
        ? t("assistant.steps.step.queried", { stream: target })
        : toolDone(step.tool, t);
    case "promql":
      return t("assistant.steps.step.queriedMetrics");
    case "traces":
      return t("assistant.steps.step.searchedTraces");
    case "stream_list":
      return t("assistant.steps.step.listed");
    case "schema":
      return t("assistant.steps.step.schema", { stream: target });
    case "cli":
      return t("assistant.steps.step.ran", { command: raw(step.command ?? step.tool) });
    case "create":
      return t("assistant.steps.step.created", { resource: target });
    case "update":
      return t("assistant.steps.step.updated", { resource: target });
    case "delete":
      return t("assistant.steps.step.deleted", { resource: target });
    case "delete_request":
      return deleteRequestVerb(step, target, t);
    default:
      return toolDone(step.tool, t);
  }
}

/** The accessible name of a row: the line, then the state in words. */
export function stepName(step: StepFacts, t: TranslateFn): I18nText {
  const state =
    step.state === "running"
      ? t("assistant.step.running")
      : step.state === "failed"
        ? t("assistant.step.failed")
        : step.state === "interrupted"
          ? t("assistant.step.interrupted")
          : step.state === "waiting"
            ? t("assistant.turn.waitingApproval")
            : t("assistant.step.done");
  return t("assistant.steps.rowName", { step: stepLine(step, t), state });
}

/** A source's title: what the step did, its stream when the verb does not name it, and its window. */
export function sourceTitle(step: StepFacts, t: TranslateFn): I18nText {
  const stream = step.kind !== "query" && step.query?.stream ? raw(step.query.stream) : null;
  return joined([stepVerb(step, t), stream, step.range ? rangeText(step.range) : null]);
}

/** What sets a finished step apart from a neighbour with the same verb, under a header naming `header`. */
export function stepDetail(
  step: StepFacts,
  t: TranslateFn,
  header: { from: number; to: number } | null,
): I18nText | null {
  // Each kind's facts end with the time it took, which is no part of what the step found.
  const kept = QUERY_KINDS.has(step.kind) ? 2 : step.kind === "cli" ? 3 : 1;
  const facts = stepFactsText(step, t, (range) => windowBeside(range, header)).slice(0, kept);
  const names = (step.result?.items ?? [])
    .map((item) => item.name ?? item.title)
    .filter((name): name is string => !!name)
    .slice(0, MAX_DETAIL_NAMES);
  if (names.length) facts.push(raw(names.join(", ")));
  return facts.some(Boolean) ? joined(facts) : null;
}

function stepFactsText(
  step: StepFacts,
  t: TranslateFn,
  windowOf: (range: { from: number; to: number }) => I18nText | null = rangeText,
): (I18nText | null)[] {
  const took = step.tookMs !== null ? raw(formatElapsed(step.tookMs)) : null;
  if (QUERY_KINDS.has(step.kind)) {
    const range = step.range ? windowOf(step.range) : t("assistant.evidence.rangeUnknown");
    const rows =
      step.rows !== null
        ? t("assistant.steps.rows", { count: formatCount(step.rows) }, step.rows)
        : null;
    return [range, rows, took];
  }
  if (step.kind === "stream_list" && step.count !== null)
    return [t("assistant.steps.streams", { count: formatCount(step.count) }, step.count), took];
  if (step.kind === "schema" && step.count !== null)
    return [t("assistant.steps.fields", { count: formatCount(step.count) }, step.count), took];
  if (step.kind === "cli") {
    const exit = step.result?.exitCode;
    const lines =
      step.result?.stdoutLines ??
      (step.result?.stdout ? step.result.stdout.split("\n").filter(Boolean).length : null);
    const stderr = step.result?.stderrLines;
    return [
      exit !== undefined ? t("assistant.steps.exit", { code: exit }) : null,
      lines !== null ? t("assistant.steps.lines", { count: formatCount(lines) }, lines) : null,
      stderr ? t("assistant.steps.stderrLines", { count: formatCount(stderr) }, stderr) : null,
    ];
  }
  const events = step.result?.inputEvents;
  return [
    events !== undefined
      ? t("assistant.steps.inputEvents", { count: formatCount(events) }, events)
      : null,
    took,
  ];
}

// A step still running or stopped short did no work the line can name; it still counts as a step.
function workKindOf(step: StepFacts): WorkKind | null {
  if (step.state === "failed") return "failed";
  if (step.state !== "done") return null;
  if (QUERY_KINDS.has(step.kind)) return "queries";
  if (CHANGE_KINDS.has(step.kind)) return "changes";
  if (step.kind === "stream_list") return "listed";
  if (step.kind === "schema") return "schema";
  return step.kind === "cli" ? "commands" : "tools";
}

// The schema phrase names its streams, so it is built apart from these.
function workPhrase(kind: Exclude<WorkKind, "schema">, count: number, t: TranslateFn): I18nText {
  switch (kind) {
    case "listed":
      return t("assistant.steps.work.listed");
    case "queries":
      return t("assistant.steps.work.queries", { count }, count);
    case "commands":
      return t("assistant.steps.work.commands", { count }, count);
    case "changes":
      return t("assistant.steps.work.changes", { count }, count);
    case "tools":
      return t("assistant.steps.work.tools", { count }, count);
    case "failed":
      return t("assistant.steps.work.failed", { count }, count);
  }
}

// Every schema read folds into one trail row, so the streams come from the row and its folded steps.
function schemaStreams(rows: TrailGroup[]): string[] {
  const schemas = rows.flatMap((row) => [row.step, ...row.folded]);
  return [...new Set(schemas.map((step) => step.target ?? step.query?.stream ?? ""))];
}

function schemaPhrase(streams: string[], t: TranslateFn): I18nText {
  if (streams.length === 1 && streams[0])
    return t("assistant.steps.work.schema", { stream: raw(streams[0]) });
  const count = Math.max(streams.length, 1);
  return t("assistant.steps.work.schemas", { count }, count);
}

function deleteRequestVerb(step: StepFacts, target: I18nText, t: TranslateFn): I18nText {
  if (step.state === "done") return t("assistant.steps.step.deleted", { resource: target });
  if (step.state === "interrupted")
    return t("assistant.steps.step.notDeleted", { resource: target });
  return t("assistant.steps.step.deleteRequested", { resource: target });
}

// Splits on the WHERE's top-level ANDs; a quoted or bracketed AND stays inside its term.
function sqlParts(sql: string): { select: string; terms: string[]; tail: string } | null {
  const shape = SQL_SHAPE.exec(sql.trim());
  if (!shape) return null;
  const [, select, where = "", tail = ""] = shape;
  const terms: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < where.length; i++) {
    const ch = where[i];
    if (quote) quote = ch === quote ? "" : quote;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (depth === 0 && AND_AT.test(where.slice(i, i + 5))) {
      terms.push(where.slice(start, i).trim());
      start = i + 5;
      i += 4;
    }
  }
  terms.push(where.slice(start).trim());
  return {
    select: select.trim(),
    terms: terms.filter(Boolean),
    tail: tail.trim().replace(LIMIT_TAIL, ""),
  };
}

// Facts are separate values of one row, never one sentence split across keys.
function joined(parts: (I18nText | null | undefined)[]): I18nText {
  return raw(parts.filter((part): part is I18nText => !!part).join(" · "));
}

function toolDone(tool: string, t: TranslateFn): I18nText {
  const label = stepDoneLabel(tool);
  return t(label.key, { ...label.params, tool: raw(String(label.params.tool ?? "")) });
}

// A tool's own English words keep plain upper-casing; a translated sentence takes its locale's.
function upperFirst(text: string, locale?: string): string {
  const head = text.charAt(0);
  return (locale ? head.toLocaleUpperCase(locale) : head.toUpperCase()) + text.slice(1);
}

/** How long a revealed step or source keeps its focus ring. */
export const STEP_HIGHLIGHT_MS = 2_000;

/** Fired on the answer so its queries line opens before the row is looked for. */
export const OPEN_STEP_EVENT = "o2-assistant-open-step";

const HIGHLIGHT = ["ring-2", "ring-assistant-focus-ring", "bg-surface-accent-hover"];

const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/** Opens the answer's queries line, then scrolls the step's row into view, focuses it and rings it for two seconds. */
export async function revealStep(from: HTMLElement | null, callId: string): Promise<boolean> {
  const scope = from?.closest("article") ?? from?.ownerDocument;
  scope?.dispatchEvent(new CustomEvent(OPEN_STEP_EVENT, { detail: { callId } }));
  await nextTick();
  // Compared, not put in a selector, so no call id can break or widen the query.
  const found = Array.from(scope?.querySelectorAll<HTMLElement>("[data-step-header]") ?? []).find(
    (candidate) => candidate.dataset.stepHeader === callId,
  );
  // A folded marker is hidden; a plain row has no button, so its visible row span is the target.
  const header =
    found?.closest("button") ?? found?.closest<HTMLElement>("[data-step-row]") ?? found;
  if (!header) return false;
  revealElement(header);
  return true;
}

/** Scrolls an element into view, focuses it and rings it for two seconds, so a mouse reader sees where focus went. */
export function revealElement(el: HTMLElement): void {
  el.scrollIntoView?.({ block: "nearest" });
  el.focus();
  el.classList.add(...HIGHLIGHT);
  const previous = timers.get(el);
  if (previous) clearTimeout(previous);
  timers.set(
    el,
    setTimeout(() => el.classList.remove(...HIGHLIGHT), STEP_HIGHLIGHT_MS),
  );
}
