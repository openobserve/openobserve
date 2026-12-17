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

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import type {
  AlertSuppression,
  SuppressionConditionResult,
  SuppressionFormValue,
  SuppressionFunction,
  SuppressionItem,
  SuppressionRecord,
  SuppressionRows,
  SuppressionError,
} from "@/ts/interfaces/alert";

/** Server limits (decisions 11): more conditions or a longer query are refused at save. */
export const SUPPRESSION_MAX_CONDITIONS = 10;
export const SUPPRESSION_MAX_SQL_BYTES = 8 * 1024;

export const emptySuppressionForm = (): SuppressionFormValue => ({
  match: "any",
  items: [],
  query: null,
  combine: "or",
});

const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const itemFrom = (raw: unknown): SuppressionItem => {
  const item = isObject(raw) ? raw : {};
  return {
    fn: typeof item.fn === "string" ? item.fn : "",
    args: isObject(item.args) ? { ...item.args } : {},
    negate: item.negate === true,
  };
};

/** The stored rule as the editor holds it; null when the alert has none. Takes the editor's shape too. */
export function suppressionFromWire(wire: unknown): SuppressionFormValue | null {
  if (!isObject(wire)) return null;
  const conditions = isObject(wire.conditions) ? wire.conditions : wire;
  const items = Array.isArray(conditions.items) ? conditions.items.map(itemFrom) : [];
  const query = typeof wire.query?.sql === "string" ? { sql: wire.query.sql as string } : null;
  if (!items.length && !query) return null;
  return {
    match: conditions.match === "all" ? "all" : "any",
    items,
    query,
    combine: wire.combine === "and" ? "and" : "or",
  };
}

const hasSql = (form: SuppressionFormValue | null | undefined): boolean =>
  !!form?.query && form.query.sql.trim() !== "";

/** The editor's rule as the API stores it: `query`/`combine` only when used, null when empty. */
export function suppressionToWire(
  form: SuppressionFormValue | null | undefined,
): AlertSuppression | null {
  if (!form) return null;
  const items = (form.items ?? []).map((item) => ({
    fn: item.fn,
    args: { ...item.args },
    negate: !!item.negate,
  }));
  const withQuery = hasSql(form);
  if (!items.length && !withQuery) return null;
  const wire: AlertSuppression = { conditions: { match: form.match, items } };
  if (withQuery) wire.query = { sql: form.query!.sql };
  if (withQuery && items.length) wire.combine = form.combine;
  return wire;
}

/** Whether the editor holds anything (a blank query box counts, so its error stays on screen). */
export const isSuppressionSet = (form: SuppressionFormValue | null | undefined): boolean =>
  !!form && (form.items.length > 0 || form.query !== null);

/** The first stream a query reads, for the query box header and the summary. */
export function sqlStream(sql: string | null | undefined): string | null {
  const match = /\bfrom\s+(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([\w.-]+))/i.exec(sql ?? "");
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? match[4] ?? null;
}

/** An aggregate with no GROUP BY or HAVING returns one row every time, so it always suppresses. */
export function isBareAggregate(sql: string | null | undefined): boolean {
  const text = (sql ?? "").replace(/'[^']*'|"[^"]*"/g, "");
  if (!/^\s*select\b/i.test(text)) return false;
  if (/\bgroup\s+by\b|\bhaving\b/i.test(text)) return false;
  return /\b(count|sum|avg|min|max|approx_distinct|approx_percentile_cont)\s*\(/i.test(text);
}

const PHRASES: Record<string, { is: I18nKey; isNot: I18nKey }> = {
  alert_firing: {
    is: "alerts.suppressWhen.phrase.alertFiring",
    isNot: "alerts.suppressWhen.phrase.alertNotFiring",
  },
  any_alert_firing_in_folder: {
    is: "alerts.suppressWhen.phrase.folderFiring",
    isNot: "alerts.suppressWhen.phrase.folderNotFiring",
  },
};

/** One condition in words; a function this build has no wording for reads from its catalog label. */
export function conditionPhrase(
  item: Pick<SuppressionItem, "fn" | "negate">,
  name: string | undefined,
  fn: SuppressionFunction | undefined,
  t: TranslateFn,
): I18nText {
  const phrase = PHRASES[item.fn];
  if (phrase && name) return t(item.negate ? phrase.isNot : phrase.is, { name });
  const label = (item.negate ? fn?.negated_label : fn?.label) ?? fn?.label ?? item.fn;
  const text = name ? t("alerts.suppressWhen.phrase.generic", { label, name }) : raw(label);
  return item.negate && !fn?.negated_label
    ? t("alerts.suppressWhen.phrase.genericNot", { phrase: text })
    : text;
}

const joinPhrases = (phrases: I18nText[], match: "any" | "all", t: TranslateFn): I18nText =>
  phrases.reduce((acc, next) =>
    t(match === "all" ? "alerts.suppressWhen.joinAnd" : "alerts.suppressWhen.joinOr", {
      a: acc,
      b: next,
    }),
  );

const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";

export interface SummaryContext {
  functions: readonly SuppressionFunction[];
  /** The display name of a condition's referenced alert or folder, when it has one. */
  nameOf: (item: SuppressionItem) => string | undefined;
  /** Wraps each alert, folder and stream name, e.g. with SUMMARY_MARK to render it bold. */
  mark?: (name: string) => string;
}

/** Brackets a name in a summary so the editor can render it bold; the text is never HTML. */
const MARK_OPEN = "\u0001";
const MARK_CLOSE = "\u0002";
export const SUMMARY_MARK = (name: string) => `${MARK_OPEN}${name}${MARK_CLOSE}`;

/** A marked summary split into plain and name runs. */
export function summarySegments(text: string): { text: string; name: boolean }[] {
  const out: { text: string; name: boolean }[] = [];
  let rest = text;
  while (rest) {
    const open = rest.indexOf(MARK_OPEN);
    const close = open < 0 ? -1 : rest.indexOf(MARK_CLOSE, open);
    if (close < 0) {
      out.push({ text: rest, name: false });
      break;
    }
    if (open > 0) out.push({ text: rest.slice(0, open), name: false });
    out.push({ text: rest.slice(open + 1, close), name: true });
    rest = rest.slice(close + 1);
  }
  return out;
}

/** The one-line summary under the row; null for an empty rule. */
export function suppressionSummary(
  form: SuppressionFormValue | null | undefined,
  ctx: SummaryContext,
  t: TranslateFn,
): I18nText | null {
  if (!form) return null;
  const items = form.items.filter((item) => item.fn);
  const withQuery = hasSql(form);
  if (!items.length && !withQuery) return null;
  if (form.items.some((item) => !item.fn || Object.values(item.args).some(blank)))
    return t("alerts.suppressWhen.summary.incomplete");
  const mark = ctx.mark ?? ((name: string) => name);
  const rawStream = withQuery ? sqlStream(form.query!.sql) : null;
  const stream = rawStream ? mark(rawStream) : null;
  const query = stream
    ? t("alerts.suppressWhen.summary.queryOn", { stream })
    : t("alerts.suppressWhen.summary.queryAny");
  if (!items.length) return t("alerts.suppressWhen.summary.queryOnly", { query });
  const conditions = joinPhrases(
    items.map((item) =>
      conditionPhrase(
        item,
        ((name) => (name ? mark(name) : name))(ctx.nameOf(item)),
        ctx.functions.find((f) => f.name === item.fn),
        t,
      ),
    ),
    form.match,
    t,
  );
  if (!withQuery) return t("alerts.suppressWhen.summary.conditionsOnly", { conditions });
  return form.combine === "and"
    ? t("alerts.suppressWhen.summary.both", { conditions, query })
    : t("alerts.suppressWhen.summary.either", { conditions, query });
}

export interface SuppressionIssue {
  path: (string | number)[];
  message: I18nText;
}

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/** The save-blocking problems the client can see; the server checks references, SQL and streams. */
export function suppressionIssues(
  form: SuppressionFormValue | null | undefined,
  t: TranslateFn,
): SuppressionIssue[] {
  if (!form) return [];
  const issues: SuppressionIssue[] = [];
  if (form.items.length > SUPPRESSION_MAX_CONDITIONS) {
    issues.push({
      path: ["suppression", "items"],
      message: t("alerts.suppressWhen.errors.tooMany", { max: SUPPRESSION_MAX_CONDITIONS }),
    });
  }
  form.items.forEach((item, index) => {
    if (blank(item.fn)) {
      issues.push({
        path: ["suppression", "items", index, "fn"],
        message: t("alerts.suppressWhen.errors.pickFunction"),
      });
      return;
    }
    for (const [name, value] of Object.entries(item.args)) {
      if (blank(value)) {
        issues.push({
          path: ["suppression", "items", index, "args", name],
          message: t("alerts.suppressWhen.errors.argRequired"),
        });
      }
    }
  });
  if (form.query && blank(form.query.sql)) {
    issues.push({
      path: ["suppression", "query", "sql"],
      message: t("alerts.suppressWhen.errors.queryEmpty"),
    });
  } else if (form.query && utf8Bytes(form.query.sql) > SUPPRESSION_MAX_SQL_BYTES) {
    issues.push({
      path: ["suppression", "query", "sql"],
      message: t("alerts.suppressWhen.errors.queryTooLong"),
    });
  }
  return issues;
}

/** The form field path TanStack files a schema issue under (array indexes as `[n]`). */
export const issueFieldPath = (path: readonly (string | number)[]): string =>
  path.reduce<string>(
    (acc, seg, i) => (typeof seg === "number" ? `${acc}[${seg}]` : i ? `${acc}.${seg}` : seg),
    "",
  );

/** `suppressed_by` arrives as a JSON string; anything unreadable is treated as absent. */
export function parseSuppressedBy(value: unknown): SuppressionRecord | null {
  let parsed: unknown = value;
  if (typeof value === "string") {
    if (!value.trim()) return null;
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isObject(parsed)) return null;
  return {
    ...(parsed as SuppressionRecord),
    conditions: Array.isArray(parsed.conditions) ? parsed.conditions : [],
    verdict: parsed.verdict === true,
  };
}

const ROWS_KEYS: Record<SuppressionRows, I18nKey> = {
  "0": "alerts.suppressWhen.rows.zero",
  "1": "alerts.suppressWhen.rows.one",
  "2+": "alerts.suppressWhen.rows.many",
};

/** A query's row count as recorded: 0, 1 or "2+" (the server stops at two). */
export const rowsText = (rows: SuppressionRows | null | undefined, t: TranslateFn): I18nText =>
  rows && ROWS_KEYS[rows] ? t(ROWS_KEYS[rows]) : raw("—");

/** The pass-1 value of a recorded run: null when nothing was evaluated. */
export function passOneOf(record: SuppressionRecord): boolean | null {
  const known = record.conditions.filter((c) => c.result !== null && c.result !== undefined);
  if (!known.length) return null;
  return record.match === "all"
    ? record.conditions.every((c) => c.result === true)
    : known.some((c) => c.result === true);
}

/** The server's summary line without its "Suppressed: " lead, for "Not sent: …" sentences. */
export const summaryReason = (summary: string | null | undefined): string =>
  (summary ?? "").replace(/^Suppressed:\s*/, "").trim();

/** Why a run was withheld, for the history list's Suppression column. */
export function suppressionReason(record: SuppressionRecord, t: TranslateFn): I18nText {
  const parts: I18nText[] = record.conditions
    .filter((c) => c.result === true)
    .map((c) => conditionPhrase(c as SuppressionItem, c.label ?? undefined, undefined, t));
  if (record.query?.ran && record.query.rows && record.query.rows !== "0")
    parts.push(
      t("alerts.suppressWhen.result.queryReturned", { rows: rowsText(record.query.rows, t) }),
    );
  if (parts.length) return parts.reduce((a, b) => raw(`${a}; ${b}`));
  const fromServer = summaryReason(record.summary);
  return fromServer ? raw(fromServer) : t("alerts.suppressWhen.result.ruleTrue");
}

/** A condition result's badge value: true, false, not run, or an error the check hit. */
export const conditionState = (
  c: Pick<SuppressionConditionResult, "result" | "error">,
  failedIndex: number | null,
  index: number,
): "true" | "false" | "notrun" | "error" => {
  if (failedIndex === index || c.error) return "error";
  return c.result === true ? "true" : c.result === false ? "false" : "notrun";
};

/** The first condition a Test could not check, or null. */
export const failedConditionIndex = (record: SuppressionRecord): number | null => {
  const index = record.conditions.findIndex((c) => !!c.error);
  return index < 0 ? null : index;
};

/** The message of a Test's first failed part. */
export const recordErrorMessage = (record: SuppressionRecord): string | null =>
  record.error?.message ?? null;

const SERVER_PREFIX = "Invalid suppression rule: ";
const NO_ACCESS_PREFIX = "The suppression rule references what you cannot read: ";

/** A save or Test rejection that names the rule, split into its code and the text after it. */
export function parseSuppressionError(
  err: unknown,
): { code: string; detail: string; refs?: { kind: "alert" | "folder"; id: string }[] } | null {
  const message = (err as any)?.response?.data?.message;
  if (typeof message !== "string") return null;
  if (message.startsWith(NO_ACCESS_PREFIX)) {
    const refs = message
      .slice(NO_ACCESS_PREFIX.length)
      .split(",")
      .map((part) => /^\s*(alert|folder)\s+(\S+)/.exec(part))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ kind: m[1] as "alert" | "folder", id: m[2] }));
    return { code: "NoAccess", detail: message, refs };
  }
  if (!message.startsWith(SERVER_PREFIX)) return null;
  const rest = message.slice(SERVER_PREFIX.length);
  const m = /^(\w+):\s*([\s\S]*)$/.exec(rest);
  return m ? { code: m[1], detail: m[2] } : { code: "Unknown", detail: rest };
}

/** The friendly text of a query failure: the save's `InvalidQuery` detail or a Test's `query.error`. */
export function queryErrorText(code: string, detail: string, t: TranslateFn): I18nText {
  if (code === "QueryTooLong") return t("alerts.suppressWhen.errors.queryTooLong");
  if (/the query is empty/i.test(detail)) return t("alerts.suppressWhen.errors.queryEmpty");
  const stream = /Stream "([^"]+)" not found/.exec(detail);
  if (stream) return t("alerts.suppressWhen.errors.streamNotFound", { stream: stream[1] });
  if (/only one statement|only a SELECT/i.test(detail))
    return t("alerts.suppressWhen.errors.oneSelect");
  const range = /max query range of (\d+) hours for stream "([^"]+)"/.exec(detail);
  if (range)
    return t("alerts.suppressWhen.errors.windowTooLong", { hours: range[1], stream: range[2] });
  if (/protected stream/i.test(detail) || code !== "InvalidQuery") return raw(detail);
  return t("alerts.suppressWhen.errors.queryParse", { reason: detail });
}

/** A failed Test part in words: the reference problems the editor already names, else the server text. */
export function partErrorText(error: SuppressionError, t: TranslateFn): I18nText {
  const detail = error.message.replace(new RegExp(`^${error.code}:\\s*`), "");
  const ref = /^(alert|folder) (\S+)/.exec(detail);
  if (error.code === "ReferenceNotFound" && ref)
    return ref[1] === "alert"
      ? t("alerts.suppressWhen.errors.alertMissing")
      : t("alerts.suppressWhen.errors.folderMissing");
  if (error.code === "RealtimeReference" && ref)
    return t("alerts.suppressWhen.errors.alertRealtime", { name: ref[2] });
  if (error.code === "SelfReference") return t("alerts.suppressWhen.errors.selfReference");
  if (error.code === "CompositeReference")
    return t("alerts.suppressWhen.errors.compositeReference");
  if (error.code === "InvalidQuery" || error.code === "QueryTooLong")
    return queryErrorText(error.code, detail, t);
  return raw(detail);
}

/** Each rejected part's form path (as the schema files it) and its text. */
export type SuppressionErrorMap = Record<string, I18nText>;

const ROOT = "suppression";
const QUERY = "suppression.query.sql";
const itemArgPath = (index: number, arg: string) => `suppression.items[${index}].args.${arg}`;

/**
 * Where a server rejection belongs on the editor: a condition row, the query box, or the row itself.
 * Null when the error is not about the rule.
 */
export function placeSuppressionError(
  err: unknown,
  form: SuppressionFormValue | null | undefined,
  selfId: string | null | undefined,
  t: TranslateFn,
): SuppressionErrorMap | null {
  const parsed = parseSuppressionError(err);
  if (!parsed) return null;
  const { code, detail } = parsed;
  const items = form?.items ?? [];
  const out: SuppressionErrorMap = {};
  const onArg = (match: (key: string, value: unknown) => boolean, text: I18nText) => {
    items.forEach((item, index) => {
      for (const [key, value] of Object.entries(item.args))
        if (match(key, value)) out[itemArgPath(index, key)] = text;
    });
  };
  const onFn = (fn: string, text: I18nText) =>
    items.forEach((item, index) => {
      if (item.fn === fn) out[`suppression.items[${index}].fn`] = text;
    });
  const ref = /^(alert|folder) (\S+)/.exec(detail);
  const fnName = /'([^']+)'/.exec(detail)?.[1];
  switch (code) {
    case "ReferenceNotFound":
      if (ref)
        onArg(
          (key, value) => key === `${ref[1]}_id` && value === ref[2],
          ref[1] === "alert"
            ? t("alerts.suppressWhen.errors.alertMissing")
            : t("alerts.suppressWhen.errors.folderMissing"),
        );
      break;
    case "RealtimeReference":
      if (ref)
        onArg(
          (key, value) => key === "alert_id" && value === ref[2],
          t("alerts.suppressWhen.errors.alertRealtime", { name: ref[2] }),
        );
      break;
    case "CompositeReference":
      if (ref)
        onArg(
          (key, value) => key === "alert_id" && value === ref[2],
          t("alerts.suppressWhen.errors.compositeReference"),
        );
      break;
    case "InvalidRule":
      out[ROOT] = t("alerts.suppressWhen.errors.invalidRule", { reason: detail });
      break;
    case "SelfReference":
      onArg(
        (key, value) => key === "alert_id" && !!selfId && value === selfId,
        t("alerts.suppressWhen.errors.selfReference"),
      );
      break;
    case "UnknownFunction":
      if (fnName) onFn(fnName, t("alerts.suppressWhen.errors.unknownFunction"));
      break;
    case "InvalidArgs":
      if (fnName) onFn(fnName, t("alerts.suppressWhen.errors.invalidArgs", { reason: detail }));
      break;
    case "NoAccess":
      for (const r of parsed.refs ?? [])
        onArg(
          (key, value) => key === `${r.kind}_id` && value === r.id,
          t("alerts.suppressWhen.errors.noAccess"),
        );
      break;
    case "TooManyConditions":
      out["suppression.items"] = t("alerts.suppressWhen.errors.tooMany", {
        max: SUPPRESSION_MAX_CONDITIONS,
      });
      break;
    case "QueryTooLong":
    case "InvalidQuery":
      out[QUERY] = queryErrorText(code, detail, t);
      break;
    case "RealtimeAlert":
      out[ROOT] = t("alerts.suppressWhen.errors.realtimeAlert");
      break;
  }
  if (!Object.keys(out).length) out[ROOT] = raw(`${code}: ${detail}`);
  return out;
}
