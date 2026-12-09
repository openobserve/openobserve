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

import {
  approvalDiff,
  approvalDuration,
  approvalNotifies,
  approvalNoun,
  approvalTargetName,
  approvalTargetNames,
  approvalUntil,
  approvalVerb,
  type ApprovalBlockData,
  type ApprovalVerb,
} from "@/composables/assistant/pure";
import type { ContentBlock } from "@/ts/interfaces/chat";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";

import type { ApprovalDiffRow, ApprovalSummary } from "./approvals.types";

type NamedCard = Pick<ApprovalBlockData, "tool" | "targets" | "args">;

type SummaryCard = Pick<ApprovalBlockData, "kind" | "tool" | "targets" | "args" | "before">;

// A nested setting reads as its own rows down to this depth; deeper values stay as JSON.
const MAX_FLAT_DEPTH = 3;

// A field named `…_at` holds a time and `…_secs` a length of time; both read in words, never as raw numbers.
const TIME_FIELD = /_at$/;

const SECONDS_FIELD = /_secs$/;

// A pause card's duration already reads in its "Until …" line.
const PAUSE_TIME_FIELDS = new Set(["minutes", "ends_at"]);

// The keys a list entry is known by: a dashboard's tab `name`, a panel's `title`.
const NAME_KEYS = ["title", "name", "label"];

const DECISION_TYPES: ReadonlySet<ContentBlock["type"]> = new Set(["approval", "approval_result"]);
const CHILD_TARGET_ARGS: Readonly<Record<string, string>> = {
  backfill_job: "job_id",
  dataset_item: "item_id",
};

// Their diff never draws an old side, so the object's state now is said once, in its own row.
const STATE_VERBS: ReadonlySet<ApprovalVerb> = new Set(["delete", "pause", "resume"]);

interface LeafChange {
  path: string[];
  after: unknown;
  before?: unknown;
  summary?: true;
}

/** Whether a name is only a generated numeric id, which never reads as a name. */
export function isBareId(text: string): boolean {
  return /^\d{15,}$/.test(text.trim());
}

/** A heading as the tail of a sentence: "Pause alert x" reads "Denied: pause alert x". */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLocaleLowerCase() + text.slice(1);
}

/** The card with its object named as the reader knows it: o2-ai names a create without a `name` after its tool, and a new panel after its dashboard's id. */
export function readableCard<T extends NamedCard>(card: T): T {
  const targets = card.targets ?? [];
  const first = targets[0];
  if (!first?.name || !placeholderName(card, first)) return card;
  const own = first.id && card.args?.[`${first.type}_id`] === first.id ? { id: first.id } : {};
  const named = { type: first.type, name: argTitle(card, first.type) ?? "", ...own };
  return { ...card, targets: [named, ...targets.slice(1)] };
}

/** The dashboard a panel change goes into, by the id its arguments carry. */
export function panelDashboardId(card: NamedCard): string | null {
  if (card.targets?.[0]?.type !== "panel") return null;
  const id = card.args?.dashboard_id;
  return typeof id === "string" && id ? id : null;
}

/** The dashboard tab a new panel goes into, when its request names one. */
export function panelTabId(card: NamedCard): string | null {
  if (card.targets?.[0]?.type !== "panel") return null;
  const id = recordOf(card.args?.request_body)?.tabId ?? card.args?.tab_id;
  return typeof id === "string" && id ? id : null;
}

// A name equal to the target's own id is still its name (a stream's id is its name); only the tool or another object's id is a stand-in.
function placeholderName(
  card: NamedCard,
  target: { type: string; name: string; id?: string },
): boolean {
  const childArg = CHILD_TARGET_ARGS[target.type];
  if (childArg && target.name === target.id && card.args?.[childArg] === target.id) return false;
  const name = compact(target.name);
  if (isBareId(target.name)) return true;
  if ([card.tool, card.tool.replace(/^[^_]+_/, "")].some((id) => compact(id) === name)) return true;
  return Object.entries(card.args ?? {}).some(
    ([key, value]) => key.endsWith("_id") && key !== `${target.type}_id` && value === target.name,
  );
}

// `request_body.panel.title` for a panel, else the body's own title or name.
function argTitle(card: NamedCard, type: string): string | null {
  const body = recordOf(card.args?.request_body) ?? card.args ?? {};
  for (const source of [recordOf(body[type]), body])
    for (const key of ["title", "name"]) {
      const value = source?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  return null;
}

function compact(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function upperFirst(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

function stateNow(
  t: TranslateFn,
  card: SummaryCard,
  picked: readonly ApprovalBlockData["targets"][number][],
  count: number,
): I18nText | null {
  const verb = approvalVerb(card);
  if (!verb || !STATE_VERBS.has(verb) || count > 1) return null;
  const enabled = (recordOf(picked[0]?.before) ?? recordOf(card.before))?.enabled;
  if (typeof enabled !== "boolean") return null;
  return t(enabled ? "assistant.approval.summary.enabled" : "assistant.approval.summary.disabled");
}

// A delete reads in full only when every item it acts on is listed and carries no params.
function itemsRead(card: SummaryCard, count: number): boolean {
  if (count > card.targets.length) return false;
  const items = card.args?.items;
  if (!Array.isArray(items)) return true;
  return items.every((item) => {
    const params = recordOf(item)?.params;
    return params === undefined || params === null || isEmptyValue(params);
  });
}

function isEmptyValue(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length === 0;
}

function valueText(value: unknown, t: TranslateFn): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "boolean") return String(t(value ? "common.yes" : "common.no"));
  if (Array.isArray(value)) {
    const nested = value.some((entry) => typeof entry === "object" && entry !== null);
    return value.map((entry) => valueText(entry, t)).join(nested ? "; " : ", ");
  }
  const record = recordOf(value);
  if (!record) return String(value);
  return Object.entries(record)
    .map(([key, inner]) => {
      const words = valueText(inner, t);
      return `${key}: ${typeof inner === "object" && inner !== null ? `(${words})` : words}`;
    })
    .join(", ");
}

function entryName(entry: unknown): string | null {
  const record = recordOf(entry);
  for (const key of NAME_KEYS) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

// A panel's chart type is part of what is being created, so its name carries it.
function entryLabel(entry: unknown, name: string): string {
  const type = recordOf(entry)?.type;
  return typeof type === "string" && type.trim() ? `${name} · ${type.trim()}` : name;
}

// A list of named objects (a dashboard's tabs, then their panels) reads as its names, one row per level.
function namedListChanges(path: string[], list: unknown[]): LeafChange[] | null {
  const names = list.map(entryName);
  if (!names.length || names.some((name) => name === null)) return null;
  const nested = new Map<string, unknown[]>();
  for (const entry of list)
    for (const [key, value] of Object.entries(recordOf(entry) ?? {}))
      if (Array.isArray(value) && value.length && value.every((item) => recordOf(item)))
        nested.set(key, [...(nested.get(key) ?? []), ...value]);
  const children = [...nested].flatMap(
    ([key, entries]) => namedListChanges([...path, key], entries) ?? [],
  );
  // A panel's query is what the approver checks, so it keeps a row of its own beside the names.
  const queries = list.flatMap((entry, index) =>
    queryTexts(entry).map((query) => ({
      path: [...path, "query"],
      after: `${names[index]}: ${query}`,
    })),
  );
  const labels = list.map((entry, index) => entryLabel(entry, names[index] as string));
  return [{ path, after: labels.join(", "), summary: true }, ...queries, ...children];
}

function queryTexts(entry: unknown): string[] {
  const queries = recordOf(entry)?.queries;
  if (!Array.isArray(queries)) return [];
  return queries
    .map((item) => recordOf(item)?.query)
    .filter((query): query is string => typeof query === "string" && !!query.trim());
}

// A time, a duration or a list of `{ids}` (a downtime's targets) in the reader's words.
function leafText(
  field: string,
  value: unknown,
  card: Pick<ApprovalBlockData, "targets">,
  t: TranslateFn,
): string {
  if (typeof value === "number" && value > 0) {
    if (TIME_FIELD.test(field)) return formatOrgTime(epochMsOf(value));
    if (SECONDS_FIELD.test(field)) return String(approvalDuration(value * 1000, t));
  }
  const ids = idsOf(value);
  if (ids) {
    const names = new Map(card.targets.map((target) => [target.id, target.name]));
    return ids.map((id) => names.get(id) ?? id).join(", ");
  }
  return valueText(value, t);
}

// Wire times are microseconds, sometimes seconds.
function epochMsOf(value: number): number {
  if (value > 1e14) return Math.round(value / 1000);
  return value < 1e12 ? value * 1000 : value;
}

function idsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const ids: string[] = [];
  for (const entry of value) {
    const list = recordOf(entry)?.ids;
    if (!Array.isArray(list)) return null;
    ids.push(...list.filter((id): id is string => typeof id === "string"));
  }
  return ids.length ? ids : null;
}

// `trigger_condition` → "Trigger condition"; `duration_secs` → "Duration".
function fieldLabel(key: string): string {
  const words = key.replace(SECONDS_FIELD, "").replace(/[_.]+/g, " ").trim();
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

// A nested object reads as one row per changed setting, never as one block of JSON.
function leafChanges(
  path: string[],
  after: unknown,
  before: unknown,
  known: boolean,
): LeafChange[] {
  const named = Array.isArray(after) && before === undefined ? namedListChanges(path, after) : null;
  if (named) return named;
  const own = recordOf(after);
  const old = recordOf(before);
  if (!own || path.length >= MAX_FLAT_DEPTH || (known && before !== undefined && !old))
    return [{ path, after, ...(known && { before }) }];
  return Object.entries(own).flatMap(([key, value]) => {
    const has = !!old && key in old;
    if (has && JSON.stringify(old[key]) === JSON.stringify(value)) return [];
    return leafChanges([...path, key], value, old?.[key], has);
  });
}

// The leaf's own name, with its parent's when two leaves share it.
function leafLabels(changes: LeafChange[]): string[] {
  const leaf = changes.map((change) => change.path.at(-1) ?? "");
  return changes.map((change, index) =>
    leaf.indexOf(leaf[index]) === leaf.lastIndexOf(leaf[index]) || change.path.length < 2
      ? fieldLabel(leaf[index])
      : `${fieldLabel(change.path.at(-2) ?? "")} · ${fieldLabel(leaf[index])}`,
  );
}

/** The card's changed fields; `before` replaces the card's own old side, as a `changed_since` record does. */
export function approvalDiffRows(
  t: TranslateFn,
  card: ApprovalBlockData,
  before: unknown = card.before,
): ApprovalDiffRow[] {
  const changed = approvalDiff({ ...card, before });
  const unknown = t("assistant.approval.currentUnknown");
  const verb = approvalVerb(card);
  // A pause or resume sets a downtime, not the alert's fields, so its values have no old side.
  const stateVerb = verb === "pause" || verb === "resume";
  const pause = verb === "pause" && pauseUntil(card) !== null;
  const changes = (changed?.rows ?? [])
    .filter((row) => !(pause && PAUSE_TIME_FIELDS.has(row.field)))
    .flatMap((row) => leafChanges([row.field], row.after, row.before, "before" in row));
  const labels = leafLabels(changes);
  const rows = changes.map((change, index) => {
    const field = raw(labels[index]);
    const leaf = change.path.at(-1) ?? "";
    const value = raw(leafText(leaf, change.after, card, t));
    const summary = change.summary && { summary: true };
    if (card.kind === "create" || stateVerb) return { field, value, before: null, ...summary };
    if (!("before" in change) && changed?.oneSided)
      return { field, value, before: unknown, beforeUnknown: true, ...summary };
    const old = "before" in change ? leafText(leaf, change.before, card, t) : null;
    return { field, value, before: old === null ? null : raw(old), ...summary };
  });
  const notifies = approvalNotifies(card);
  return notifies
    ? [...rows, { field: t("assistant.approval.notifies"), value: raw(notifies), before: null }]
    : rows;
}

/** When a pause ends: the call's own arguments, else the shared change, else a gathered card's first call. */
export function pauseUntil(
  card: Pick<ApprovalBlockData, "args" | "after">,
  from?: number,
): number | null {
  const calls = card.args?.calls;
  const first = Array.isArray(calls) ? recordOf(calls[0]) : null;
  for (const args of [card.args, recordOf(card.after), first]) {
    const until = args ? approvalUntil({ args }, from) : null;
    if (until !== null) return until;
  }
  return null;
}

/** "pausing alerts": what an always grant covers, in the reader's words; the tool name when the card has no verb. */
export function approvalActionPhrase(
  t: TranslateFn,
  card: Pick<ApprovalBlockData, "kind" | "tool" | "targets" | "args">,
): I18nText {
  const verb = approvalVerb(card);
  if (!verb) return raw(card.tool);
  const entity = t(`assistant.entity.${approvalNoun(card)}`, 2);
  return t(`assistant.approval.actionPhrase.${verb}`, { entity });
}

/** What a change acts on and the object's state now; `null` when it names no known object, so only Details can say. */
export function approvalSummary(
  t: TranslateFn,
  card: SummaryCard,
  picked: readonly ApprovalBlockData["targets"][number][],
  count: number,
): ApprovalSummary | null {
  const verb = approvalVerb(card);
  const noun = approvalNoun(card);
  // A card that acts on targets but has none picked names nothing.
  const unpicked = picked.length === 0 && (card.targets.length > 0 || count > 1);
  if (!verb || noun === "object" || unpicked) return null;
  const name =
    count > 1
      ? approvalTargetNames(t, picked, count)
      : (picked[0]?.name ?? approvalTargetName(card));
  if (!name) return null;
  const entity = t(`assistant.entity.${noun}`, Math.max(count, 1));
  const what = t("assistant.approval.summary.object", { entity, name: raw(name) });
  return {
    what: raw(upperFirst(String(what))),
    now: stateNow(t, card, picked, count),
    complete: verb !== "delete" || itemsRead(card, count),
  };
}

/** A decision record follows the prose that proposed it; the model's words stay as written, only the record moves below them. */
export function decisionsAfterProposal(blocks: readonly ContentBlock[]): ContentBlock[] {
  const out: ContentBlock[] = [];
  let held: ContentBlock[] = [];
  for (const block of blocks) {
    if (DECISION_TYPES.has(block.type)) {
      held.push(block);
      continue;
    }
    // Only the text written right after the card is its proposal; anything else ends the run.
    if (held.length && block.type !== "text") {
      out.push(...held);
      held = [];
    }
    out.push(block);
  }
  return [...out, ...held];
}
