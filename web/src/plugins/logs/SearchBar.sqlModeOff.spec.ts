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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

let wrapper: VueWrapper<any>;
let meta: any;
let data: any;

const update = (value: string) => wrapper.vm.updateQueryValue(value);

beforeEach(() => {
  wrapper = mount(SearchBar, {
    global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
  });
  meta = wrapper.vm.searchObj.meta;
  data = wrapper.vm.searchObj.data;
  // searchObj is a shared composable, so each test starts from a known mode.
  Object.assign(meta, {
    sqlMode: false,
    sqlModeManualTrigger: false,
    sqlModeEditTransition: false,
    logsVisualizeToggle: "logs",
    quickMode: false,
    pendingUrlQueryRestore: false,
  });
  wrapper.vm.searchObj.loadingStream = false;
  data.query = "";
  data.editorValue = "";
});

afterEach(() => {
  meta.sqlMode = false;
  meta.sqlModeEditTransition = false;
  meta.logsVisualizeToggle = "logs";
  wrapper?.unmount();
  vi.clearAllMocks();
});

describe("SearchBar.vue updateQueryValue: SQL mode auto-detection", () => {
  it("enables SQL mode for a SELECT query", () => {
    update("SELECT * FROM logs");

    expect(meta.sqlMode).toBe(true);
    expect(meta.sqlModeManualTrigger).toBe(true);
    expect(data.editorValue).toBe("SELECT * FROM logs");
  });

  it("enables SQL mode for a SELECT query with a WHERE clause", () => {
    update("SELECT field1, field2 FROM logs WHERE level = 'error'");

    expect(meta.sqlMode).toBe(true);
    expect(meta.sqlModeManualTrigger).toBe(true);
  });

  it("does not enable SQL mode for a non-SQL query", () => {
    update("filter logs by level");

    expect(meta.sqlMode).toBe(false);
    expect(data.editorValue).toBe("filter logs by level");
  });

  it("does not enable SQL mode for text that only mentions select", () => {
    update("search for select keyword");

    expect(meta.sqlMode).toBe(false);
  });

  it("leaves SQL mode off for an empty query", () => {
    update("");

    expect(data.editorValue).toBe("");
    expect(meta.sqlMode).toBe(false);
  });

  it("enables SQL mode in logs mode", () => {
    update('SELECT * FROM "test"');

    expect(meta.sqlMode).toBe(true);
  });

  it("does not enable SQL mode in build mode", () => {
    meta.logsVisualizeToggle = "build";

    update(
      'SELECT histogram(_timestamp) AS x_axis_1, count(_timestamp) AS y_axis_1 FROM "default"',
    );

    expect(meta.sqlMode).toBe(false);
  });

  it("does not set the manual trigger when SQL mode is already on", () => {
    meta.sqlMode = true;

    update('SELECT * FROM "test"');

    expect(meta.sqlModeManualTrigger).toBe(false);
  });

  it("does not enable SQL mode for a filter expression", () => {
    update("k8s_namespace_name = 'kube-system'");

    expect(meta.sqlMode).toBe(false);
  });

  it("enables SQL mode in visualize mode", () => {
    meta.logsVisualizeToggle = "visualize";

    update('SELECT * FROM "test"');

    expect(meta.sqlMode).toBe(true);
  });
});

describe("SearchBar.vue updateQueryValue: SQL mode to filter transition", () => {
  it.each(["match_all('error')", "level = 'error'", "duration > 5", "  match_all('timeout')"])(
    "turns SQL mode off and keeps the filter text for %j",
    (value) => {
      meta.sqlMode = true;

      update(value);

      expect(meta.sqlMode).toBe(false);
      expect(meta.sqlModeEditTransition).toBe(true);
      expect(data.editorValue).toBe(value);
    },
  );

  it.each(["", "   "])("turns SQL mode off without a transition for %j", (value) => {
    meta.sqlMode = true;

    update(value);

    expect(meta.sqlMode).toBe(false);
    expect(meta.sqlModeEditTransition).toBe(false);
  });

  it("does not set the transition when SQL mode is already off", () => {
    update("match_all('error')");

    expect(meta.sqlModeEditTransition).toBe(false);
    expect(meta.sqlMode).toBe(false);
  });

  it.each([
    "SELECT * FROM otel_demo WHERE level = 'error'",
    "WITH cte AS (SELECT * FROM logs) SELECT * FROM cte",
    "select * from otel_demo",
    "Select * From otel_demo",
  ])("keeps SQL mode on for the statement %j", (value) => {
    meta.sqlMode = true;

    update(value);

    expect(meta.sqlMode).toBe(true);
    expect(meta.sqlModeEditTransition).toBe(false);
  });

  it("re-enables SQL mode when a new SQL query is typed after a transition", () => {
    meta.sqlMode = true;
    update("match_all('error')");
    expect(meta.sqlMode).toBe(false);
    meta.sqlModeEditTransition = false;

    update("SELECT * FROM logs WHERE level = 'error'");

    expect(meta.sqlMode).toBe(true);
    expect(meta.sqlModeManualTrigger).toBe(true);
  });

  it("turns SQL mode on for a query, then off when its SELECT prefix is removed", () => {
    update("select * from otel_demo where match_all('error')");
    expect(meta.sqlMode).toBe(true);

    update("match_all('error')");

    expect(meta.sqlMode).toBe(false);
    expect(meta.sqlModeEditTransition).toBe(true);
    expect(data.editorValue).toBe("match_all('error')");
  });
});

describe("SearchBar.vue updateQueryValue: statements inside leading brackets", () => {
  it.each(["(", "((", "( SEL", '( SELECT * FROM "default" )', '(SELECT * FROM "default") U'])(
    "keeps SQL mode on for %j",
    (value) => {
      meta.sqlMode = true;

      update(value);

      expect(meta.sqlMode).toBe(true);
      expect(meta.sqlModeEditTransition).toBe(false);
    },
  );

  it("turns SQL mode off for a bracketed filter", () => {
    meta.sqlMode = true;

    update("(level = 'error')");

    expect(meta.sqlMode).toBe(false);
    expect(meta.sqlModeEditTransition).toBe(true);
  });
});
