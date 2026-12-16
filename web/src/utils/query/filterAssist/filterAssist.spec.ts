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
    getContainerDomNode: () => document.createElement("div"),
    createContextKey: () => ({ set: vi.fn() }),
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
    moveTo: (offset: number) => {
      caret = positionAt(offset);
      cursor.fire({ reason: EXPLICIT, source: "keyboard" });
    },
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
      say: (key) => key,
      setListState: vi.fn(),
      sqlKeyOptions: () => ({}),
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

  it("turns word and selection highlights off for a filter and back on for a statement", () => {
    const fake = setup("level = 'error'");
    fake.assist.sync();
    expect(fake.editor.updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ occurrencesHighlight: "off", selectionHighlight: false }),
    );

    fake.moveTo(0);
    fake.type("SELECT * FROM logs WHERE ");
    expect(fake.editor.updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ occurrencesHighlight: "singleFile", selectionHighlight: true }),
    );
  });

  it("leaves a SQL statement to the editor's own menus and keys", () => {
    const sql = "SELECT * FROM logs WHERE level = 'error' AND";
    const fake = setup(sql);

    expect(fake.assist.provide(fake.model as any, fake.at(sql.length) as any, {})).toBeNull();
    fake.assist.finish();
    expect(fake.text()).toBe(sql);
  });
});
