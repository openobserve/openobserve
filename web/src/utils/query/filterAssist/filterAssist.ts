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

import type * as MonacoEditor from "monaco-editor/esm/vs/editor/editor.api";
import type { ValueLookupOptions } from "@/composables/fieldValueStore";
import { VALUE_WAIT_BUDGET_MS } from "@/utils/query/editorProviders";
import {
  danglingEnds,
  menuAt,
  partAt,
  partsOf,
  type Action,
  type Row,
  type Say,
} from "./filterMenu";
import {
  fnOpen,
  makeReader,
  whereClauses,
  type FilterField,
  type Group,
  type Node,
  type Reader,
  type Value,
} from "./readFilter";

type Monaco = typeof MonacoEditor;
type Editor = MonacoEditor.editor.IStandaloneCodeEditor;
type Model = MonacoEditor.editor.ITextModel;
type TickAction = Extract<Action, { name: "tick" | "done" }>;

/** Text the assist reads: all of the logs filter, or one WHERE clause of a statement. */
interface Region {
  from: number;
  to: number;
  /** Where the clause's WHERE keyword starts; null for the logs filter. */
  keyword: number | null;
}

type Located = { node: Node; outer: Node; group: Group; index: number; region: Region };

export interface FilterAssistOptions {
  monaco: Monaco;
  editor: Editor;
  fields: () => FilterField[];
  resolveValues: () => ((field: string, options?: ValueLookupOptions) => Promise<string[]>) | null;
  fullTextSearch: () => boolean;
  /** A whole SQL statement keeps the editor's SQL menus outside its WHERE clauses. */
  isStatement: (text: string) => boolean;
  /** False in SQL mode, where only a statement's WHERE clauses are assisted. */
  filterMode: () => boolean;
  say: Say;
  /** Restyles the open list: no kind icons, no typed-letter marks after a move into a part, tick boxes in a tick list. */
  setListState: (state: { entered: boolean; ticks: boolean }) => void;
  /** The editor's own key options, put back while a statement is typed. */
  sqlKeyOptions: () => Record<string, unknown>;
  /** The editor's clock rows for recent searches matching the text, listed after the filter rows. */
  recents: (model: Model, position: MonacoEditor.Position) => unknown[];
  /** The editor's inline hint at the caret; null clears it. */
  hint: (text: string | null) => void;
  /** What the hint says when a field's value lookup found nothing in the searched window. */
  emptyValues: (field: string) => string;
  run: () => void;
}

export interface FilterAssist {
  /** Null when the editor's own SQL menus should answer; never a pending promise then. */
  provide: (
    model: Model,
    position: MonacoEditor.Position,
    token: any,
    context?: { triggerKind?: number },
  ) => Promise<any> | null;
  /** Closes an open tick list and drops dangling commas and AND/OR/NOT, before a run or on blur. */
  finish: () => void;
  sync: () => void;
  dispose: () => void;
}

export const FILTER_ASSIST_CONTEXT_KEY = "o2FilterAssist";
const ACTION_COMMAND = "o2.filterAssist.action";
const NUMBER = /^-?\d+(\.\d+)?$/;
// Word and selection highlights grey out the rest of a value beside a selection, so chips turn them off.
const FILTER_HIGHLIGHTS = { occurrencesHighlight: "off", selectionHighlight: false } as const;
const EDITOR_HIGHLIGHTS = { occurrencesHighlight: "singleFile", selectionHighlight: true } as const;
const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;

const assists = new Map<string, (action: Action) => void>();
let commandRegistered = false;

// Global commands outlive editors, so one command looks its editor up by id.
const registerActionCommand = (monaco: Monaco) => {
  if (commandRegistered) return;
  commandRegistered = true;
  monaco.editor.addCommand({
    id: ACTION_COMMAND,
    run: (_accessor: unknown, editorId: string, action: Action) => assists.get(editorId)?.(action),
  });
};

/** Colours, menus and tick lists for the logs filter, on top of the editor's own SQL support. */
export function createFilterAssist(options: FilterAssistOptions): FilterAssist {
  const { monaco, editor } = options;
  const disposables: MonacoEditor.IDisposable[] = [];
  const contextKey = editor.createContextKey<boolean>(FILTER_ASSIST_CONTEXT_KEY, false);
  const collection = editor.createDecorationsCollection();
  let readerFields: FilterField[] | null = null;
  let cachedReader: Reader | null = null;
  let enteredVersion = -1;
  // In a statement typing keeps the SQL menus; the assist answers only a list it opened, and typing that refines it.
  let openedVersion = -1;
  let ownsList = false;
  // Monaco answers an empty list it was asked for with "No suggestions."; a list it opened by itself just closes.
  let askedList = false;
  // The tick list the menu shows, valid while the text is the version it was made for.
  let openTicks: { version: number; done: Extract<Action, { name: "done" }> } | null = null;
  // Set while this file edits the text, so its own caret moves are not read as the user's.
  let writing = false;
  let lastPart = "";
  // The row to highlight after a tick, valid only while the text is what that tick wrote.
  let tickFocus: { value: string; again: boolean; version: number } | null = null;
  // Enter on a just-ticked row finishes the list, a click on it unticks it.
  let lastKey = "";

  const reader = () => {
    const fields = options.fields();
    if (fields !== readerFields || !cachedReader) {
      readerFields = fields;
      cachedReader = makeReader(fields);
    }
    return cachedReader;
  };
  const model = () => editor.getModel();
  const text = () => model()?.getValue() ?? "";
  const statement = () => options.isStatement(text());
  // Filter keys (Enter runs, first row highlighted) belong to the logs filter; a statement keeps the SQL keys.
  const filterKeys = () => options.filterMode() && !statement();

  const regionsOf = (raw: string): Region[] => {
    if (!raw.trim()) return [];
    if (!options.isStatement(raw))
      return options.filterMode() ? [{ from: 0, to: raw.length, keyword: null }] : [];
    return whereClauses(raw).map(({ keyword, start, end }) => ({ from: start, to: end, keyword }));
  };
  // A caret on the WHERE keyword itself still gets the SQL menus.
  const regionAt = (raw: string, offset: number) =>
    regionsOf(raw).find(
      (region) =>
        offset <= region.to &&
        (region.keyword === null ? offset >= region.from : offset > region.from),
    ) ?? null;
  const treeOf = (raw: string, region: Region) =>
    reader().parse(raw.slice(0, region.to), region.from);

  const rangeOf = (target: Model, start: number, end: number) => {
    const from = target.getPositionAt(start);
    const to = target.getPositionAt(end);
    return new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column);
  };

  // ── Colours ──
  let quiet: boolean | null = null;
  const quietHighlights = (on: boolean) => {
    if (on === quiet) return;
    quiet = on;
    editor.updateOptions(on ? FILTER_HIGHLIGHTS : EDITOR_HIGHLIGHTS);
  };

  const paint = () => {
    const target = model();
    if (!target) return;
    const raw = target.getValue();
    const regions = regionsOf(raw);
    quietHighlights(regions.length > 0);
    if (!regions.length) {
      collection.set([]);
      return;
    }
    const position = editor.getPosition();
    const caret = editor.hasTextFocus() && position ? target.getOffsetAt(position) : -1;
    const selected = (editor.getSelections() ?? [])
      .filter((selection) => !selection.isEmpty())
      .map((selection) => [
        target.getOffsetAt(selection.getStartPosition()),
        target.getOffsetAt(selection.getEndPosition()),
      ]);
    collection.set(
      regions.flatMap((region) =>
        decorationsFor(treeOf(raw, region), raw, caret, target, selected),
      ),
    );
  };

  const decorationsFor = (
    tree: Group,
    raw: string,
    caret: number,
    target: Model,
    selected: number[][],
  ) => {
    const out: MonacoEditor.editor.IModelDeltaDecoration[] = [];
    const known = reader().known;
    // A part being typed is not marked unfinished; a space typed after it still counts as typing.
    const typing = (node: Node) =>
      caret >= node.start && (caret <= node.end || !raw.slice(node.end, caret).trim());
    const add = (start: number, end: number, cls: string) => {
      if (end > start)
        out.push({ range: rangeOf(target, start, end), options: { inlineClassName: cls } });
    };
    const parens = (from: number, to: number) => {
      const open = raw.indexOf("(", from);
      if (open >= 0 && open < to) add(open, open + 1, "o2-fa-paren");
      if (raw[to - 1] === ")") add(to - 1, to, "o2-fa-paren");
    };
    const valueClass = (value: Value, numeric: boolean) =>
      !value.quoted && (numeric || NUMBER.test(value.text)) ? "o2-fa-number" : "o2-fa-value";
    const chip = (node: Node) => {
      // Chip backgrounds paint over Monaco's selection layer, so a selected chip shows the selection instead.
      if (selected.some(([from, to]) => from < node.end && to > node.start)) return;
      const open =
        (node.k === "label" ||
          (node.k === "cond" && !!node.noValue) ||
          (node.k === "fn" && fnOpen(node))) &&
        !typing(node);
      out.push({
        range: rangeOf(target, node.start, node.end),
        options: {
          className: open ? "o2-fa-chip o2-fa-chip-open" : "o2-fa-chip",
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      });
    };
    const leaf = (node: Node) => {
      if (node.k === "text") return add(node.start, node.end, "o2-fa-text");
      if (node.k === "sql") return;
      chip(node);
      if (node.k === "label") return add(node.field.start, node.field.end, "o2-fa-field");
      if (node.k === "fn") {
        add(node.start, node.start + node.name.length, "o2-fa-fn");
        parens(node.start + node.name.length, node.end);
        if (node.field) add(node.field.start, node.field.end, "o2-fa-field");
        return node.values.forEach((value) => add(value.start, value.end, "o2-fa-value"));
      }
      if (node.k !== "cond") return;
      add(node.field.start, node.field.end, "o2-fa-field");
      add(node.op.start, node.op.end, "o2-fa-op");
      if (node.list) parens(node.op.end, node.end);
      const numeric = known(node.field.name)?.type === "number";
      node.values.forEach((value) => add(value.start, value.end, valueClass(value, numeric)));
    };
    const walk = (node: Node): void => {
      if (node.k === "group") return walkGroup(node, true);
      if (node.k === "not") {
        add(node.start, node.child.start, "o2-fa-join");
        return walk(node.child);
      }
      if (node.k === "label" && node.field.name.toUpperCase() === "NOT")
        return add(node.start, node.end, "o2-fa-join");
      leaf(node);
    };
    const walkGroup = (group: Group, nested: boolean) => {
      if (nested) {
        add(group.start, group.start + 1, "o2-fa-paren");
        if (group.closed) add(group.end - 1, group.end, "o2-fa-paren");
      }
      group.joins.forEach((join) => !join.implicit && add(join.start, join.end, "o2-fa-join"));
      group.items.forEach(walk);
    };
    walkGroup(tree, false);
    return out;
  };

  // ── Lists ──
  const KIND: Record<Row["kind"], MonacoEditor.languages.CompletionItemKind> = {
    field: monaco.languages.CompletionItemKind.Field,
    op: monaco.languages.CompletionItemKind.Operator,
    value: monaco.languages.CompletionItemKind.Value,
    keyword: monaco.languages.CompletionItemKind.Keyword,
    function: monaco.languages.CompletionItemKind.Function,
    // The editor's styles make Event and Issue rows unclickable status rows.
    action: monaco.languages.CompletionItemKind.Reference,
    status: monaco.languages.CompletionItemKind.Issue,
    // Drawn as tick boxes while a tick list is open.
    "tick-on": monaco.languages.CompletionItemKind.Constant,
    "tick-off": monaco.languages.CompletionItemKind.EnumMember,
  };

  const menuInput = (
    raw: string,
    caret: number,
    entered: boolean,
    values: (f: string, t: string) => string[] | null,
    region: Region,
  ) => ({
    reader: reader(),
    raw: raw.slice(0, region.to),
    caret,
    entered,
    values,
    fullTextSearch: options.fullTextSearch(),
    say: options.say,
    focus: tickFocus?.version === model()?.getVersionId() ? tickFocus : null,
    from: region.from,
    statement: region.keyword !== null,
  });

  const openList = (entered: boolean) => {
    const target = model();
    if (!target) return;
    enteredVersion = entered ? target.getVersionId() : -1;
    openedVersion = target.getVersionId();
    editor.trigger("o2", "editor.action.triggerSuggest", {});
  };

  const listShown = () => !!editor.getDomNode()?.querySelector(".suggest-widget.visible");

  /** A click or an arrow key put the caret on a field, operator, value or AND/OR, so its list opens. */
  const enterPart = (source: string) => {
    const target = model();
    const selection = editor.getSelection();
    if (!target || !selection?.isEmpty() || !editor.hasTextFocus()) return;
    const raw = target.getValue();
    const caret = target.getOffsetAt(selection.getPosition());
    const region = regionAt(raw, caret);
    // Arrowing through a statement keeps the SQL keys; only a click opens a part's list there.
    if (!region || (region.keyword !== null && source !== "mouse")) return;
    const part = partAt(partsOf(treeOf(raw, region), raw), caret);
    if (!part || part.kind === "word") {
      lastPart = "";
      return;
    }
    const key = `${part.kind}:${part.start}:${target.getVersionId()}`;
    if (key === lastPart && listShown()) return;
    lastPart = key;
    openList(true);
  };

  const lookupValues = async (
    wanted: Map<string, { field: string; typed: string }>,
    found: Map<string, string[] | null>,
  ): Promise<{ done: boolean; all: Promise<unknown> }> => {
    const resolver = options.resolveValues();
    if (!resolver) return { done: true, all: Promise.resolve() };
    const lookups = [...wanted].map(([key, { field, typed }]) =>
      resolver(field, typed ? { prefix: typed } : {}).then(
        (values) => found.set(key, values),
        () => found.set(key, null),
      ),
    );
    const all = Promise.all(lookups);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), VALUE_WAIT_BUDGET_MS);
    });
    const done = await Promise.race([all.then(() => true), budget]);
    clearTimeout(timer);
    return { done, all };
  };

  // Declines without a tick, so the editor's own Esc and blur guards still see the request start.
  const provide = (
    target: Model,
    position: MonacoEditor.Position,
    token: any,
    context?: { triggerKind?: number },
  ) => {
    const raw = target.getValue();
    const caret = target.getOffsetAt(position);
    const version = target.getVersionId();
    const region = target === model() ? regionAt(raw, caret) : null;
    const refining =
      ownsList &&
      context?.triggerKind ===
        monaco.languages.CompletionTriggerKind.TriggerForIncompleteCompletions;
    const asked = version === openedVersion || refining;
    if (!refining) askedList = version === openedVersion;
    const plan =
      region && (region.keyword === null || asked) && planList(raw, caret, version, region);
    if (plan) return listAt(target, position, token, plan, askedList);
    ownsList = false;
    options.setListState({ entered: false, ticks: false });
    enterTakesRow(false);
    return null;
  };

  /** The first, synchronous read of the list; null leaves a statement's caret to the SQL menus. */
  const planList = (raw: string, caret: number, version: number, region: Region) => {
    const entered = version === enteredVersion;
    const found = new Map<string, string[] | null>();
    const wanted = new Map<string, { field: string; typed: string }>();
    const values = (field: string, typed: string) => {
      const key = `${field}\u0000${typed}`;
      if (!found.has(key)) wanted.set(key, { field, typed });
      return found.get(key) ?? null;
    };
    const rows = menuAt(menuInput(raw, caret, entered, values, region));
    if (region.keyword !== null && !rows?.length && !wanted.size) return null;
    return { raw, caret, version, entered, region, rows, found, wanted };
  };

  const listAt = async (
    target: Model,
    position: MonacoEditor.Position,
    token: any,
    plan: NonNullable<ReturnType<typeof planList>>,
    askedFor: boolean,
  ) => {
    const { raw, caret, version, entered, region, found, wanted } = plan;
    let { rows } = plan;
    let empty: string | undefined;
    if (wanted.size) {
      const { done, all } = await lookupValues(wanted, found);
      if (token?.isCancellationRequested || target.getVersionId() !== version)
        return { suggestions: [] };
      if (done) {
        const loaded = (f: string, t: string) => found.get(`${f}\u0000${t}`) ?? [];
        rows = menuAt(menuInput(raw, caret, entered, loaded, region));
        // A failed lookup says nothing; an empty one names the window it searched, as the editor does.
        empty = [...wanted].find(([key]) => found.get(key)?.length === 0)?.[1].field;
      } else refillWhenLoaded(all, version, caret, entered);
    }
    const ticks = !!rows?.some((row) => row.kind.startsWith("tick"));
    ownsList = true;
    options.setListState({ entered, ticks });
    enterTakesRow(region.keyword !== null);
    const list = rows?.find((row) => row.then?.name === "tick" || row.then?.name === "done")?.then;
    if (list?.name === "tick" || list?.name === "done")
      openTicks = { version, done: { ...list, name: "done" } };
    // For unchanged text, a list opened outside the brackets comes before leaveTicks, which still needs them.
    else if (openTicks?.version !== version) openTicks = null;
    const items = (rows ?? []).map((row, index) => itemOf(row, index, raw, caret, target));
    const suggestions = entered || ticks ? items : [...items, ...options.recents(target, position)];
    if (!rows && empty && !(askedFor && !suggestions.length))
      options.hint(options.emptyValues(empty));
    return { suggestions, incomplete: true };
  };

  // Monaco never asks again on its own, so a list waiting on values is reopened once they land.
  const refillWhenLoaded = (
    all: Promise<unknown>,
    version: number,
    caret: number,
    entered: boolean,
  ) => {
    void all.then(() => {
      const target = model();
      const position = editor.getPosition();
      if (!target || !position || target.getVersionId() !== version || !editor.hasTextFocus())
        return;
      if (target.getOffsetAt(position) !== caret) return;
      editor.trigger("o2", "hideSuggestWidget", {});
      openList(entered);
    });
  };

  // The rows come filtered and ordered; a filter text that starts with what is typed keeps Monaco from reordering them.
  const itemOf = (row: Row, index: number, raw: string, caret: number, target: Model) => ({
    label: { label: row.label, description: row.description },
    kind: KIND[row.kind],
    insertText: row.insert,
    insertTextRules: row.snippet
      ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet
      : undefined,
    range: rangeOf(target, row.start, row.end),
    filterText: `${raw.slice(row.start, caret)}\u0001${index}`,
    sortText: String(index).padStart(4, "0"),
    preselect: row.preselect,
    additionalTextEdits: row.drop
      ? [{ range: rangeOf(target, row.drop.start, row.drop.end), text: "" }]
      : undefined,
    command: row.then
      ? { id: ACTION_COMMAND, title: "", arguments: [editor.getId(), row.then] }
      : undefined,
    // The editor's key rules step over these rows, as over its own status rows.
    o2skip: row.kind === "status" || undefined,
  });

  // After the pick's own edit has landed.
  const runAction = (action: Action) =>
    setTimeout(() => {
      if (action.name === "next") openList(false);
      else if (action.name === "several") toTicks(action.at);
      else if (action.name === "tick") tick(action);
      else if (action.name === "done") writeTicks(action, action.ticked, "", { done: true });
      else removeAt(action.at);
    }, 0);

  // ── Edits made by list actions ──
  const edit = (apply: () => void) => {
    writing = true;
    try {
      editor.pushUndoStop();
      apply();
      editor.pushUndoStop();
    } finally {
      writing = false;
    }
  };

  const setText = (next: string, caretAt: number) => {
    const target = model();
    if (!target) return;
    edit(() => {
      editor.executeEdits("o2-filter-assist", [{ range: target.getFullModelRange(), text: next }]);
      editor.setPosition(target.getPositionAt(caretAt));
    });
  };

  const locate = (raw: string, offset: number): Located | null => {
    const region = regionAt(raw, offset);
    if (!region) return null;
    let found: Located | null = null;
    const visit = (group: Group) =>
      group.items.forEach((item, index) => {
        if (offset < item.start || offset > item.end) return;
        if (item.k === "group") return visit(item);
        const node = item.k === "not" ? item.child : item;
        if (node.k === "group") return visit(node);
        found = { node, outer: item, group, index, region };
      });
    visit(treeOf(raw, region));
    return found;
  };

  /** Removes the condition starting at `at` and the AND/OR that tied it to its neighbour. */
  const removeAt = (at: number) => {
    const raw = text();
    const target = locate(raw, at);
    if (!target) return;
    const { outer, group, index, region } = target;
    let from = outer.start;
    let to = outer.end;
    if (index > 0) {
      const join = group.joins[index - 1];
      from = join.implicit ? group.items[index - 1].end : join.start;
    } else if (group.items.length > 1) {
      to = group.joins[0].implicit ? group.items[1].start : group.joins[0].end;
    }
    // A WHERE left with no condition goes too, or the statement would not run.
    const emptied = !raw.slice(region.from, from).trim() && !raw.slice(to, region.to).trim();
    if (region.keyword !== null && emptied) [from, to] = [region.keyword, region.to];
    const before = raw.slice(0, from);
    const after = raw.slice(to);
    const left = before.replace(/\s+$/, "");
    const right = after.replace(/^\s+/, "");
    const seam = before.slice(left.length) + after.slice(0, after.length - right.length);
    // The spaces around the cut become one, a line break stays one, and a bracket takes none.
    let glue = /\n/.test(seam) ? "\n" : seam ? " " : "";
    if (!left || /\($/.test(left) || /^\)/.test(right)) glue = "";
    const next = left + glue + right;
    setText(next, Math.min(left.length + glue.length, next.length));
    editor.focus();
  };

  const formatValue = (field: string, value: string) =>
    reader().known(field)?.type === "number" && NUMBER.test(value) ? value : quote(value);

  interface TickWrite {
    done: boolean;
    focus?: { value: string; again: boolean };
    openNext?: boolean;
    /** The caret was moved out of the list by the user, so it stays where they put it. */
    leaving?: boolean;
  }

  /** Rewrites the brackets: while ticking they end with a comma and the search, done closes them. */
  const writeTicks = (
    action: TickAction,
    values: string[],
    search: string,
    { done, focus, openNext = true, leaving = false }: TickWrite,
  ) => {
    const target = model();
    const raw = text();
    const located = locate(raw, action.at);
    const node = located?.node;
    if (!target || !located || node?.k !== "cond") return;
    const items = values.map((value) => formatValue(node.field.name, value));
    let inner = items.map((item) => `${item}, `).join("");
    if (done) inner = items.join(", ");
    else if (search) inner = [...items, search].join(", ");
    // One tick stays = (or !=); IN is written from two. A list the caret just left keeps its operator.
    const single = done && items.length === 1 && !leaving;
    const negated = /^NOT IN$/i.test(node.op.text);
    const from = single ? node.start : action.from;
    const field = raw.slice(node.field.start, node.field.end);
    const written = single
      ? `${field} ${negated ? "!=" : "="} ${items[0]}`
      : `${action.lead}(${inner})`;
    // Only the rest of its own clause decides whether the list ends the filter.
    const rest = raw.slice(action.to, located.region.to);
    const last = done && !leaving && /^[\s)]*$/.test(rest);
    const tail = last ? ` ${rest.replace(/^[ \t]+/, "")}` : rest;
    const next = raw.slice(0, from) + written + tail + raw.slice(located.region.to);
    if (next === raw) return;
    const position = editor.getPosition();
    const user = position ? target.getOffsetAt(position) : next.length;
    let caret = from + written.length + (done ? (last ? 1 : 0) : -1);
    if (leaving) caret = user >= action.to ? user + next.length - raw.length : Math.min(user, from);
    setText(next, caret);
    const version = target.getVersionId();
    tickFocus = focus ? { ...focus, version } : null;
    // Values may take a second to load; until then a quick Tab or move out must still close this list.
    const span = { from: from + action.lead.length, to: from + written.length, lead: "" };
    openTicks = done
      ? null
      : { version, done: { name: "done", at: action.at, ...span, ticked: values } };
    // In a statement the list a click opened ends here; the SQL menus come back as the user types.
    const reopen = !done || (last && located.region.keyword === null);
    if (openNext && reopen) setTimeout(() => openList(false), 0);
  };

  const tick = (action: Extract<Action, { name: "tick" }>) => {
    if (lastKey === "Tab" || (action.again && lastKey !== "mouse"))
      return writeTicks(action, action.ticked, "", { done: true });
    const on = !action.ticked.includes(action.value);
    const values = on
      ? [...action.ticked, action.value]
      : action.ticked.filter((value) => value !== action.value);
    // With a search typed, the search stays and the highlight moves on to the next row.
    let focus = { value: action.value, again: on };
    if (action.search && on)
      focus = action.next
        ? { value: action.next, again: false }
        : { value: action.value, again: true };
    writeTicks(action, values, action.search, { done: false, focus });
  };

  /** Turns the condition at `at` into a tick list: = becomes IN, != becomes NOT IN, its values ticked. */
  const toTicks = (at: number) => {
    const target = model();
    const raw = text();
    const node = locate(raw, at)?.node;
    if (!target || node?.k !== "cond") return;
    const values = node.values.map((value) => value.text);
    const op = /^(!=|<>|NOT IN)$/i.test(node.op.text) ? "NOT IN" : "IN";
    const items = values.map((value) => formatValue(node.field.name, value));
    const field = raw.slice(node.field.start, node.field.end);
    const written = `${field} ${op} (${items.length ? `${items.join(", ")}, ` : ""})`;
    setText(
      raw.slice(0, node.start) + written + raw.slice(node.end),
      node.start + written.length - 1,
    );
    const last = values[values.length - 1];
    tickFocus = last ? { value: last, again: true, version: target.getVersionId() } : null;
    setTimeout(() => openList(false), 0);
  };

  const insideOpenList = (caret: number) =>
    !!openTicks && caret > openTicks.done.from && caret < openTicks.done.to;

  /** The caret left the brackets of the open tick list, so the list is written closed. */
  const leaveTicks = () => {
    const target = model();
    const position = editor.getPosition();
    const open = openTicks;
    if (!target || !position || !open || target.getVersionId() !== open.version) return;
    if (insideOpenList(target.getOffsetAt(position))) return;
    openTicks = null;
    writeTicks(open.done, open.done.ticked, "", { done: true, openNext: false, leaving: true });
  };

  /** A Tab pressed before the list shows again would type spaces into the brackets, so it closes them. */
  const tabClosesTicks = () => {
    const target = model();
    const position = editor.getPosition();
    const open = openTicks;
    if (!target || !position || !open || target.getVersionId() !== open.version) return false;
    if (listShown() || !insideOpenList(target.getOffsetAt(position))) return false;
    writeTicks(open.done, open.done.ticked, "", { done: true });
    return true;
  };

  /** Run, Ctrl/Cmd+Enter or leaving the editor: the open tick list is written closed and dangling ends go. */
  const finish = () => {
    const target = model();
    const open = openTicks;
    openTicks = null;
    if (!target) return;
    if (open && target.getVersionId() === open.version)
      writeTicks(open.done, open.done.ticked, "", { done: true, openNext: false });
    const raw = target.getValue();
    const cuts = regionsOf(raw).flatMap((region) => danglingEnds(treeOf(raw, region), raw));
    if (cuts.length)
      edit(() =>
        editor.executeEdits(
          "o2-filter-assist",
          cuts.map(([start, end]) => ({ range: rangeOf(target, start, end), text: "" })),
        ),
      );
    editor.trigger("o2", "hideSuggestWidget", {});
  };

  // ── Keys ──
  // Monaco's smart Enter passes over a row that types nothing, as a tick does, so a filter list in SQL takes Enter.
  let enterOn = false;
  const enterTakesRow = (on: boolean) => {
    if (on === enterOn || filterKeys()) return;
    enterOn = on;
    const sql = options.sqlKeyOptions().acceptSuggestionOnEnter as
      "on" | "smart" | "off" | undefined;
    editor.updateOptions({ acceptSuggestionOnEnter: on ? "on" : (sql ?? "on") });
  };

  // Filter lists open with their first row highlighted and Enter always takes it; a statement keeps the SQL keys.
  const sync = () => {
    const filter = filterKeys();
    contextKey.set(filter);
    enterOn = false;
    editor.updateOptions(
      filter
        ? { suggest: { selectionMode: "always" }, acceptSuggestionOnEnter: "on" }
        : options.sqlKeyOptions(),
    );
    paint();
  };

  const container = editor.getContainerDomNode();
  const onKeyDown = (event: KeyboardEvent) => {
    lastKey = event.key;
    const modified = event.shiftKey || event.ctrlKey || event.metaKey || event.altKey;
    if (event.key !== "Tab" || modified || !tabClosesTicks()) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onMouseDown = (event: MouseEvent) =>
    (lastKey = (event.target as Element | null)?.closest?.(".suggest-widget") ? "mouse" : "");
  container.addEventListener("keydown", onKeyDown, true);
  container.addEventListener("mousedown", onMouseDown, true);

  registerActionCommand(monaco);
  assists.set(editor.getId(), runAction);
  let wasStatement = statement();
  disposables.push(
    editor.onDidChangeModelContent(() => {
      if (statement() !== wasStatement) {
        wasStatement = !wasStatement;
        sync();
      } else paint();
    }),
    editor.onDidChangeCursorSelection(paint),
    editor.onDidChangeCursorPosition((event) => {
      if (!writing && openTicks) setTimeout(leaveTicks, 0);
      if (event.reason !== monaco.editor.CursorChangeReason.Explicit) return;
      if (event.source !== "mouse" && event.source !== "keyboard") return;
      setTimeout(() => enterPart(event.source), 0);
    }),
    // A second click on the same spot moves no caret, yet opens the list again.
    editor.onMouseUp((event) => {
      if (event.target.type === monaco.editor.MouseTargetType.CONTENT_TEXT)
        setTimeout(() => enterPart("mouse"), 0);
    }),
    editor.onDidFocusEditorText(paint),
    editor.onDidBlurEditorText(paint),
    // With no list open Enter runs the filter; a statement keeps Enter as a new line.
    editor.addAction({
      id: "o2.filterAssist.enterRuns",
      label: options.say("filterAssist.run"),
      keybindings: [monaco.KeyCode.Enter],
      precondition: `${FILTER_ASSIST_CONTEXT_KEY} && textInputFocus && !suggestWidgetVisible && !o2InValueQuote`,
      run: () => {
        finish();
        options.run();
      },
    }),
  );
  sync();

  return {
    provide,
    finish,
    sync,
    dispose: () => {
      assists.delete(editor.getId());
      container.removeEventListener("keydown", onKeyDown, true);
      container.removeEventListener("mousedown", onMouseDown, true);
      disposables.forEach((one) => one.dispose());
      collection.clear();
      contextKey.set(false);
      editor.updateOptions(EDITOR_HIGHLIGHTS);
      options.setListState({ entered: false, ticks: false });
    },
  };
}
