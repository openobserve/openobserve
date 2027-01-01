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

import { afterEach, describe, expect, it, vi } from "vitest";
import { createFilterAssist, type FilterAssist } from "./filterAssist";
import { startsStatement, type FilterField } from "./readFilter";

const FIELDS: FilterField[] = [
  { name: "level", type: "string" },
  { name: "method", type: "string" },
  { name: "region", type: "string" },
  { name: "zone", type: "string" },
];
const VALUES: Record<string, string[]> = {
  level: ["debug", "error"],
  method: ["DELETE", "GET", "POST"],
  region: ["ap-south-1", "eu-west-1"],
};

class Range {
  constructor(
    public startLineNumber: number,
    public startColumn: number,
    public endLineNumber: number,
    public endColumn: number,
  ) {}
}

const EXPLICIT = 3;
const monaco = {
  Range,
  KeyCode: { Enter: 3 },
  editor: {
    addCommand: vi.fn(),
    TrackedRangeStickiness: { NeverGrowsWhenTypingAtEdges: 1 },
    CursorChangeReason: { Explicit: EXPLICIT },
    MouseTargetType: { CONTENT_TEXT: 6 },
  },
  languages: {
    CompletionItemKind: {
      Field: 3,
      Operator: 11,
      Value: 13,
      Keyword: 17,
      Function: 1,
      Reference: 21,
      Constant: 14,
      EnumMember: 16,
      Issue: 23,
    },
    CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
    CompletionTriggerKind: { Invoke: 0, TriggerCharacter: 1, TriggerForIncompleteCompletions: 2 },
  },
};

const hub = () => {
  const fns = new Set<(event: any) => void>();
  return {
    on: (fn: (event: any) => void) => {
      fns.add(fn);
      return { dispose: () => fns.delete(fn) };
    },
    fire: (event: any = {}) => fns.forEach((fn) => fn(event)),
  };
};

// A single-model editor over a plain string, enough for the assist's edits and caret moves.
function fakeEditor(initial: string) {
  let text = initial;
  let version = 1;
  const offsetAt = (p: { lineNumber: number; column: number }) =>
    text
      .split("\n")
      .slice(0, p.lineNumber - 1)
      .reduce((sum, line) => sum + line.length + 1, 0) +
    p.column -
    1;
  const positionAt = (offset: number) => {
    const lines = text.slice(0, offset).split("\n");
    return { lineNumber: lines.length, column: lines[lines.length - 1].length + 1 };
  };
  let caret = positionAt(text.length);
  // The selected span as offsets; empty while nothing is selected.
  let selected: [number, number] = [text.length, text.length];
  const content = hub();
  const cursor = hub();
  const selection = hub();
  const decorations = { set: vi.fn(), clear: vi.fn() };
  const filterKeys = { set: vi.fn() };
  const container = document.createElement("div");
  const selectionOf = ([from, to]: [number, number]) => ({
    isEmpty: () => from === to,
    getPosition: () => caret,
    getStartPosition: () => positionAt(from),
    getEndPosition: () => positionAt(to),
  });
  const model = {
    getValue: () => text,
    getVersionId: () => version,
    getOffsetAt: offsetAt,
    getPositionAt: positionAt,
    getFullModelRange: () => {
      const end = positionAt(text.length);
      return new Range(1, 1, end.lineNumber, end.column);
    },
  };
  const replace = (start: number, end: number, insert: string) => {
    text = text.slice(0, start) + insert + text.slice(end);
    version += 1;
    content.fire();
  };
  const editor = {
    getId: () => "filter-assist-spec",
    getModel: () => model,
    getPosition: () => caret,
    setPosition: (position: { lineNumber: number; column: number }) => {
      caret = position;
      selected = [offsetAt(caret), offsetAt(caret)];
      cursor.fire({ reason: 0, source: "api" });
    },
    getSelection: () => selectionOf(selected),
    getSelections: () => [selectionOf(selected)],
    hasTextFocus: () => true,
    getDomNode: () => null,
    getContainerDomNode: () => container,
    createContextKey: () => filterKeys,
    createDecorationsCollection: () => decorations,
    executeEdits: (_source: string, edits: { range: Range; text: string }[]) => {
      const spans = edits.map(({ range, text: insert }) => ({
        start: offsetAt({ lineNumber: range.startLineNumber, column: range.startColumn }),
        end: offsetAt({ lineNumber: range.endLineNumber, column: range.endColumn }),
        insert,
      }));
      spans.sort((a, b) => b.start - a.start).forEach((s) => replace(s.start, s.end, s.insert));
      return true;
    },
    pushUndoStop: vi.fn(),
    trigger: vi.fn(),
    updateOptions: vi.fn(),
    focus: vi.fn(),
    onDidChangeModelContent: content.on,
    onDidChangeCursorPosition: cursor.on,
    onDidChangeCursorSelection: selection.on,
    onMouseUp: hub().on,
    onDidFocusEditorText: hub().on,
    onDidBlurEditorText: hub().on,
    addAction: vi.fn(() => ({ dispose: vi.fn() })),
  };
  return {
    editor,
    model,
    text: () => text,
    caret: () => offsetAt(caret),
    at: positionAt,
    /** Whether Enter runs the filter and lists open highlighted, as last set. */
    filterKeys: () => filterKeys.set.mock.calls.at(-1)?.[0],
    /** The chip backgrounds last painted, as [start, end] offsets. */
    chips: () =>
      (decorations.set.mock.calls.at(-1)?.[0] ?? [])
        .filter((one: any) => one.options.className?.includes("o2-fa-chip"))
        .map((one: any) => [
          offsetAt({ lineNumber: one.range.startLineNumber, column: one.range.startColumn }),
          offsetAt({ lineNumber: one.range.endLineNumber, column: one.range.endColumn }),
        ]),
    /** The user selects the text between two offsets, as Shift+arrows or Cmd+A do. */
    select: (from: number, to: number) => {
      selected = [from, to];
      caret = positionAt(to);
      selection.fire();
    },
    /** The user moves the caret with a key or a click. */
    moveTo: (offset: number, source = "keyboard") => {
      caret = positionAt(offset);
      cursor.fire({ reason: EXPLICIT, source });
    },
    /** The user presses a key; true when the assist took it before Monaco could. */
    press: (key: string, modifiers: KeyboardEventInit = {}) =>
      !container.dispatchEvent(
        new KeyboardEvent("keydown", { key, cancelable: true, ...modifiers }),
      ),
    /** The user types at the caret. */
    type: (insert: string) => {
      const at = offsetAt(caret);
      replace(at, at, insert);
      caret = positionAt(at + insert.length);
      cursor.fire({ reason: 0, source: "keyboard" });
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createFilterAssist — tidying the filter before it runs", () => {
  let assist: FilterAssist | null = null;

  afterEach(() => {
    assist?.dispose();
    assist = null;
  });

  const setup = (
    initial: string,
    recents: unknown[] = [],
    lookup: (field: string) => Promise<string[]> = async (field) => VALUES[field] ?? [],
    filterMode = true,
  ) => {
    const fake = fakeEditor(initial);
    const run = vi.fn();
    const hint = vi.fn();
    assist = createFilterAssist({
      monaco: monaco as any,
      editor: fake.editor as any,
      fields: () => FIELDS,
      resolveValues: () => lookup,
      fullTextSearch: () => true,
      isStatement: startsStatement,
      filterMode: () => filterMode,
      say: (key) => key,
      setListState: vi.fn(),
      sqlKeyOptions: () => ({ acceptSuggestionOnEnter: "smart" }),
      recents: () => recents,
      hint,
      emptyValues: (field) => `no values for ${field}`,
      run,
    });
    return { ...fake, run, hint, assist };
  };

  /** Opens the tick list the way Monaco does, with the caret before the closing bracket. */
  const openTicks = async (fake: ReturnType<typeof setup>) => {
    const caret = fake.text().lastIndexOf(")");
    fake.moveTo(caret);
    await settle();
    const list = await fake.assist.provide(fake.model as any, fake.at(caret) as any, {});
    expect(list?.suggestions.length).toBeGreaterThan(0);
  };

  it("closes the tick list without its trailing comma once the caret leaves it", async () => {
    const fake = setup("method IN ('GET', 'POST', 'DELETE', )");
    await openTicks(fake);

    fake.moveTo(fake.text().length);
    await settle();

    expect(fake.text()).toBe("method IN ('GET', 'POST', 'DELETE')");
    expect(fake.caret()).toBe(fake.text().length);
  });

  /** Ticks a value and stops there: Monaco has not asked for the next list yet. */
  const tickOnly = async (fake: ReturnType<typeof setup>, value: string) => {
    const caret = fake.text().lastIndexOf(")");
    fake.moveTo(caret);
    await settle();
    const list = await fake.assist.provide(fake.model as any, fake.at(caret) as any, {});
    const row = list?.suggestions.find((one: any) => one.label.label === value);
    const command = monaco.editor.addCommand.mock.calls[0][0];
    command.run(null, ...row.command.arguments);
    await settle();
  };

  it("closes the list when the caret leaves it before the ticked list is shown again", async () => {
    const fake = setup("method IN ('GET', )");
    await tickOnly(fake, "POST");
    expect(fake.text()).toBe("method IN ('GET', 'POST', )");

    fake.moveTo(fake.text().length);
    await settle();

    expect(fake.text()).toBe("method IN ('GET', 'POST')");
  });

  it("closes the list when the next list opens at the caret's new place first", async () => {
    const fake = setup("method IN ('GET', )");
    await tickOnly(fake, "POST");

    fake.moveTo(fake.text().length);
    const opened = fake.assist.provide(fake.model as any, fake.editor.getPosition() as any, {});
    await settle();
    await opened;

    expect(fake.text()).toBe("method IN ('GET', 'POST')");
  });

  it("closes the list on a Tab pressed before the ticked list is shown again", async () => {
    const fake = setup("method IN ('GET', )");
    await tickOnly(fake, "POST");

    expect(fake.press("Tab")).toBe(true);

    expect(fake.text()).toBe("method IN ('GET', 'POST') ");
  });

  it("leaves Shift+Tab, and a Tab outside a tick list, to the editor", async () => {
    const fake = setup("method IN ('GET', )");
    await tickOnly(fake, "POST");
    expect(fake.press("Tab", { shiftKey: true })).toBe(false);

    fake.moveTo(fake.text().length);
    await settle();

    expect(fake.press("Tab")).toBe(false);
    expect(fake.text()).toBe("method IN ('GET', 'POST')");
  });

  it("drops the AND typed after a list when the filter is finished", async () => {
    const fake = setup("method IN ('GET', 'POST', 'DELETE', )");
    await openTicks(fake);
    fake.moveTo(fake.text().length);
    await settle();
    fake.type(" AND");

    fake.assist.finish();

    expect(fake.text()).toBe("method IN ('GET', 'POST', 'DELETE')");
  });

  it("writes a still-open tick list closed on finish", async () => {
    const fake = setup("region IN ('ap-south-1', 'eu-west-1', )");
    await openTicks(fake);

    fake.assist.finish();

    expect(fake.text().trimEnd()).toBe("region IN ('ap-south-1', 'eu-west-1')");
  });

  it("drops a dangling AND or NOT on finish", () => {
    const fake = setup("level = 'error' AND NOT");
    fake.assist.finish();
    expect(fake.text()).toBe("level = 'error'");
  });

  it("runs the tidied filter from the Enter action", () => {
    const fake = setup("level = 'error' AND ");
    const enter = fake.editor.addAction.mock.calls
      .map((call: any[]) => call[0])
      .find((action: any) => action.id === "o2.filterAssist.enterRuns");

    enter.run();

    expect(fake.text().trimEnd()).toBe("level = 'error'");
    expect(fake.run).toHaveBeenCalledTimes(1);
  });

  it("lists the recent searches after the filter rows, but not in a tick list", async () => {
    const recent = { label: { label: "level = 'error'" } };
    const fake = setup("lev", [recent]);
    const list = await fake.assist.provide(fake.model as any, fake.at(3) as any, {});
    expect(list?.suggestions[0].label.label).toBe("level");
    expect(list?.suggestions.at(-1)).toBe(recent);

    const ticks = setup("method IN ('GET', )", [recent]);
    await openTicks(ticks);
    const tickList = await ticks.assist.provide(
      ticks.model as any,
      ticks.at(ticks.text().lastIndexOf(")")) as any,
      {},
    );
    expect(tickList?.suggestions).not.toContain(recent);
  });

  it("drops the chip under a selection, so the selection shows over it", () => {
    const fake = setup("level = 'error' AND method = 'GET'");
    fake.assist.sync();
    expect(fake.chips()).toEqual([
      [0, 15],
      [20, 34],
    ]);

    fake.select(9, 12);
    expect(fake.chips()).toEqual([[20, 34]]);

    fake.select(0, fake.text().length);
    expect(fake.chips()).toEqual([]);
  });

  it("names the searched window when a value lookup finds nothing, and says nothing when it fails", async () => {
    const empty = setup("zone = ");
    await empty.assist.provide(empty.model as any, empty.at(7) as any, {});
    expect(empty.hint).toHaveBeenCalledWith("no values for zone");

    const failed = setup("zone = ", [], () => Promise.reject(new Error("down")));
    await failed.assist.provide(failed.model as any, failed.at(7) as any, {});
    expect(failed.hint).not.toHaveBeenCalled();
  });

  it("adds no hint to a clicked list left empty, where Monaco already says there are no suggestions", async () => {
    const fake = setup("zone = 'eu'", [], async () => []);
    fake.moveTo(9, "mouse");
    await settle();
    const list = await fake.assist.provide(fake.model as any, fake.at(9) as any, {});
    expect(list?.suggestions).toEqual([]);
    expect(fake.hint).not.toHaveBeenCalledWith("no values for zone");
  });

  it("keeps the hint when typing narrows a list Monaco opened by itself, which it hides once empty", async () => {
    const fake = setup("zone = ", [], async () => []);
    await fake.assist.provide(fake.model as any, fake.at(7) as any, {});
    fake.hint.mockClear();
    await fake.assist.provide(
      fake.model as any,
      fake.at(7) as any,
      {},
      { triggerKind: monaco.languages.CompletionTriggerKind.TriggerForIncompleteCompletions },
    );
    expect(fake.hint).toHaveBeenCalledWith("no values for zone");
  });

  it("turns word and selection highlights off while chips are drawn and back on when none are", () => {
    const fake = setup("level = 'error'");
    fake.assist.sync();
    expect(fake.editor.updateOptions).toHaveBeenCalledWith({
      occurrencesHighlight: "off",
      selectionHighlight: false,
    });

    fake.editor.executeEdits("spec", [
      { range: fake.model.getFullModelRange(), text: "SELECT * FROM logs" },
    ]);
    expect(fake.editor.updateOptions).toHaveBeenLastCalledWith({
      occurrencesHighlight: "singleFile",
      selectionHighlight: true,
    });
  });
});

describe("createFilterAssist — the WHERE clause of a SQL statement", () => {
  let assist: FilterAssist | null = null;

  afterEach(() => {
    assist?.dispose();
    assist = null;
  });

  // SQL mode: the editor holds a statement and only its WHERE clause is assisted.
  const setup = (initial: string, filterMode = false) => {
    const fake = fakeEditor(initial);
    assist = createFilterAssist({
      monaco: monaco as any,
      editor: fake.editor as any,
      fields: () => FIELDS,
      resolveValues: () => async (field: string) => VALUES[field] ?? [],
      fullTextSearch: () => true,
      isStatement: startsStatement,
      filterMode: () => filterMode,
      say: (key) => key,
      setListState: vi.fn(),
      sqlKeyOptions: () => ({ acceptSuggestionOnEnter: "smart" }),
      recents: () => [],
      hint: vi.fn(),
      emptyValues: (field) => `no values for ${field}`,
      run: vi.fn(),
    });
    return { ...fake, assist };
  };
  const labels = async (fake: ReturnType<typeof setup>, caret: number) => {
    const list = await fake.assist.provide(fake.model as any, fake.at(caret) as any, {});
    return list ? list.suggestions.map((item: any) => item.label.label) : null;
  };
  /** Clicks into the part at `caret` and picks the list row with that label. */
  const pick = async (fake: ReturnType<typeof setup>, caret: number, label: string) => {
    fake.moveTo(caret, "mouse");
    await settle();
    const list = await fake.assist.provide(fake.model as any, fake.at(caret) as any, {});
    const row = list?.suggestions.find((item: any) => item.label.label === label);
    const command = monaco.editor.addCommand.mock.calls[0][0] as any;
    command.run(null, ...row.command.arguments);
    await settle();
  };

  it("draws chips only inside the WHERE clause", () => {
    const sql = "SELECT level FROM logs WHERE level = 'error' AND method = 'GET' ORDER BY level";
    const fake = setup(sql);
    fake.assist.sync();
    const first = sql.indexOf("level =");
    const second = sql.indexOf("method");
    expect(fake.chips()).toEqual([
      [first, first + "level = 'error'".length],
      [second, second + "method = 'GET'".length],
    ]);
  });

  it("leaves typing and arrow keys to the SQL menus, and opens a clicked part's list", async () => {
    const sql = "SELECT * FROM logs WHERE method = 'GET' LIMIT 10";
    const fake = setup(sql);
    const value = sql.indexOf("'GET'") + 2;
    expect(await labels(fake, sql.length)).toBeNull();
    expect(await labels(fake, value)).toBeNull();

    fake.moveTo(value);
    await settle();
    expect(fake.editor.trigger).not.toHaveBeenCalledWith("o2", "editor.action.triggerSuggest", {});

    fake.moveTo(value, "mouse");
    await settle();
    expect(fake.editor.trigger).toHaveBeenCalledWith("o2", "editor.action.triggerSuggest", {});
    expect((await labels(fake, value))?.[0]).toBe("GET");
  });

  it("keeps the clicked list while typing refines it, and gives other typing to the SQL menus", async () => {
    const sql = "SELECT * FROM logs WHERE lev = 'x'";
    const fake = setup(sql);
    const end = sql.indexOf(" = ");
    fake.moveTo(end, "mouse");
    await settle();
    expect(await labels(fake, end)).toContain("level");

    fake.type("e");
    const refine = {
      triggerKind: monaco.languages.CompletionTriggerKind.TriggerForIncompleteCompletions,
    };
    const refined = await fake.assist.provide(
      fake.model as any,
      fake.at(end + 1) as any,
      {},
      refine,
    );
    expect(refined?.suggestions[0].label.label).toBe("level");
    expect(await labels(fake, end + 1)).toBeNull();
  });

  it("gives Enter to a filter list and back to the SQL keys after it", async () => {
    const sql = "SELECT * FROM logs WHERE method = 'GET'";
    const fake = setup(sql);
    fake.moveTo(sql.indexOf("method") + 1, "mouse");
    await settle();
    await labels(fake, sql.indexOf("method") + 1);
    expect(fake.editor.updateOptions).toHaveBeenLastCalledWith({ acceptSuggestionOnEnter: "on" });

    await labels(fake, 9);
    expect(fake.editor.updateOptions).toHaveBeenLastCalledWith({
      acceptSuggestionOnEnter: "smart",
    });
    expect(fake.filterKeys()).toBe(false);
  });

  it("leaves text that is not a statement alone in SQL mode", async () => {
    const fake = setup("level = 'error'");
    fake.assist.sync();
    expect(fake.chips()).toEqual([]);
    expect(await labels(fake, 3)).toBeNull();
  });

  it("drops a dangling AND before the next clause and keeps the clause", () => {
    const fake = setup("SELECT * FROM logs WHERE level = 'error' AND\nORDER BY level");
    fake.assist.finish();
    expect(fake.text()).toBe("SELECT * FROM logs WHERE level = 'error'\nORDER BY level");
  });

  it("closes a tick list that ends the WHERE clause and keeps what follows it", async () => {
    const fake = setup("SELECT * FROM logs WHERE method IN ('GET', 'POST', ) LIMIT 10");
    const caret = fake.text().lastIndexOf(")");
    fake.moveTo(caret, "mouse");
    await settle();
    await fake.assist.provide(fake.model as any, fake.at(caret) as any, {});

    fake.assist.finish();

    expect(fake.text()).toBe("SELECT * FROM logs WHERE method IN ('GET', 'POST') LIMIT 10");
  });

  it("opens no further list once a clicked tick list is done", async () => {
    const sql = "SELECT * FROM logs WHERE method IN ('GET', 'POST', ) LIMIT 10";
    const fake = setup(sql);
    await pick(fake, sql.indexOf("'GET'") + 1, "filterAssist.done");
    await settle();

    expect(fake.text()).toBe("SELECT * FROM logs WHERE method IN ('GET', 'POST') LIMIT 10");
    expect(fake.editor.trigger).toHaveBeenCalledTimes(1);
  });

  it("removes a condition without touching the statement's line breaks", async () => {
    const sql = "SELECT *\nFROM logs\nWHERE level = 'error'\n  AND method = 'GET'\nORDER BY level";
    const fake = setup(sql);
    await pick(fake, sql.indexOf("method") + 1, "filterAssist.remove");

    expect(fake.text()).toBe("SELECT *\nFROM logs\nWHERE level = 'error'\nORDER BY level");
  });

  it("takes the WHERE keyword out with the last condition", async () => {
    const sql = "SELECT * FROM logs WHERE level = 'error' ORDER BY level";
    const fake = setup(sql);
    await pick(fake, sql.indexOf("level =") + 1, "filterAssist.remove");

    expect(fake.text()).toBe("SELECT * FROM logs ORDER BY level");
  });

  it("assists the WHERE clause of a statement typed in filter mode, with the SQL keys", () => {
    const fake = setup("SELECT * FROM logs WHERE level = 'error'", true);
    fake.assist.sync();
    expect(fake.chips()).toHaveLength(1);
    expect(fake.filterKeys()).toBe(false);
  });
});
