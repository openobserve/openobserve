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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import type { SqlErrorRange } from "@/utils/query/sqlDiagnostics";

const validateSql = vi.fn();
vi.mock("@/utils/query/sqlDiagnostics", () => ({
  validateSql: (...args: unknown[]) => validateSql(...args),
}));

import { useSqlEditorDiagnostics } from "./useSqlEditorDiagnostics";

const SERVER_RANGE: SqlErrorRange = {
  startLine: 1,
  endLine: 1,
  column: 1,
  endColumn: 5,
  error: "`body` is text, not a condition.",
};

function setup(text = "body and contains('a', 'b')") {
  const markers = ref<SqlErrorRange[]>([]);
  const editorText = ref(text);
  const editor = {
    addErrorDiagnostics: (ranges: SqlErrorRange[]) => {
      markers.value = ranges;
    },
    getValue: () => editorText.value,
  };
  const externalErrors = ref<SqlErrorRange[]>([]);
  const diag = useSqlEditorDiagnostics({
    queryEditorRef: ref(editor),
    sqlMode: ref(false),
    query: editorText,
    streamName: ref("default"),
    externalErrors,
  });
  return { diag, markers, editorText, externalErrors };
}

describe("useSqlEditorDiagnostics — markers from a run", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    validateSql.mockReset();
    validateSql.mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it("keep a server marker when the editor gains focus, as Fix the query does", async () => {
    const { diag, markers, externalErrors } = setup();
    externalErrors.value = [SERVER_RANGE];
    await nextTick();
    diag.onFocus();
    await nextTick();
    expect(markers.value).toEqual([SERVER_RANGE]);
    expect(externalErrors.value).toEqual([SERVER_RANGE]);
  });

  it("keep a server marker through a blur with no edit", async () => {
    const { diag, markers, externalErrors } = setup();
    externalErrors.value = [SERVER_RANGE];
    await nextTick();
    diag.onFocus();
    await diag.onBlur();
    await nextTick();
    expect(markers.value).toEqual([SERVER_RANGE]);
  });

  it("clear a server marker on the first edit", async () => {
    const { diag, markers, externalErrors, editorText } = setup();
    externalErrors.value = [SERVER_RANGE];
    await nextTick();
    diag.onFocus();
    editorText.value = "body = 'x'";
    diag.onQueryChange();
    vi.advanceTimersByTime(500);
    await nextTick();
    expect(markers.value).toEqual([]);
    expect(externalErrors.value).toEqual([]);
  });

  it("keep a server marker that arrives while the typing debounce is still pending", async () => {
    const { diag, markers, externalErrors } = setup();
    diag.onQueryChange();
    externalErrors.value = [SERVER_RANGE];
    await nextTick();
    vi.advanceTimersByTime(500);
    await nextTick();
    expect(markers.value).toEqual([SERVER_RANGE]);
  });

  it("still clear markers from blur validation when the editor gains focus", async () => {
    const blurRange = { ...SERVER_RANGE, error: "Missing operator" };
    validateSql.mockResolvedValue(blurRange);
    const { diag, markers } = setup("level 'x'");
    await diag.onBlur();
    await nextTick();
    expect(markers.value).toEqual([blurRange]);
    diag.onFocus();
    await nextTick();
    expect(markers.value).toEqual([]);
  });

  it("clear a server marker for a query the user replaced before the error arrived", async () => {
    const markers = ref<SqlErrorRange[]>([]);
    const editorText = ref("missing = 'x'");
    const committed = ref("missing = 'x'");
    const externalErrors = ref<SqlErrorRange[]>([]);
    const diag = useSqlEditorDiagnostics({
      queryEditorRef: ref({
        addErrorDiagnostics: (ranges: SqlErrorRange[]) => (markers.value = ranges),
        getValue: () => editorText.value,
      }),
      sqlMode: ref(false),
      query: committed,
      streamName: ref("default"),
      externalErrors,
    });
    editorText.value = "code = 200";
    externalErrors.value = [SERVER_RANGE];
    await nextTick();
    committed.value = "code = 200";
    diag.onQueryChange();
    vi.advanceTimersByTime(500);
    await nextTick();
    expect(markers.value).toEqual([]);
  });

  it("keep a server marker when the run committed the query without its trailing space", async () => {
    const markers = ref<SqlErrorRange[]>([]);
    const editorText = ref("missing = 1 ");
    const externalErrors = ref<SqlErrorRange[]>([]);
    const diag = useSqlEditorDiagnostics({
      queryEditorRef: ref({
        addErrorDiagnostics: (ranges: SqlErrorRange[]) => (markers.value = ranges),
        getValue: () => editorText.value,
      }),
      sqlMode: ref(false),
      query: ref("missing = 1"),
      streamName: ref("default"),
      externalErrors,
    });
    diag.onQueryChange();
    externalErrors.value = [SERVER_RANGE];
    await nextTick();
    vi.advanceTimersByTime(500);
    await nextTick();
    expect(markers.value).toEqual([SERVER_RANGE]);
  });

  it("keep a server marker that equals an earlier blur marker when the editor gains focus", async () => {
    validateSql.mockResolvedValue(SERVER_RANGE);
    const { diag, markers, externalErrors } = setup("level =");
    await diag.onBlur();
    await nextTick();
    diag.onFocus();
    await nextTick();
    externalErrors.value = [{ ...SERVER_RANGE }];
    await nextTick();
    diag.onFocus();
    await nextTick();
    expect(markers.value).toEqual([SERVER_RANGE]);
  });
});

describe("useSqlEditorDiagnostics — page checks in SQL mode", () => {
  const CHECK_RANGE: SqlErrorRange = {
    startLine: 1,
    endLine: 1,
    column: 3,
    endColumn: 6,
    error: "x",
  };

  function setupChecks(sqlMode: boolean, recheckOn = ref(0)) {
    const markers = ref<SqlErrorRange[]>([]);
    const text = ref(`SELECT * FROM "a" AND WHERE b = 1`);
    const sqlChecks = vi.fn().mockReturnValue([CHECK_RANGE]);
    const diag = useSqlEditorDiagnostics({
      queryEditorRef: ref({
        addErrorDiagnostics: (ranges: SqlErrorRange[]) => {
          markers.value = ranges;
        },
        getValue: () => text.value,
      }),
      sqlMode: ref(sqlMode),
      query: text,
      streamName: ref("a"),
      sqlChecks,
      recheckOn,
    });
    return { diag, markers, sqlChecks, text };
  }

  beforeEach(() => {
    validateSql.mockReset();
    validateSql.mockResolvedValue(null);
  });

  it("shows the page's checks on blur when the SQL parses", async () => {
    const { diag, markers, sqlChecks, text } = setupChecks(true);
    await diag.onBlur();
    expect(sqlChecks).toHaveBeenCalledWith(text.value);
    expect(markers.value).toEqual([CHECK_RANGE]);
  });

  it("shows only the syntax error when the SQL does not parse", async () => {
    const syntax: SqlErrorRange = { startLine: 1, endLine: 1, error: "syntax" };
    validateSql.mockResolvedValue(syntax);
    const { diag, markers } = setupChecks(true);
    await diag.onBlur();
    expect(markers.value).toEqual([syntax]);
  });

  it("re-runs the checks when the time range changes, so a stale JOIN warning goes", async () => {
    const range = ref(3 * 3600);
    const { diag, markers, sqlChecks } = setupChecks(true, range);
    await diag.onBlur();
    expect(markers.value).toEqual([CHECK_RANGE]);
    sqlChecks.mockReturnValue([]);
    range.value = 15 * 60;
    await flushPromises();
    expect(markers.value).toEqual([]);
  });

  it("drops an older check's result once a newer check has started", async () => {
    const range = ref(1);
    const { diag, markers, sqlChecks } = setupChecks(true, range);
    sqlChecks.mockReturnValue([]);
    let finishOld: (r: unknown) => void = () => {};
    validateSql.mockReturnValueOnce(new Promise((r) => (finishOld = r)));
    const old = diag.onBlur();
    range.value = 2;
    await flushPromises();
    finishOld({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 2,
      message: "stale",
    });
    await old;
    expect(markers.value).toEqual([]);
  });

  it("drops a check's result once the SQL was edited while it ran", async () => {
    const { diag, markers, text } = setupChecks(true);
    let finish: (r: unknown) => void = () => {};
    validateSql.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const pending = diag.onBlur();
    text.value = `SELECT * FROM "a"`;
    finish({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 2,
      message: "stale",
    });
    await pending;
    expect(markers.value).toEqual([]);
  });

  it("does not check on a time change in filter mode", async () => {
    const range = ref(1);
    const { sqlChecks } = setupChecks(false, range);
    range.value = 2;
    await flushPromises();
    expect(sqlChecks).not.toHaveBeenCalled();
    expect(validateSql).not.toHaveBeenCalled();
  });

  it("skips the checks in filter mode", async () => {
    const { diag, markers, sqlChecks } = setupChecks(false);
    await diag.onBlur();
    expect(sqlChecks).not.toHaveBeenCalled();
    expect(markers.value).toEqual([]);
  });
});
