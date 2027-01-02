// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";
import { mount, type VueWrapper } from "@vue/test-utils";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import useLogs from "@/composables/useLogs";
import { searchState } from "@/composables/useLogs/searchState";
import { collectActiveValues } from "../activeFilterValues";
import { addLogsCellFilter, readLogsActiveFilters } from "./logsValueFilters";
import { MISSING_VALUE_KEY } from "../valueFilterExpression";
import { removeFieldCondition } from "@/plugins/logs/filterUtils";

vi.mock("@/stores", async () => ({
  default: (await import("@/test/unit/helpers/store")).default,
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({
    currentRoute: { value: { name: "logs", query: {} } },
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

const parser = new Parser();
const parse = (sql: string) => parser.astify(sql) as { where?: unknown };

const Harness = defineComponent({
  template: "<div></div>",
  setup() {
    const { getFilterExpressionByFieldType } = useLogs(i18n.global.t);
    const { searchObj } = searchState();
    return { getFilterExpressionByFieldType, searchObj };
  },
});

describe("addLogsCellFilter", () => {
  let wrapper: VueWrapper<any>;
  const so = () => wrapper.vm.searchObj;

  // The condition the cell writes and how the search bar applies it.
  const cell = (field: string, value: unknown, action: "include" | "exclude") => {
    addLogsCellFilter(
      so(),
      parse,
      wrapper.vm.getFilterExpressionByFieldType,
      field,
      value as string,
      action,
    );
    const { addToFilter, addToFilterMode } = so().data.stream;
    so().data.stream.addToFilter = "";
    return { filter: addToFilter, mode: addToFilterMode };
  };

  beforeEach(() => {
    wrapper = mount(Harness, { global: { plugins: [store, i18n] } });
    so().meta.sqlMode = false;
    so().data.stream.selectedStream = ["logs"];
    so().data.stream.selectedStreamFields = [
      { name: "level", dataType: "Utf8" },
      { name: "status", dataType: "Utf8" },
      { name: "ok", dataType: "Boolean" },
      { name: "took", dataType: "Int64" },
    ];
    so().data.streamResults = {
      list: [
        {
          name: "logs",
          schema: [
            { name: "level", type: "Utf8" },
            { name: "status", type: "Utf8" },
            { name: "ok", type: "Boolean" },
            { name: "took", type: "Int64" },
          ],
        },
      ],
    };
  });

  afterEach(() => {
    so().data.query = "";
    so().data.stream.addToFilterMode = "replace";
    wrapper.unmount();
  });

  it("ORs a second Include on the same field, as the field list writes it", () => {
    so().data.query = "level = 'info'";
    expect(cell("level", "error", "include")).toEqual({
      filter: "(level = 'info' OR level = 'error')",
      mode: "replace",
    });
  });

  it("writes an empty cell as '' and a null cell as is null, with no picked value", () => {
    expect(cell("level", "", "include")).toEqual({ filter: "level = ''", mode: "append" });
    expect(cell("level", null, "exclude")).toEqual({
      filter: "level is not null",
      mode: "append",
    });
    expect(cell("level", "null", "include")).toEqual({ filter: "level = 'null'", mode: "append" });
  });

  it("writes a blank cell of a number field as is null", () => {
    so().data.query = "took = 5";
    expect(cell("took", "", "include").filter).toBe("(took = 5 OR took is null)");
  });

  it("merges a boolean cell", () => {
    so().data.query = "ok is true";
    expect(cell("ok", false, "include")).toEqual({
      filter: "(ok is true OR ok is false)",
      mode: "replace",
    });
  });

  it("ANDs the cell when the field's condition is under NOT", () => {
    so().data.query = "level = 'warn' AND NOT level = 'info'";
    expect(cell("level", "error", "include")).toEqual({
      filter: "level = 'error'",
      mode: "append",
    });
  });

  it("ANDs the cell when the field sits in an OR with another field", () => {
    so().data.query = "level = 'info' OR status = 'x'";
    expect(cell("level", "info", "exclude")).toEqual({
      filter: "(level != 'info' OR level is null)",
      mode: "append",
    });
  });

  it.each([
    ["level", "info", "(level != 'info' OR level is null)", "info"],
    ["level", "null", "(level != 'null' OR level is null)", "null"],
    ["took", 500, "(took != 500 OR took is null)", "500"],
    ["ok", true, "ok is not true", "true"],
  ])("excluding %s = %j keeps rows without the field and reads back as one pick", (...row) => {
    const [field, value, filter, key] = row;
    expect(cell(field, value, "exclude").filter).toBe(filter);
    so().data.query = filter;
    const active = readLogsActiveFilters(so(), parse);
    expect(active).toEqual({ include: {}, exclude: { [field]: [key] } });
    expect(removeFieldCondition(`${filter} AND status = 'x'`, field)).toBe("status = 'x'");
  });

  it("excludes a second value next to the first", () => {
    so().data.query = "(level != 'info' OR level is null)";
    const filter = "((level != 'info' OR level is null) AND (level != 'warn' OR level is null))";
    expect(cell("level", "warn", "exclude")).toEqual({ filter, mode: "replace" });
    so().data.query = filter;
    expect(readLogsActiveFilters(so(), parse).exclude).toEqual({ level: ["info", "warn"] });
  });

  it("swaps a filter that is only the field's unbracketed OR, but not an OR with another field", () => {
    so().data.query = "level = 'info' OR level = 'warn'";
    expect(cell("level", "error", "include").mode).toBe("replace");
    so().data.query = "level = 'info' OR level = 'warn' OR status = 'x'";
    expect(cell("level", "error", "include").mode).toBe("append");
    so().data.query = "(level = 'info' OR level = 'warn')";
    expect(cell("level", "error", "include").mode).toBe("replace");
  });

  it("ANDs the cell in SQL mode for an alias, a join or another table's qualifier", () => {
    so().meta.sqlMode = true;
    so().data.query = `SELECT * FROM "default" t WHERE t.level = 'info'`;
    expect(cell("level", "error", "include").mode).toBe("append");
    so().data.query = `SELECT * FROM "a" JOIN "b" ON "a".k="b".k WHERE "b".level = 'info'`;
    expect(cell("level", "error", "include").mode).toBe("append");
    so().data.query = `SELECT * FROM "logs" WHERE other.level = 'info'`;
    expect(cell("level", "error", "include").mode).toBe("append");
    so().data.query = `SELECT * FROM "logs" WHERE "logs".level = 'info'`;
    expect(cell("level", "error", "include").mode).toBe("replace");
  });

  it("leaves the field list's checkboxes showing the merged values", () => {
    // The query is the field's condition alone, so the swap leaves the cell's filter as the whole query.
    so().data.query = "level = 'info'";
    so().data.query = cell("level", "error", "include").filter;
    expect(readLogsActiveFilters(so(), parse).include).toEqual({ level: ["info", "error"] });
    so().data.query = cell("level", "info", "exclude").filter;
    const active = readLogsActiveFilters(so(), parse);
    expect(active.include).toEqual({ level: ["error"] });
    expect(active.exclude).toEqual({ level: ["info"] });
  });

  it("shows a null cell's pick apart from the field list's blank row", () => {
    so().data.query = "level is null";
    expect(readLogsActiveFilters(so(), parse).include).toEqual({ level: ["\u0000isnull"] });
    so().data.query = "(level is null OR level = '')";
    expect(readLogsActiveFilters(so(), parse).include).toEqual({ level: [MISSING_VALUE_KEY] });
  });
});

describe("collectActiveValues with exact blanks", () => {
  const where = (filter: string) => parse(`select * from s where ${filter}`).where;
  const text = () => "Utf8";

  it("reads null with '' as the blank row and each alone as its exact cell", () => {
    expect(collectActiveValues(where("(f is null or f = '')"), undefined, text).include).toEqual({
      f: [MISSING_VALUE_KEY],
    });
    expect(collectActiveValues(where("f is null"), undefined, text).include).toEqual({
      f: ["\u0000isnull"],
    });
    expect(collectActiveValues(where("f = ''"), undefined, text).include).toEqual({
      f: ["\u0000empty"],
    });
    expect(collectActiveValues(where("f is null"), undefined, () => "Int64").include).toEqual({
      f: [MISSING_VALUE_KEY],
    });
  });
});
