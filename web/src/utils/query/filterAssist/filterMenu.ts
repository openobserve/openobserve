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

import { VALUES_SHOWN_CAP } from "@/utils/query/editorProviders";
import type { Cond, Group, Node, Reader, Value } from "./readFilter";

export interface Part {
  kind: "field" | "op" | "value" | "join" | "word";
  start: number;
  end: number;
  node: Node;
  group: Group;
  index: number;
  value?: Value;
}

/** Where a tick list's brackets are rewritten: the brackets, or the gap after IN when none are typed yet. */
export interface ListSpan {
  at: number;
  from: number;
  to: number;
  lead: string;
  ticked: string[];
}

export type Action =
  | { name: "next" | "remove" | "several"; at: number }
  | (ListSpan & {
      name: "tick";
      value: string;
      again: boolean;
      search: string;
      next: string | null;
    })
  | (ListSpan & { name: "done" });

export type RowKind =
  "field" | "op" | "value" | "keyword" | "function" | "action" | "status" | "tick-on" | "tick-off";

export interface Row {
  label: string;
  description?: string;
  insert: string;
  kind: RowKind;
  start: number;
  end: number;
  snippet?: boolean;
  preselect?: boolean;
  /** Text before the row's range that the pick also deletes, so every row keeps the menu's one range. */
  drop?: { start: number; end: number };
  /** Runs after the pick: opens the next list or the tick list, or removes the condition. */
  then?: Action;
}

export type Say = (key: string, params?: Record<string, unknown>, plural?: number) => string;

export interface MenuInput {
  reader: Reader;
  raw: string;
  caret: number;
  /** The caret was moved into a part, so the list offers everything for it and highlights what is there. */
  entered: boolean;
  /** Values seen for a field, or null while they load. */
  values: (field: string, typed: string) => string[] | null;
  fullTextSearch: boolean;
  say: Say;
  /** The tick row to highlight after a tick; `again` means Enter on it finishes the list. */
  focus?: { value: string; again: boolean } | null;
  /** Where the filter starts in `raw`; a statement's `raw` ends with its WHERE clause. */
  from?: number;
  /** In a statement a finished condition may be followed by the next clause, so no list is offered there. */
  statement?: boolean;
}

const SEARCH_FNS: [string, string][] = [
  ["str_match", "strMatch"],
  ["str_match_ignore_case", "strMatchIgnoreCase"],
  ["re_match", "reMatch"],
  ["re_not_match", "reNotMatch"],
];
const STRING_OPS: [string, string][] = [
  ["=", "eq"],
  ["!=", "neq"],
  ["IN", "in"],
  ["NOT IN", "notIn"],
  ["LIKE", "like"],
  ["NOT LIKE", "notLike"],
  ["IS NULL", "isNull"],
  ["IS NOT NULL", "isNotNull"],
];
const NUMBER_OPS: [string, string][] = [
  ["=", "eq"],
  ["!=", "neq"],
  [">", "gt"],
  [">=", "gte"],
  ["<", "lt"],
  ["<=", "lte"],
  ["IN", "in"],
  ["NOT IN", "notIn"],
  ["IS NULL", "isNull"],
  ["IS NOT NULL", "isNotNull"],
];
// Typed right after a field, these need nothing more, so the values open.
const WHOLE_OPS = new Set(["=", "!=", "<>", ">=", "<=", "=="]);

const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;
const snippetSafe = (text: string) => text.replace(/[$}\\]/g, "\\$&");
const isQuoted = (raw: string, at: number) => raw[at] === "'" || raw[at] === '"';
const normalOp = (op: string) => (op === "==" ? "=" : op);

/** Fields, operators, values and AND/OR in text order, each with the group it sits in. */
export function partsOf(tree: Group, raw: string): Part[] {
  const parts: Part[] = [];
  const leaf = (node: Node, group: Group, index: number) => {
    if (node.k === "group") return visit(node);
    if (node.k === "not") return leaf(node.child, group, index);
    const base = { node, group, index };
    if (node.k === "cond") {
      parts.push({ kind: "field", start: node.field.start, end: node.field.end, ...base });
      parts.push({ kind: "op", start: node.op.start, end: node.op.end, ...base });
      node.values.forEach((value) =>
        parts.push({ kind: "value", start: value.start, end: value.end, value, ...base }),
      );
    } else if (node.k === "label" && node.field.name.toUpperCase() !== "NOT") {
      parts.push({ kind: "field", start: node.field.start, end: node.field.end, ...base });
    } else if (node.k === "fn" && node.field) {
      parts.push({ kind: "field", start: node.field.start, end: node.field.end, ...base });
    } else if (node.k === "text" && !node.negated && !isQuoted(raw, node.start)) {
      parts.push({ kind: "word", start: node.start, end: node.end, ...base });
    }
  };
  const visit = (group: Group) => {
    group.items.forEach((item, index) => {
      const join = group.joins[index - 1];
      if (join && !join.implicit)
        parts.push({ kind: "join", start: join.start, end: join.end, node: item, group, index });
      leaf(item, group, index);
    });
    const tail = group.joins[group.items.length - 1];
    if (tail && !tail.implicit) {
      const index = group.items.length;
      parts.push({ kind: "join", start: tail.start, end: tail.end, node: group, group, index });
    }
  };
  visit(tree);
  return parts.sort((a, b) => a.start - b.start);
}

/** The part the caret is on: the one it ends (being typed), else the one around it. */
export function partAt(parts: Part[], caret: number): Part | null {
  return (
    parts.find((part) => part.end === caret) ??
    parts.find((part) => part.start <= caret && caret < part.end) ??
    null
  );
}

/** Commas left before a list's closing bracket, and AND, OR or NOT with nothing after them. */
export function danglingEnds(tree: Group, raw: string): [number, number][] {
  const cuts: [number, number][] = [];
  const list = (node: Node) => {
    if (node.k !== "cond" || !node.list || raw[node.end - 1] !== ")") return;
    const open = raw.indexOf("(", node.op.end);
    const lastEnd = node.values.length ? node.values[node.values.length - 1].end : open + 1;
    if (raw.slice(lastEnd, node.end - 1).includes(",")) cuts.push([lastEnd, node.end - 1]);
  };
  const visit = (group: Group) => {
    group.items.forEach((item) => {
      const node = item.k === "not" ? item.child : item;
      if (node.k === "group") visit(node);
      else list(node);
    });
    const count = group.items.length;
    const last = group.items[count - 1];
    const tail = group.joins[count - 1];
    if (tail && !tail.implicit) cuts.push([last.end, tail.end]);
    else if (last?.k === "label" && last.field.name.toUpperCase() === "NOT")
      cuts.push([count > 1 ? group.items[count - 2].end : last.start, last.end]);
  };
  visit(tree);
  return cuts.sort((a, b) => a[0] - b[0]);
}

type Prev =
  | { k: "label"; node: Extract<Node, { k: "label" }> }
  | { k: "op"; node: Cond }
  | { k: "done" }
  | { k: "start" }
  | { k: "none" };

/** What ends at offset p, the last character before the caret's spaces. */
function prevAt(tree: Group, raw: string, p: number): Prev {
  if (p <= tree.start) return { k: "start" };
  if (raw[p - 1] === "(") {
    // A group's bracket, or str_match( whose first argument is a field; any other call takes no field.
    const name = /([A-Za-z_]\w*)\($/.exec(raw.slice(0, p))?.[1]?.toLowerCase();
    if (!name || ["and", "or", "not", "in"].includes(name)) return { k: "start" };
    return SEARCH_FNS.some(([fn]) => fn === name) ? { k: "start" } : { k: "none" };
  }
  let found: Prev = { k: "none" };
  const leaf = (node: Node) => {
    if (node.k === "group") return visit(node, false);
    if (node.k === "not") return leaf(node.child);
    if (node.end !== p) return;
    if (node.k === "cond") found = node.noValue ? { k: "op", node } : { k: "done" };
    else if (node.k === "label")
      found = node.field.name.toUpperCase() === "NOT" ? { k: "start" } : { k: "label", node };
    else if (node.k === "fn") found = node.open ? { k: "none" } : { k: "done" };
    else found = { k: "done" };
  };
  const visit = (group: Group, root: boolean) => {
    group.items.forEach((item, index) => {
      const join = group.joins[index - 1];
      if (join && !join.implicit && join.end === p) found = { k: "start" };
      leaf(item);
    });
    const tail = group.joins[group.items.length - 1];
    if (tail && !tail.implicit && tail.end === p) found = { k: "start" };
    if (!root && group.closed && group.end === p) found = { k: "done" };
  };
  visit(tree, true);
  return found;
}

/** Contains matches, those that start with the typed text first. */
function ranked(names: string[], typed: string): string[] {
  const needle = typed.toLowerCase();
  if (!needle) return names;
  const hits = names.filter((name) => name.toLowerCase().includes(needle));
  const starts = (name: string) => name.toLowerCase().startsWith(needle);
  return [...hits.filter(starts), ...hits.filter((name) => !starts(name))];
}

function leavesOf(group: Group): Node[] {
  const out: Node[] = [];
  const walk = (node: Node) => {
    if (node.k === "group") node.items.forEach(walk);
    else if (node.k === "not") walk(node.child);
    else out.push(node);
  };
  group.items.forEach(walk);
  return out;
}

/** The rows for the caret, or null when nothing is offered there. */
export function menuAt(input: MenuInput): Row[] | null {
  const rows = new FilterMenu(input).rows();
  if (!input.entered || !rows || rows.some((row) => row.kind.startsWith("tick"))) return rows;
  // Monaco scrolls the preselected row to the top, which would hide every row above it.
  const at = rows.findIndex((row) => row.preselect);
  return at > 0 ? [rows[at], ...rows.filter((_, i) => i !== at)] : rows;
}

class FilterMenu {
  private readonly tree: Group;
  private readonly parts: Part[];

  constructor(private readonly input: MenuInput) {
    this.tree = input.reader.parse(input.raw, input.from);
    this.parts = partsOf(this.tree, input.raw);
  }

  rows(): Row[] | null {
    const { raw, caret, entered, statement } = this.input;
    const part = partAt(this.parts, caret);
    if (part) return this.partRows(part);
    if (entered) return null;
    const list = this.openList();
    if (list) return this.tickRows(list, null);
    const before = raw.slice(0, caret);
    if (caret > 0 && !/[\s(]$/.test(before)) return null;
    const prev = prevAt(this.tree, raw, before.trimEnd().length);
    if (prev.k === "label") return this.opRows(caret, caret, "", prev.node.field.name, null);
    if (prev.k === "op") {
      const listOp = /IN$/.test(prev.node.op.text);
      return listOp ? this.tickRows(prev.node, null) : this.valueRows(caret, caret, "", prev.node);
    }
    if (prev.k === "done") return statement ? null : this.joinRows(caret, caret, "", null);
    if (prev.k === "start") return this.fieldRows(caret, caret, "", null);
    return null;
  }

  private partRows(part: Part): Row[] | null {
    const { raw, caret, entered, statement } = this.input;
    const typed = raw.slice(part.start, caret);
    const before = part.index > 0 ? part.group.items[part.index - 1] : null;
    const implicit = part.index > 0 && part.group.joins[part.index - 1]?.implicit;
    const afterLabel = implicit && before?.k === "label" ? before : null;
    const afterDone = implicit && !afterLabel;
    switch (part.kind) {
      case "field":
        if (part.node.k === "label" && !entered && afterDone)
          return statement ? null : this.joinRows(part.start, part.end, typed, null);
        if (part.node.k === "label" && !entered && afterLabel)
          return this.opRows(part.start, part.end, typed, afterLabel.field.name, null);
        return this.withRemove(
          this.fieldRows(part.start, part.end, typed, raw.slice(part.start, part.end)),
          part,
        );
      case "word":
        if (entered) return null;
        if (afterLabel)
          return this.opRows(part.start, part.end, typed, afterLabel.field.name, null);
        if (afterDone) return statement ? null : this.joinRows(part.start, part.end, typed, null);
        return this.fieldRows(part.start, part.end, typed, null);
      case "op": {
        const cond = part.node as Cond;
        if (!entered && caret === part.end && WHOLE_OPS.has(cond.op.text))
          return this.valueRows(caret, caret, "", cond);
        return this.opRows(part.start, part.end, typed, cond.field.name, entered ? cond : null);
      }
      case "value": {
        const cond = part.node as Cond;
        const current = part.value?.text ?? null;
        if (cond.list) return this.tickRows(cond, entered ? current : null);
        return this.valueRows(part.start, part.end, typed, cond, current);
      }
      case "join": {
        if (statement && !entered) return null;
        const current = raw.slice(part.start, part.end).toUpperCase();
        return this.joinRows(part.start, part.end, typed, current);
      }
    }
  }

  // Inside IN ( … ): the tick list.
  private openList(): Cond | undefined {
    const { raw, caret } = this.input;
    return leavesOf(this.tree).find(
      (node): node is Cond =>
        node.k === "cond" &&
        node.list &&
        caret > node.op.end &&
        raw.slice(node.op.end, caret).includes("(") &&
        (raw[node.end - 1] === ")" ? caret < node.end : !raw.slice(node.end, caret).trim()),
    );
  }

  private typeOf(name: string) {
    return this.input.reader.known(name)?.type;
  }

  /** At the end of the text, or before closing brackets, a pick takes the spaces after it and adds one. */
  private span(start: number, end: number) {
    const rest = this.input.raw.slice(end);
    if (!/^[\s)]*$/.test(rest)) return { start, end, tail: "" };
    return { start, end: end + (/^[ \t]*/.exec(rest)?.[0].length ?? 0), tail: " " };
  }

  private fieldRows(
    start: number,
    end: number,
    typed: string,
    current: string | null,
    prefix = "",
  ): Row[] {
    const { entered, reader, say } = this.input;
    const at = this.span(start, end);
    const then: Action | undefined = !entered && at.tail ? { name: "next", at: 0 } : undefined;
    const all = reader.fields.map((field) => field.name);
    const rows: Row[] = (entered ? all : ranked(all, typed)).map((name) => ({
      label: name,
      description: say(
        this.typeOf(name) === "number" ? "filterAssist.fieldNumber" : "filterAssist.fieldText",
      ),
      insert: `${prefix}${name}${at.tail}`,
      kind: "field",
      start: at.start,
      end: at.end,
      preselect: entered && current?.toLowerCase() === name.toLowerCase(),
      then,
    }));
    if (entered || !typed || reader.known(typed) || !/^[^\s'"()]+$/.test(typed)) return rows;
    // In SQL a word that names no field may be a function or keyword, which the SQL menus offer.
    if (this.input.statement && !rows.length) return rows;
    const base = { kind: "function" as const, start: at.start, end: at.end };
    if (this.input.fullTextSearch) {
      const call = `${prefix}match_all(${quote(typed)})`;
      const description = say("filterAssist.searchAllText");
      rows.push({ ...base, label: call, description, insert: `${call}${at.tail}`, then });
    }
    if (prefix) return rows;
    for (const [fn, key] of SEARCH_FNS)
      rows.push({
        ...base,
        label: `${fn}(…, ${quote(typed)})`,
        description: say(`filterAssist.fns.${key}`),
        insert: `${fn}(\${1}, ${snippetSafe(quote(typed))})${at.tail}`,
        snippet: true,
        then: { name: "next", at: 0 },
      });
    return rows;
  }

  private joinRows(start: number, end: number, typed: string, current: string | null): Row[] {
    const { entered, say } = this.input;
    const at = this.span(start, end);
    const then: Action | undefined = !entered && at.tail ? { name: "next", at: 0 } : undefined;
    const rows: Row[] = (["AND", "OR"] as const)
      .filter((word) => entered || word.toLowerCase().startsWith(typed.toLowerCase()))
      .map((word) => ({
        label: word,
        description: say(word === "AND" ? "filterAssist.and" : "filterAssist.or"),
        insert: `${word}${at.tail}`,
        kind: "keyword",
        start: at.start,
        end: at.end,
        preselect: entered && current === word,
        then,
      }));
    // A field typed after a finished condition is joined with AND.
    if (!entered && typed) rows.push(...this.fieldRows(start, end, typed, null, "AND "));
    return rows;
  }

  private opRows(
    start: number,
    end: number,
    typed: string,
    typedField: string,
    cond: Cond | null,
  ): Row[] {
    const { raw, entered, reader, say } = this.input;
    const at = this.span(start, end);
    const field = reader.known(typedField)?.name ?? typedField;
    const type = this.typeOf(field);
    const gap = at.tail || (raw[at.end] === " " ? "" : " ");
    const ops =
      type === "number"
        ? NUMBER_OPS
        : type === "string"
          ? STRING_OPS
          : [...NUMBER_OPS, ...STRING_OPS.slice(4, 6)];
    const needle = typed.toLowerCase();
    const matches = (op: string, says: string) =>
      entered || !needle || op.toLowerCase().startsWith(needle) || says.startsWith(needle);
    const rows: Row[] = ops
      .map(([op, key]): [string, string] => [op, say(`filterAssist.ops.${key}`)])
      .filter(([op, says]) => matches(op, says))
      .map(([op, says]) => {
        if (entered && cond) return this.rewriteOp(cond, op, says);
        const list = op.endsWith("IN");
        return {
          label: op,
          description: says,
          insert: list ? `${op} (\${0})${at.tail}` : `${op}${gap}`,
          snippet: list,
          kind: "op",
          start: at.start,
          end: at.end,
          then: list || at.tail ? { name: "next", at: 0 } : undefined,
        };
      });
    if (entered || type === "number") return rows;
    // Typed after a field alone: that field starts the search call the pick makes.
    const label =
      cond === null
        ? this.parts.find(
            (one) =>
              one.kind === "field" && one.end <= start && raw.slice(one.end, start).trim() === "",
          )
        : undefined;
    if (!label) return rows;
    for (const [fn, key] of SEARCH_FNS) {
      const says = say(`filterAssist.fns.${key}`);
      if (!matches(fn, says)) continue;
      rows.push({
        label: `${fn}(${field}, …)`,
        description: says,
        insert: `${fn}(${field}, '\${1}')${at.tail}`,
        snippet: true,
        kind: "function",
        start: at.start,
        end: at.end,
        drop: { start: label.start, end: at.start },
      });
    }
    return rows;
  }

  // Entered on an operator: the whole condition is rewritten, keeping a list or a value where it fits.
  private rewriteOp(cond: Cond, op: string, says: string): Row {
    const { raw } = this.input;
    const field = raw.slice(cond.field.start, cond.field.end);
    const numeric = this.typeOf(cond.field.name) === "number";
    const one = (value: Value) => (value.quoted || !numeric ? quote(value.text) : value.text);
    let text = `${field} ${op} `;
    if (op.endsWith("NULL")) text = `${field} ${op}`;
    else if (op.endsWith("IN")) text = `${field} ${op} (${cond.values.map(one).join(", ")})`;
    else if (cond.values.length) text = `${field} ${op} ${one(cond.values[0])}`;
    const current = normalOp(cond.op.text);
    return {
      label: op,
      description: says,
      insert: text,
      kind: "op",
      start: cond.start,
      end: cond.end,
      preselect: current === op,
      then: op.endsWith("IN") && current !== op ? { name: "several", at: cond.start } : undefined,
    };
  }

  private valueRows(
    start: number,
    end: number,
    typed: string,
    cond: Cond,
    current: string | null = null,
  ): Row[] | null {
    const { raw, entered, say } = this.input;
    const bare = typed.replace(/^['"%]+|['"%]+$/g, "");
    const values = this.valuesOf(cond.field.name, entered ? "" : bare);
    if (!values.length) return null;
    const numeric = this.typeOf(cond.field.name) === "number";
    const like = /LIKE$/.test(cond.op.text);
    const at = this.span(start, end);
    const then: Action | undefined = !entered && at.tail ? { name: "next", at: 0 } : undefined;
    const lead = start > 0 && /[=<>!]/.test(raw[start - 1]) ? " " : "";
    const listed = current && !values.includes(current) ? [current, ...values] : values;
    const shown = (entered ? listed : ranked(values, bare)).slice(0, VALUES_SHOWN_CAP);
    // A value no one has seen gets no list, so Enter closes its quote instead of picking several.
    if (!shown.length) return null;
    const rows: Row[] = shown.map((value) => ({
      label: value,
      description: like ? say("filterAssist.contains") : undefined,
      insert: `${lead}${numeric ? value : quote(like ? `%${value}%` : value)}${at.tail}`,
      kind: "value",
      start: at.start,
      end: at.end,
      preselect: entered && current === value,
      then,
    }));
    const to = Math.min(at.end, end);
    if (shown.length >= VALUES_SHOWN_CAP) rows.push(this.capRow(at.start, to, shown.length));
    if (/^(=|!=|<>|==)$/.test(cond.op.text)) {
      rows.push({
        label: say("filterAssist.pickSeveral"),
        description: say("filterAssist.pickSeveralDetail"),
        insert: raw.slice(at.start, to),
        kind: "action",
        start: at.start,
        end: to,
        then: { name: "several", at: cond.start },
      });
    }
    return rows;
  }

  // Every value with a tick box; the ticks are the values written in the brackets and a pick only runs an action.
  private tickRows(cond: Cond, clicked: string | null): Row[] | null {
    const { raw, caret, entered, focus, say } = this.input;
    const open = raw.indexOf("(", cond.op.end);
    const bracket = open >= 0 && open < Math.max(cond.end, caret);
    const closed = bracket && raw[cond.end - 1] === ")" && cond.end - 1 > open;
    // What is typed after the last comma is a search, not a tick.
    let from = caret;
    if (bracket && !entered) {
      from = Math.max(open + 1, raw.lastIndexOf(",", caret - 1) + 1);
      while (from < caret && raw[from] === " ") from++;
    }
    const search = raw.slice(from, caret);
    const bare = search.replace(/^['"]+|['"]+$/g, "");
    const values = this.valuesOf(cond.field.name, bare).slice(0, VALUES_SHOWN_CAP);
    const ticked = cond.values
      .filter((value) => !(search && value.start === from))
      .map((value) => value.text);
    const span: ListSpan = {
      at: cond.start,
      from: bracket ? open : cond.op.end,
      to: closed ? cond.end : Math.max(cond.end, caret),
      lead: bracket ? "" : " ",
      ticked,
    };
    const all = [...values, ...ticked.filter((value) => !values.includes(value))];
    const shown = bare ? ranked(all, bare) : all;
    const lower = bare.toLowerCase();
    const custom = bare && !all.some((value) => value.toLowerCase() === lower) ? bare : null;
    const names = custom ? [...shown, custom] : shown;
    if (!names.length) return null;
    const pin = clicked ?? (focus && names.includes(focus.value) ? focus.value : names[0]);
    const rows: Row[] = names.map((value, index) => {
      const on = ticked.includes(value);
      const again = !entered && !!focus?.again && focus.value === value;
      const description = again
        ? say("filterAssist.tickedAgain")
        : on
          ? say("filterAssist.ticked")
          : value === custom
            ? say("filterAssist.notSeen")
            : undefined;
      const next = names[index + 1] ?? null;
      return {
        label: value,
        description,
        insert: search,
        kind: on ? "tick-on" : "tick-off",
        start: from,
        end: caret,
        preselect: value === pin,
        then: { ...span, name: "tick", value, again, search: bare, next },
      };
    });
    if (values.length >= VALUES_SHOWN_CAP) rows.push(this.capRow(from, caret, values.length));
    if (!ticked.length) return rows;
    const done: Row = {
      label: say("filterAssist.done"),
      description: say("filterAssist.doneDetail", { count: ticked.length }),
      insert: search,
      kind: "action",
      start: from,
      end: caret,
      then: { ...span, name: "done" },
    };
    return [done, ...rows];
  }

  // Unpickable, like the editor's own: only the first values are listed, so typing narrows them.
  private capRow(start: number, end: number, count: number): Row {
    return {
      label: this.input.say("sqlEditor.completion.valuesCap", { count }, count),
      insert: this.input.raw.slice(start, end),
      kind: "status",
      start,
      end,
    };
  }

  private valuesOf(field: string, typed: string): string[] {
    const name = this.input.reader.known(field)?.name;
    return name ? (this.input.values(name, typed) ?? []) : [];
  }

  // Moved into a condition's field: the list also offers removing that condition.
  private withRemove(rows: Row[], part: Part): Row[] {
    const { entered, raw, say } = this.input;
    if (!entered || (part.node.k !== "cond" && part.node.k !== "label")) return rows;
    const remove: Row = {
      label: say("filterAssist.remove"),
      description: say("filterAssist.removeDetail"),
      insert: raw.slice(part.start, part.end),
      kind: "action",
      start: part.start,
      end: part.end,
      then: { name: "remove", at: part.node.start },
    };
    return [remove, ...rows];
  }
}
