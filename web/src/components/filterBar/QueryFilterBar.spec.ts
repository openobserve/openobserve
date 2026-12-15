// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { createStore } from "vuex";
import QueryFilterBar from "./QueryFilterBar.vue";
import { isNumberOrVariable, useFilterBarEditor } from "./useFilterBarEditor";
import { FILTER_PROFILES } from "./filterProfiles";
import { raw, type TranslateFn } from "@/types/i18n";
import {
  emptyFilterGroup,
  filterTreeToSql,
  type FilterField,
  type FilterGroup,
} from "@/utils/query/filterBar";
import { parseSqlFilter } from "@/utils/query/filterBarParser";

const fields: FilterField[] = [
  { name: "level", type: "string" },
  { name: "status", type: "number" },
  { name: "ok", type: "boolean" },
];

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
});

function mountBar(props: Record<string, unknown> = {}) {
  const state = { tree: (props.modelValue as FilterGroup) ?? emptyFilterGroup() };
  wrapper = mount(QueryFilterBar, {
    attachTo: document.body,
    props: {
      modelValue: state.tree,
      fields,
      loadValues: vi.fn(async () => ["error", "warn", "info"]),
      "onUpdate:modelValue": async (next: FilterGroup) => {
        state.tree = next;
        await wrapper!.setProps({ modelValue: next });
      },
      ...props,
    },
  });
  return state;
}

const sql = (state: { tree: FilterGroup }, list = fields) => filterTreeToSql(state.tree, list);
const input = () =>
  document.body.querySelector<HTMLInputElement>('[data-test="query-filter-bar-search"]') ??
  document.body.querySelector<HTMLInputElement>('[data-test="query-filter-bar-input"]');
const rows = () =>
  Array.from(document.body.querySelectorAll('[data-test^="query-filter-bar-suggest-item-"]'));
const rowKeys = () =>
  rows().map((row) => row.getAttribute("data-test")!.replace("query-filter-bar-suggest-item-", ""));
const segment = (field: string, part: string) =>
  wrapper!.find(`[data-test="query-filter-bar-chip-${field}-${part}"]`);

async function type(text: string) {
  const field = input()!;
  field.value = text;
  field.dispatchEvent(new Event("input"));
  await flushPromises();
}

async function press(key: string, init: KeyboardEventInit = {}) {
  input()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  await flushPromises();
  await nextTick();
}

async function openBar() {
  await wrapper!.find('[data-test="query-filter-bar-input"]').trigger("click");
  await flushPromises();
}

async function clickRow(key: string) {
  rows()
    .find((row) => row.getAttribute("data-test")!.endsWith(`-item-${key}`))!
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await flushPromises();
}

async function editPart(field: string, part: string) {
  await segment(field, part).trigger("click");
  await flushPromises();
}

describe("QueryFilterBar", () => {
  it("opens the field list when the caret is clicked", async () => {
    mountBar();
    await openBar();
    expect(input()).not.toBeNull();
    expect(rowKeys()).toEqual(["level", "status", "ok", "\u0000group"]);
    await type("sta");
    expect(rowKeys()).toEqual(["status"]);
  });

  it("keeps the list open and the caret focused when the press lands on a group's box", async () => {
    mountBar({
      modelValue: parseSqlFilter("status >= 500 AND (level = 'error' OR level = 'warn')")!,
    });
    await openBar();
    const groupBox = wrapper!.find('[data-test="query-filter-bar-group-1"]').element;
    const press = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    groupBox.dispatchEvent(press);
    await flushPromises();
    expect(press.defaultPrevented).toBe(true);
    expect(document.activeElement?.getAttribute("data-test")).toBe("query-filter-bar-input");
    expect(rows().length).toBeGreaterThan(0);
  });

  it("builds a chip with the keyboard: field, operator, value, then reopens the field list", async () => {
    const state = mountBar();
    await openBar();
    await type("lev");
    await press("Enter");
    expect(rowKeys()[0]).toBe("eq");
    await press("Enter");
    await vi.waitFor(() => expect(rowKeys()).toContain("error"));
    await press("Enter");
    expect(sql(state)).toBe("level = 'error'");
    expect(segment("level", "field").text()).toBe("level");
    expect(segment("level", "operator").text()).toBe("=");
    expect(segment("level", "value").text()).toBe("error");
    expect(rowKeys()).toContain("status");
  });

  it("opens the picker when the user types at the caret", async () => {
    mountBar();
    await type("s");
    expect(rowKeys()).toEqual(["status"]);
    expect(document.body.querySelector('[data-test="query-filter-bar-search"]')).toBeNull();
  });

  describe("open on typing", () => {
    it("a click only places the caret; typing or ArrowDown opens the list", async () => {
      mountBar({ openOnType: true });
      await openBar();
      expect(rows()).toEqual([]);
      await press("ArrowDown");
      expect(rowKeys()).toContain("level");
      await press("Escape");
      expect(rows()).toEqual([]);
      await type("sta");
      expect(rowKeys()).toEqual(["status"]);
    });

    it("the exposed activate focuses without opening", async () => {
      mountBar({ openOnType: true });
      (wrapper!.vm as unknown as { activate: () => void }).activate();
      await flushPromises();
      expect(document.activeElement).toBe(input());
      expect(rows()).toEqual([]);
    });
  });

  describe("search functions filled with the typed word", () => {
    const FN = "\u0000fn:";
    const START = "\u0000fn-start:";

    it("lists match_all and the field search functions under Functions, after the fields", async () => {
      mountBar({ searchFunctions: true, freeText: true });
      await openBar();
      await type("lev");
      expect(rowKeys()).toEqual([
        "level",
        "\u0000free-text",
        `${FN}contains`,
        `${FN}contains_ci`,
        `${FN}regex`,
        `${FN}not_regex`,
      ]);
      expect(rows()[1].textContent).toContain("match_all('lev')");
      expect(rows()[2].textContent).toContain("str_match(…, 'lev')");
      const heading = document.body.querySelector('[data-test="query-filter-bar-suggest-section"]');
      expect(heading?.textContent).toContain("Functions");
    });

    it("leaves match_all out without full-text search, and offers nothing extra when off", async () => {
      mountBar({ searchFunctions: true, freeText: false });
      await openBar();
      await type("err");
      expect(rowKeys()).toEqual([
        `${FN}contains`,
        `${FN}contains_ci`,
        `${FN}regex`,
        `${FN}not_regex`,
      ]);
      wrapper!.unmount();
      mountBar({ freeText: true });
      await openBar();
      await type("err");
      expect(rowKeys()).toEqual(["\u0000free-text"]);
    });

    it("asks for a text field next, then adds the condition with the word as its value", async () => {
      const state = mountBar({ searchFunctions: true });
      await openBar();
      await type("err");
      await clickRow(`${FN}contains`);
      expect(rowKeys()).toEqual(["level"]);
      expect(wrapper!.find('[data-test="query-filter-bar-draft"]').text()).toContain("err");
      await clickRow("level");
      expect(sql(state)).toBe("str_match(level, 'err')");
    });

    it("a word that starts a function's name offers that function empty, not filled with the word", async () => {
      mountBar({ searchFunctions: true, freeText: true });
      await openBar();
      await type("mat");
      expect(rowKeys()).toEqual([`${START}match_all`]);
      expect(rows()[0].textContent).toContain("match_all(…)");
      expect(rows()[0].textContent).not.toContain("'mat'");
      await type("re_n");
      expect(rowKeys()).toEqual([`${START}not_regex`]);
      await type("str");
      expect(rowKeys()).toEqual([`${START}contains`, `${START}contains_ci`]);
    });

    it("match_all picked by name asks for the text to search", async () => {
      const state = mountBar({ searchFunctions: true, freeText: true });
      await openBar();
      await type("mat");
      await clickRow(`${START}match_all`);
      expect(wrapper!.find('[data-test="query-filter-bar-draft"]').text()).toContain("Text");
      await type("timeout");
      await press("Enter");
      expect(sql(state)).toBe("match_all('timeout')");
    });

    it("str_match picked by name asks for the field, then its value", async () => {
      const state = mountBar({ searchFunctions: true });
      await openBar();
      await type("str_m");
      await clickRow(`${START}contains`);
      expect(rowKeys()).toEqual(["level"]);
      await clickRow("level");
      expect(rowKeys()).toEqual(["error", "warn", "info"]);
      await clickRow("warn");
      expect(sql(state)).toBe("str_match(level, 'warn')");
    });

    it("Backspace on the waiting function puts the word back to type on", async () => {
      const state = mountBar({ searchFunctions: true });
      await openBar();
      await type("err");
      await clickRow(`${FN}regex`);
      await press("Backspace");
      expect(input()!.value).toBe("err");
      expect(wrapper!.find('[data-test="query-filter-bar-draft"]').exists()).toBe(false);
      expect(state.tree.items).toEqual([]);
    });
  });

  it("only offers operators that fit the field type", async () => {
    mountBar();
    await openBar();
    await type("status");
    await press("Enter");
    expect(rowKeys()).toContain("gte");
    expect(rowKeys()).not.toContain("contains");
  });

  it("commits a typed value that is not among the suggestions", async () => {
    const state = mountBar();
    await openBar();
    await type("status");
    await press("Enter");
    await type(">=");
    await press("Enter");
    await type("500");
    await press("Enter");
    expect(sql(state)).toBe("status >= 500");
  });

  it("completes a typed prefix to a known value for is, but keeps the text for contains", async () => {
    const state = mountBar();
    await openBar();
    await type("level");
    await press("Enter");
    await press("Enter");
    await vi.waitFor(() => expect(rowKeys()).toContain("error"));
    await type("err");
    expect(rowKeys()).toEqual(["error", "\u0000custom"]);
    await press("Enter");
    await type("level");
    await press("Enter");
    await type("contains");
    await press("Enter");
    await type("err");
    await vi.waitFor(() => expect(rowKeys()).toEqual(["\u0000custom", "error"]));
    await press("Enter");
    expect(sql(state)).toBe("level = 'error' AND str_match(level, 'err')");
  });

  it("adds a chip from field=value shorthand", async () => {
    const state = mountBar();
    await openBar();
    await type("level=warn");
    await press("Enter");
    expect(sql(state)).toBe("level = 'warn'");
  });

  it("maps a dotted or dashed shorthand field to the stored name the stream flattens it to", async () => {
    const stored = [...fields, { name: "http_req_id", type: "string" as const }];
    const state = mountBar({ fields: stored });
    await openBar();
    await type("http.req-id=abc");
    await vi.waitFor(() => expect(rowKeys()[0]).toBe("\u0000shorthand"));
    await press("Enter");
    expect(sql(state, stored)).toBe("http_req_id = 'abc'");
  });

  it("maps an upper-case shorthand field to its lower-case stored name", async () => {
    const stored = [...fields, { name: "http_req_id", type: "string" as const }];
    const state = mountBar({ fields: stored });
    await openBar();
    await type("HTTP.Req_ID=abc");
    await press("Enter");
    expect(sql(state, stored)).toBe("http_req_id = 'abc'");
  });

  it("offers no shorthand row for a dotted name that matches no stored field", async () => {
    mountBar();
    await openBar();
    await type("no.such-field=abc");
    expect(rowKeys()).not.toContain("\u0000shorthand");
  });

  it("reads an empty-string value on its chip as (empty), not as nothing", async () => {
    mountBar({ modelValue: parseSqlFilter("level = ''")! });
    await flushPromises();
    expect(segment("level", "value").text()).toBe("(empty)");
  });

  it("marks an empty string inside a list value too", async () => {
    mountBar({ modelValue: parseSqlFilter("level IN ('', 'warn')")! });
    await flushPromises();
    expect(segment("level", "value").text()).toBe("(empty), warn");
  });

  it("tells the host when Enter itself turned the text into a chip, after the tree update", async () => {
    const order: string[] = [];
    const state = mountBar({
      "onUpdate:modelValue": async (next: FilterGroup) => {
        order.push("update");
        state.tree = next;
        await wrapper!.setProps({ modelValue: next });
      },
      onEnterCommit: () => order.push("enter-commit"),
    });
    await openBar();
    await type("level=warn");
    await press("Enter");
    expect(order).toEqual(["update", "enter-commit"]);
  });

  // Ctrl/Cmd+Enter is the page's run shortcut, so a report here would run the query twice.
  it("applies ticked any-of values on Ctrl+Enter and leaves the run to the page's shortcut", async () => {
    const onEnterCommit = vi.fn();
    const state = mountBar({ onEnterCommit });
    await openBar();
    await type("level");
    await press("Enter");
    await type("any");
    await press("Enter");
    await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
    await press("Enter");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter");
    expect(onEnterCommit).not.toHaveBeenCalled();
    await press("Enter", { ctrlKey: true });
    expect(state.tree.items).toEqual([expect.objectContaining({ field: "level", operator: "in" })]);
    expect(onEnterCommit).not.toHaveBeenCalled();
  });

  it("does not report a click on a row as an Enter commit", async () => {
    const onEnterCommit = vi.fn();
    mountBar({ onEnterCommit });
    await openBar();
    await clickRow("level");
    await clickRow(rowKeys()[0]);
    await clickRow(rowKeys()[0]);
    expect(onEnterCommit).not.toHaveBeenCalled();
  });

  it("picks several values for is any of and applies on Enter", async () => {
    const state = mountBar();
    await openBar();
    await type("level");
    await press("Enter");
    await type("any");
    await press("Enter");
    await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
    await press("Enter");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter");
    expect(sql(state)).toBe("");
    await press("Enter");
    expect(sql(state)).toBe("level IN ('error', 'warn')");
  });

  it("ticks several values for is any of and applies them from the footer", async () => {
    const state = mountBar();
    await openBar();
    await clickRow("level");
    await clickRow("in");
    await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
    const footer = () =>
      document.body.querySelector('[data-test="query-filter-bar-selected-count"]')!.textContent;
    expect(footer()).toBe("No values selected");
    await clickRow("error");
    await clickRow("warn");
    expect(footer()).toBe("2 values selected");
    expect(rows().map((row) => row.getAttribute("aria-selected"))).toEqual([
      "true",
      "true",
      "false",
    ]);
    document.body
      .querySelector<HTMLElement>('[data-test="query-filter-bar-apply"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(sql(state)).toBe("level IN ('error', 'warn')");
    await editPart("level", "value");
    await vi.waitFor(() => expect(rowKeys()).toEqual(["error", "warn", "info"]));
    await clickRow("warn");
    await clickRow("info");
    document.body
      .querySelector<HTMLElement>('[data-test="query-filter-bar-apply"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(sql(state)).toBe("level IN ('error', 'info')");
  });

  describe("Ctrl+Enter commits what is typed and leaves the run to the page", () => {
    it("commits a typed value without picking a row", async () => {
      const onSubmit = vi.fn();
      const state = mountBar({ onSubmit });
      await openBar();
      await type("level");
      await press("Enter");
      await press("Enter");
      await type("err");
      await press("Enter", { ctrlKey: true });
      expect(sql(state)).toBe("level = 'err'");
      expect(onSubmit).not.toHaveBeenCalled();
      expect(rows()).toHaveLength(0);
    });

    it("commits field=value shorthand, and free text as a text search", async () => {
      const state = mountBar({ freeText: true });
      await openBar();
      await type("level=warn");
      await press("Enter", { metaKey: true });
      expect(sql(state)).toBe("level = 'warn'");
      await openBar();
      await type("timeout");
      await press("Enter", { ctrlKey: true });
      expect(sql(state)).toBe("level = 'warn' AND match_all('timeout')");
    });

    it("commits ticked values with the one being typed", async () => {
      const state = mountBar();
      await openBar();
      await type("level");
      await press("Enter");
      await clickRow("in");
      await clickRow("error");
      await type("fatal");
      await press("Enter", { ctrlKey: true });
      expect(sql(state)).toBe("level IN ('error', 'fatal')");
    });

    it("does not submit from an empty box, so the page shortcut runs once", async () => {
      const onSubmit = vi.fn();
      const state = mountBar({ onSubmit });
      await openBar();
      await press("Enter", { ctrlKey: true });
      await openBar();
      await press("Escape");
      expect(rows()).toHaveLength(0);
      await press("Enter", { metaKey: true });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(sql(state)).toBe("");
      await press("Enter");
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
  });

  it("explains the highlighted operator under the list, and only while operators show", async () => {
    mountBar();
    await openBar();
    const hint = () =>
      document.body.querySelector('[data-test="query-filter-bar-operator-hint"]')?.textContent;
    expect(hint()).toBeUndefined();
    await type("level");
    await press("Enter");
    expect(rowKeys()[0]).toBe("eq");
    expect(hint()).toBe("Exact value, case-sensitive. The fastest filter on indexed fields.");
    await press("ArrowDown");
    expect(hint()).toBe("Any other value. Rows without this field are left out too.");
    await press("Enter");
    expect(hint()).toBeUndefined();
  });

  it("emits submit on Enter in an empty search box", async () => {
    const onSubmit = vi.fn();
    mountBar({ onSubmit });
    await openBar();
    await press("Enter");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("backspace arms the last chip and a second backspace removes it", async () => {
    const state = mountBar({ modelValue: parseSqlFilter("level = 'error' AND status = 1")! });
    await openBar();
    await press("Backspace");
    expect(sql(state)).toBe("level = 'error' AND status = 1");
    await press("Backspace");
    expect(sql(state)).toBe("level = 'error'");
  });

  it("backspace at a shut caret removes chips without opening the picker", async () => {
    const state = mountBar({ modelValue: parseSqlFilter("level = 'error' AND status = 1")! });
    await press("Backspace");
    await press("Backspace");
    expect(sql(state)).toBe("level = 'error'");
    expect(rows()).toHaveLength(0);
  });

  it("searches inside the picker while a chip part is edited, and at the caret otherwise", async () => {
    mountBar({ modelValue: parseSqlFilter("level = 'error'")! });
    await editPart("level", "field");
    expect(document.body.querySelector('[data-test="query-filter-bar-search"]')).not.toBeNull();
    await openBar();
    expect(document.body.querySelector('[data-test="query-filter-bar-search"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-test")).toBe("query-filter-bar-input");
  });

  describe("editing one part of a chip", () => {
    const withService: FilterField[] = [...fields, { name: "service", type: "string" }];

    it("changes only the value", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'error' AND status = 1")! });
      await editPart("level", "value");
      expect(input()!.value).toBe("error");
      await type("warn");
      await press("Enter");
      expect(sql(state)).toBe("level = 'warn' AND status = 1");
    });

    it("lists every value with the current one first while it is untouched", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'warn'")! });
      await editPart("level", "value");
      await vi.waitFor(() => expect(rowKeys()).toEqual(["warn", "error", "info"]));
      expect([input()!.selectionStart, input()!.selectionEnd]).toEqual([0, 4]);
      await press("Enter");
      expect(sql(state)).toBe("level = 'warn'");
      await editPart("level", "value");
      await vi.waitFor(() => expect(rowKeys()).toContain("info"));
      await clickRow("info");
      expect(sql(state)).toBe("level = 'info'");
    });

    it("changes only the operator and keeps the value", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'error'")! });
      await editPart("level", "operator");
      expect(rowKeys()).toContain("contains");
      await clickRow("neq");
      expect(sql(state)).toBe("level != 'error'");
      await editPart("level", "operator");
      await clickRow("contains");
      expect(sql(state)).toBe("str_match(level, 'error')");
      await editPart("level", "operator");
      await clickRow("is_null");
      expect(sql(state)).toBe("level IS NULL");
    });

    it("changes only the field when the operator still fits", async () => {
      const state = mountBar({
        fields: withService,
        modelValue: parseSqlFilter("level = 'cart' AND status = 1")!,
      });
      await editPart("level", "field");
      await type("serv");
      await press("Enter");
      expect(sql(state, withService)).toBe("service = 'cart' AND status = 1");
    });

    it("asks for a new operator when the field type does not take the old one", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("str_match(level, 'x')")! });
      await editPart("level", "field");
      await clickRow("status");
      expect(rowKeys()).toContain("gte");
      expect(rowKeys()).not.toContain("contains");
      await clickRow("gte");
      await type("500");
      await press("Enter");
      expect(sql(state)).toBe("status >= 500");
    });

    it("leaves the chip unchanged on Escape", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'error' AND status = 1")! });
      await editPart("level", "value");
      await type("warn");
      await press("Escape");
      expect(document.body.querySelector('[data-test="query-filter-bar-search"]')).toBeNull();
      expect(sql(state)).toBe("level = 'error' AND status = 1");
    });

    it("marks the part being edited", async () => {
      mountBar({ modelValue: parseSqlFilter("level = 'error'")! });
      await editPart("level", "operator");
      expect(segment("level", "operator").classes()).toContain("ring-2");
      expect(segment("level", "value").classes()).not.toContain("ring-2");
    });
  });

  it("offers full-text search for a word that matches no field", async () => {
    const state = mountBar({ freeText: true });
    await openBar();
    await type("timeout");
    await press("Enter");
    expect(sql(state)).toBe("match_all('timeout')");
  });

  it("names operators as dashboards and alerts do, with a plain-language hint", async () => {
    mountBar({ modelValue: parseSqlFilter("level IN ('a', 'b') AND str_match(level, 'x')")! });
    expect(segment("level", "operator").text()).toBe("IN");
    await openBar();
    await type("level");
    await press("Enter");
    const contains = rows().find((row) =>
      row.getAttribute("data-test")!.endsWith("-item-contains"),
    )!;
    expect(contains.textContent).toContain("Contains");
    const eq = rows().find((row) => row.getAttribute("data-test")!.endsWith("-item-eq"))!;
    expect(eq.textContent!.replace(/\s+/g, "")).toBe("=is");
  });

  describe("AND / OR", () => {
    it("joins chips with AND by default and toggles a connector when it is clicked", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'a' AND level = 'b'")! });
      expect(wrapper!.find('[data-test="query-filter-bar-mode"]').exists()).toBe(false);
      await wrapper!.find('[data-test="query-filter-bar-connector-1"]').trigger("click");
      expect(sql(state)).toBe("level = 'a' OR level = 'b'");
    });

    it("toggles a connector from the keyboard", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'a' AND level = 'b'")! });
      const connector = wrapper!.find('[data-test="query-filter-bar-connector-1"]');
      expect(connector.element.tagName).toBe("BUTTON");
      await connector.trigger("keydown", { key: "Enter" });
      expect(sql(state)).toBe("level = 'a' OR level = 'b'");
      await wrapper!
        .find('[data-test="query-filter-bar-connector-1"]')
        .trigger("keydown", { key: " " });
      expect(sql(state)).toBe("level = 'a' AND level = 'b'");
    });

    it("sets the next connector by typing or, and Backspace puts it back to AND", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'a'")! });
      await openBar();
      await type("or ");
      expect(wrapper!.find('[data-test="query-filter-bar-pending-connector"]').text()).toBe("OR");
      await press("Backspace");
      expect(wrapper!.find('[data-test="query-filter-bar-pending-connector"]').text()).toBe("AND");
      await type("or ");
      await type("level=b");
      await press("Enter");
      expect(sql(state)).toBe("level = 'a' OR level = 'b'");
    });

    describe("never mixes AND and OR in one group, so the query runs as the chips read", () => {
      const logFields: FilterField[] = [
        { name: "level", type: "string" },
        { name: "svc_name", type: "string" },
        { name: "code", type: "number" },
      ];

      it("groups the OR run before a condition added with AND", async () => {
        const state = mountBar({
          fields: logFields,
          modelValue: parseSqlFilter("level = 'error' OR level = 'warn'")!,
        });
        await openBar();
        await type("svc_name=alpha");
        await press("Enter");
        expect(sql(state, logFields)).toBe(
          "(level = 'error' OR level = 'warn') AND svc_name = 'alpha'",
        );
        expect(wrapper!.find('[data-test="query-filter-bar-group-0"]').exists()).toBe(true);
      });

      it("groups what comes before a middle connector flipped to OR", async () => {
        const state = mountBar({
          fields: logFields,
          modelValue: parseSqlFilter("svc_name = 'alpha' AND level = 'error' AND code = 500")!,
        });
        await wrapper!.find('[data-test="query-filter-bar-connector-1"]').trigger("click");
        expect(sql(state, logFields)).toBe(
          "(svc_name = 'alpha' OR level = 'error') AND code = 500",
        );
        expect(wrapper!.find('[data-test="query-filter-bar-group-0"]').exists()).toBe(true);
      });

      it("draws a loaded mix as SQL runs it and offers no ungroup that would change it", async () => {
        const state = mountBar({
          fields: logFields,
          modelValue: parseSqlFilter("level = 'error' OR level = 'warn' AND code = 500")!,
        });
        expect(sql(state, logFields)).toBe("level = 'error' OR (level = 'warn' AND code = 500)");
        expect(wrapper!.find('[data-test="query-filter-bar-group-1"]').exists()).toBe(true);
        expect(wrapper!.find('[data-test="query-filter-bar-ungroup-1"]').exists()).toBe(false);
      });

      it("undoes its nesting when the same connector is flipped back", async () => {
        const flat = "level = 'a' AND level = 'b' AND level = 'c' AND level = 'd'";
        const state = mountBar({ fields: logFields, modelValue: parseSqlFilter(flat)! });
        await wrapper!.find('[data-test="query-filter-bar-connector-2"]').trigger("click");
        expect(sql(state, logFields)).toBe(
          "((level = 'a' AND level = 'b') OR level = 'c') AND level = 'd'",
        );
        await wrapper!.find('[data-test="query-filter-bar-connector-0-1"]').trigger("click");
        expect(sql(state, logFields)).toBe(flat);
        expect(wrapper!.find('[data-test^="query-filter-bar-group-"]').exists()).toBe(false);
      });

      it("keeps a group the user made when a flip leaves it on the same connector", async () => {
        const state = mountBar({
          fields: logFields,
          modelValue: parseSqlFilter("code = 1 AND (level = 'a' OR level = 'b')")!,
        });
        await wrapper!.find('[data-test="query-filter-bar-connector-1"]').trigger("click");
        expect(sql(state, logFields)).toBe("code = 1 OR (level = 'a' OR level = 'b')");
        expect(wrapper!.find('[data-test="query-filter-bar-group-1"]').exists()).toBe(true);
      });
    });

    it("joins with OR and groups with parentheses as they are typed", async () => {
      const state = mountBar();
      await openBar();
      await type("status>=500");
      await press("Enter");
      await type("(");
      await type("level=error");
      await press("Enter");
      await type("or ");
      await type("level=warn");
      await press("Enter");
      await type(")");
      expect(sql(state)).toBe("status >= 500 AND (level = 'error' OR level = 'warn')");
    });
  });

  describe("caret position", () => {
    it("draws the caret and the half-built chip inside the group being typed into", async () => {
      mountBar({ modelValue: parseSqlFilter("level = 'a'")! });
      await openBar();
      await type("(");
      await type("level=b");
      await press("Enter");
      const group = wrapper!.find('[data-test="query-filter-bar-group-1"]');
      expect(group.find('[data-test="query-filter-bar-input"]').exists()).toBe(true);
      await type("level");
      await press("Enter");
      expect(group.find('[data-test="query-filter-bar-draft"]').exists()).toBe(true);
    });

    it("inserts at the front, where the old first chip takes the typed connector", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'a' AND level = 'b'")! });
      await openBar();
      await press("Home");
      await type("or ");
      await type("level=c");
      await press("Enter");
      expect(sql(state)).toBe("(level = 'c' OR level = 'a') AND level = 'b'");
      await type("level=d");
      await press("Enter");
      expect(sql(state)).toBe("((level = 'c' AND level = 'd') OR level = 'a') AND level = 'b'");
    });

    it("puts the caret in a group whose box is pressed, so the next chip lands there", async () => {
      const state = mountBar({
        modelValue: parseSqlFilter("status >= 500 AND (level = 'error' OR level = 'warn')")!,
      });
      const box = wrapper!.find('[data-test="query-filter-bar-group-1"]').element;
      box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      await flushPromises();
      await type("or ");
      await type("level=info");
      await press("Enter");
      expect(sql(state)).toBe(
        "status >= 500 AND (level = 'error' OR level = 'warn' OR level = 'info')",
      );
    });

    it("steps into a group on Backspace instead of deleting it whole", async () => {
      const state = mountBar({
        modelValue: parseSqlFilter("status >= 500 AND (level = 'error' OR level = 'warn')")!,
      });
      await openBar();
      await press("Backspace");
      const group = wrapper!.find('[data-test="query-filter-bar-group-1"]');
      expect(group.find('[data-test="query-filter-bar-input"]').exists()).toBe(true);
      await press("Backspace");
      await press("Backspace");
      expect(sql(state)).toBe("status >= 500 AND level = 'error'");
    });

    it("drops an unfilled group and returns the caret to the end when the user leaves", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'a'")! });
      await openBar();
      await type("(");
      expect(state.tree.items).toHaveLength(2);
      const elsewhere = document.createElement("button");
      document.body.appendChild(elsewhere);
      elsewhere.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushPromises();
      expect(state.tree.items).toHaveLength(1);
      expect(wrapper!.find('[data-test="query-filter-bar-group-1"]').exists()).toBe(false);
    });

    it("drops only the group it opened, never an empty group that was loaded", async () => {
      const loaded = parseSqlFilter("level = 'a'")!;
      const saved = {
        ...loaded,
        items: [
          ...loaded.items,
          { kind: "group" as const, id: "kept", connector: "AND" as const, items: [] },
        ],
      };
      const state = mountBar({ modelValue: saved });
      await openBar();
      await type("(");
      expect(state.tree.items).toHaveLength(3);
      await type(")");
      expect(state.tree.items.map((item) => item.id)).toEqual([loaded.items[0].id, "kept"]);
    });

    it("keeps the caret where it is on Escape", async () => {
      const state = mountBar({ modelValue: parseSqlFilter("level = 'a' AND level = 'b'")! });
      await openBar();
      input()!.focus();
      // The arrows walk b's parts and the AND before the caret reaches the gap ahead of b.
      const walkLeft = async () => {
        const at = document.activeElement as HTMLElement;
        at.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
        await flushPromises();
        await nextTick();
      };
      for (let i = 0; i < 10; i++) {
        if (document.activeElement?.getAttribute("data-test") === "query-filter-bar-connector-1")
          break;
        await walkLeft();
      }
      await walkLeft();
      expect(document.activeElement).toBe(input());
      await press("Escape");
      await type("level=c");
      await press("Enter");
      expect(sql(state)).toBe("level = 'a' AND level = 'c' AND level = 'b'");
    });
  });

  it("folds deep groups only in the vertical layout, without emitting a change", async () => {
    const deep = "level = 'a' AND (level = 'b' OR (level = 'c' AND (level = 'd' OR status = 1)))";
    const onChange = vi.fn();
    mountBar({
      modelValue: parseSqlFilter(deep)!,
      layout: "vertical",
      "onUpdate:modelValue": onChange,
    });
    const summary = wrapper!.find('[data-test="query-filter-bar-summary-1-1-1"]');
    expect(summary.text()).toBe("level = d OR status = 1");
    await wrapper!.find('[data-test="query-filter-bar-expand-1-1-1"]').trigger("click");
    expect(wrapper!.find('[data-test="query-filter-bar-row-1-1-1-0"]').exists()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    await wrapper!.setProps({ layout: "horizontal" });
    expect(wrapper!.find('[data-test^="query-filter-bar-summary-"]').exists()).toBe(false);
  });

  it("moves focus to the redrawn fold toggle even when the group id holds a quote", async () => {
    const deep = parseSqlFilter(
      "level = 'a' AND (level = 'b' OR (level = 'c' AND (level = 'd' OR status = 1)))",
    )!;
    const quoteIds = (node: FilterGroup): FilterGroup => ({
      ...node,
      id: `${node.id}"]`,
      items: node.items.map((item) => (item.kind === "group" ? quoteIds(item) : item)),
    });
    mountBar({ modelValue: quoteIds(deep), layout: "vertical" });
    const toggle = wrapper!.find('[data-test="query-filter-bar-expand-1-1-1"]');
    const id = toggle.attributes("data-fold-toggle");
    expect(id).toContain('"]');
    (toggle.element as HTMLElement).focus();
    await toggle.trigger("click");
    await flushPromises();
    expect((document.activeElement as HTMLElement).getAttribute("data-fold-toggle")).toBe(id);
  });

  it("hides a field already used in the group only for any-of-groups bars", async () => {
    const used = parseSqlFilter("level = 'a'")!;
    mountBar({ dialect: "promql", modelValue: used });
    await openBar();
    expect(rowKeys()).not.toContain("level");
    wrapper!.unmount();
    mountBar({ modelValue: used });
    await openBar();
    expect(rowKeys()).toContain("level");
  });

  it("offers no shorthand or custom-field row for a field a one-per-field profile already uses", async () => {
    const used = parseSqlFilter("level = 'a' AND my_col = 'b'")!;
    mountBar({ profile: "rum-funnel", modelValue: used });
    await openBar();
    await type("level=x");
    expect(rowKeys()).not.toContain("\u0000shorthand");
    await type("my_col");
    expect(rowKeys()).not.toContain("\u0000custom-field");
    await type("other_col");
    expect(rowKeys()).toContain("\u0000custom-field");
    await type("status=1");
    expect(rowKeys()).toContain("\u0000shorthand");
  });

  it("finds a field by its shown label as well as its name", async () => {
    mountBar({
      fields: [
        { name: "response_time_ms", type: "number", label: "Response time (ms)" },
        { name: "body", type: "string", label: "Response body" },
      ],
    });
    await openBar();
    await type("Response time");
    expect(rowKeys()).toEqual(["response_time_ms"]);
    await type("resp");
    expect(rowKeys()).toEqual(["response_time_ms", "body"]);
  });

  it("takes a comma list of fallback keys as one custom field only where the profile allows it", async () => {
    mountBar({ profile: "model-pricing" });
    await openBar();
    await type("anthropic.response.tier, anthropic.request.tier");
    expect(rowKeys()).toContain("\u0000custom-field");
    wrapper!.unmount();
    mountBar({ allowCustomFields: true });
    await openBar();
    await type("a.b, c.d");
    expect(rowKeys()).not.toContain("\u0000custom-field");
  });

  describe("extra suggestions", () => {
    const extraSuggestions = {
      title: "Recent searches",
      rows: [{ key: "one", label: "level = 'a'" }],
    };
    const EXTRA = "extra-one";

    it("lists them first while the bar is empty and hides them on typing", async () => {
      mountBar({ extraSuggestions });
      await openBar();
      expect(rowKeys()[0]).toBe(EXTRA);
      expect(rowKeys()).toContain("level");
      await type("l");
      expect(rowKeys()).not.toContain(EXTRA);
    });

    it("leaves them out once the bar holds a filter", async () => {
      mountBar({ extraSuggestions, modelValue: parseSqlFilter("level = 'a'")! });
      await openBar();
      expect(rowKeys()).not.toContain(EXTRA);
    });

    it("reaches a row with the keyboard and hands the host its own key", async () => {
      const onExtraSelect = vi.fn();
      mountBar({ extraSuggestions, onExtraSelect });
      await openBar();
      await press("ArrowDown");
      await press("Enter");
      expect(onExtraSelect).toHaveBeenCalledExactlyOnceWith("one", expect.any(KeyboardEvent));
      expect(rows()).toHaveLength(0);
    });

    it("leaves Enter on an empty caret running the query", async () => {
      const onSubmit = vi.fn();
      mountBar({ extraSuggestions, onSubmit });
      await openBar();
      await press("Enter");
      expect(onSubmit).toHaveBeenCalledOnce();
    });

    it("treats a field that looks like an extra row as a field", async () => {
      const onExtraSelect = vi.fn();
      mountBar({
        fields: [{ name: "extra-two", type: "string" }],
        extraSuggestions,
        onExtraSelect,
      });
      await openBar();
      await type("extra");
      await press("Enter");
      expect(onExtraSelect).not.toHaveBeenCalled();
      expect(wrapper!.find('[data-test="query-filter-bar-draft"]').exists()).toBe(true);
    });
  });

  describe("value suggestions", () => {
    const withService: FilterField[] = [...fields, { name: "service", type: "string" }];

    async function pickEquals(field: string) {
      await openBar();
      await type(field);
      await press("Enter");
      await press("Enter");
    }

    async function leave() {
      await press("Escape");
      await press("Escape");
    }

    it("asks the loader again each time, so a host whose context changed is not shown old values", async () => {
      let context = "a";
      const loadValues = vi.fn(async () => [`${context}-1`]);
      mountBar({ loadValues });
      await pickEquals("level");
      await vi.waitFor(() => expect(rowKeys()).toContain("a-1"));
      await leave();
      context = "b";
      await pickEquals("level");
      await vi.waitFor(() => expect(rowKeys()).toContain("b-1"));
      expect(rowKeys()).not.toContain("a-1");
      expect(loadValues).toHaveBeenCalledTimes(2);
    });

    it("does not keep an empty answer, so values show once the host recovers", async () => {
      const loadValues = vi.fn(async () => [] as string[]);
      mountBar({ loadValues });
      await pickEquals("level");
      await vi.waitFor(() => expect(loadValues).toHaveBeenCalledTimes(1));
      await leave();
      loadValues.mockResolvedValue(["error"]);
      await pickEquals("level");
      await vi.waitFor(() => expect(rowKeys()).toContain("error"));
    });

    it("says when the empty lookup was capped to part of the range", async () => {
      const loadValues = vi.fn(async () => ({ values: [] as string[], cappedToHours: 24 }));
      mountBar({ loadValues });
      await pickEquals("level");
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain(
          "No values in the last 24 h of the selected range",
        ),
      );
      await leave();
      loadValues.mockResolvedValue({ values: [] as string[] });
      await pickEquals("level");
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("No suggestions. Type a value and press Enter"),
      );
      expect(document.body.textContent).not.toContain("No values in the last");
    });

    it("drops a slow answer for a field the user already left", async () => {
      let landLevel: (values: string[]) => void = () => {};
      const loadValues = vi.fn((field: string) =>
        field === "level"
          ? new Promise<string[]>((resolve) => (landLevel = resolve))
          : Promise.resolve(["cart"]),
      );
      mountBar({ fields: withService, loadValues });
      await pickEquals("service");
      await vi.waitFor(() => expect(rowKeys()).toContain("cart"));
      await leave();
      await pickEquals("level");
      await vi.waitFor(() => expect(loadValues).toHaveBeenCalledWith("level", ""));
      await leave();
      await pickEquals("service");
      await vi.waitFor(() => expect(rowKeys()).toContain("cart"));
      landLevel(["error"]);
      await flushPromises();
      expect(rowKeys()).toContain("cart");
      expect(rowKeys()).not.toContain("error");
      expect(
        document.body.querySelector('[data-test="query-filter-bar-suggest"] [role="status"]'),
      ).toBeNull();
    });
  });

  it("splits values on a typed comma only in a multi-value step", async () => {
    const state = mountBar({ loadValues: vi.fn(async () => []) });
    await openBar();
    await type("level");
    await press("Enter");
    await type("any");
    await press("Enter");
    await type("a");
    await press(",");
    await type("b");
    await press(",");
    await press("Enter");
    expect(sql(state)).toBe("level IN ('a', 'b')");
    await type("level");
    await press("Enter");
    await press("Enter");
    const comma = new KeyboardEvent("keydown", { key: ",", bubbles: true, cancelable: true });
    input()!.dispatchEvent(comma);
    expect(comma.defaultPrevented).toBe(false);
  });

  it("draws no OR group controls outside any-of-groups bars", () => {
    mountBar({ modelValue: parseSqlFilter("level = 'a' AND (level = 'b' OR status = 1)")! });
    expect(wrapper!.find('[data-test="query-filter-bar-add-group"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test^="query-filter-bar-group-add-"]').exists()).toBe(false);
  });

  it("limits PromQL to label matchers without connectors", async () => {
    mountBar({ dialect: "promql", modelValue: parseSqlFilter("level = 'a' AND ok = true")! });
    expect(wrapper!.find('[data-test^="query-filter-bar-connector-"]').exists()).toBe(false);
    await openBar();
    await type("level");
    await press("Enter");
    expect(rowKeys()).toEqual([
      "eq",
      "neq",
      "contains",
      "contains_ci",
      "not_contains",
      "starts_with",
      "not_starts_with",
      "ends_with",
      "not_ends_with",
      "regex",
      "not_regex",
      "in",
      "not_in",
      "is_empty",
      "is_not_empty",
    ]);
  });
});

describe("QueryFilterBar typed values", () => {
  const CUSTOM = "\u0000custom";
  const listText = () =>
    document.body.querySelector('[data-test="query-filter-bar-suggest"]')?.textContent ?? "";

  const VARIABLES = { extraValueSuggestions: () => ["$status"] };

  async function startValue(
    field: string,
    operator: "eq" | "in" | "regex",
    values: string[],
    props: Record<string, unknown> = {},
  ) {
    const state = mountBar({ loadValues: vi.fn(async () => values), ...props });
    await openBar();
    await type(field);
    await press("Enter");
    if (operator === "in") await type("any");
    if (operator === "regex") await type("regex");
    await press("Enter");
    if (values.length) await vi.waitFor(() => expect(rowKeys()).toContain(values[0]));
    return state;
  }

  it("ranks an exact-case match first, so Enter picks Error over error", async () => {
    const state = await startValue("level", "eq", ["error", "Error"]);
    await type("Error");
    await vi.waitFor(() => expect(rowKeys()[0]).toBe("Error"));
    await press("Enter");
    expect(sql(state)).toBe("level = 'Error'");
  });

  it("puts the typed value ahead of a match that differs only in case", async () => {
    const state = await startValue("level", "eq", ["error", "warn"]);
    await type("Error");
    await vi.waitFor(() => expect(rowKeys()).toEqual([CUSTOM, "error"]));
    await press("Enter");
    expect(sql(state)).toBe("level = 'Error'");
  });

  it("keeps prefix matches ahead of the typed value for partial text", async () => {
    await startValue("level", "eq", ["error", "warn"]);
    await type("err");
    await vi.waitFor(() => expect(rowKeys()).toEqual(["error", CUSTOM]));
  });

  it("ticks the typed case in IN and leaves the other case alone", async () => {
    const state = await startValue("level", "in", ["error", "warn"]);
    await type("Error");
    await vi.waitFor(() => expect(rowKeys()[0]).toBe(CUSTOM));
    await press("Enter");
    await type("warn");
    await vi.waitFor(() => expect(rowKeys()[0]).toBe("warn"));
    await press("Enter");
    await press("Enter");
    expect(sql(state)).toBe("level IN ('Error', 'warn')");
  });

  it("refuses non-numeric text on a number field and says what it takes", async () => {
    const state = await startValue("status", "eq", []);
    await type("abc");
    expect(rowKeys()).not.toContain(CUSTOM);
    expect(listText()).toContain("Enter a number");
    expect(listText()).not.toContain("$variable");
    await press("Enter");
    expect(sql(state)).toBe("");
    expect(input()!.value).toBe("abc");
  });

  it("refuses a $variable where the bar has no variables", async () => {
    const state = await startValue("status", "eq", []);
    await type("$status");
    expect(rowKeys()).not.toContain(CUSTOM);
    await press("Enter");
    expect(sql(state)).toBe("");
  });

  it("mentions variables in the hint where the bar has them", async () => {
    await startValue("status", "eq", [], VARIABLES);
    await type("abc");
    expect(listText()).toContain("Enter a number or a $variable");
  });

  // Dashboards no longer offer a pattern on a number column, since the backend refuses it; a RUM funnel still does.
  it("takes any text for a pattern operator on a number field", async () => {
    const state = await startValue("status", "regex", [], { profile: "rum-funnel" });
    expect(state.tree.items).toHaveLength(0);
    await type(String.raw`^5\d\d$`);
    expect(rowKeys()).toContain(CUSTOM);
    expect(listText()).not.toContain("Enter a number");
    await press("Enter");
    await press("Enter");
    expect(state.tree.items[0]).toMatchObject({
      field: "status",
      operator: "regex",
      values: [String.raw`^5\d\d$`],
    });
  });

  it("takes a number or a dashboard variable typed into a number field", async () => {
    const state = await startValue("status", "in", [], VARIABLES);
    for (const value of ["-5", "0.25", "${status:csv}"]) {
      await type(` ${value} `);
      await press(",");
    }
    await type("12px");
    await press(",");
    expect(input()!.value).toBe("12px");
    await type("");
    await press("Enter");
    expect(state.tree.items[0]).toMatchObject({ values: ["-5", "0.25", "${status:csv}"] });
  });
});

describe("QueryFilterBar operator search", () => {
  async function operatorsFor(needle: string, dialect?: "promql") {
    mountBar(dialect ? { dialect } : {});
    await openBar();
    await type("level");
    await press("Enter");
    await type(needle);
    return rowKeys();
  }

  it("ranks IN first for `in` and still lists NOT IN, ahead of contains", async () => {
    const keys = await operatorsFor("IN");
    expect(keys[0]).toBe("in");
    expect(keys.indexOf("not_in")).toBeGreaterThan(0);
    expect(keys.indexOf("contains")).toBeGreaterThan(keys.indexOf("not_in"));
  });

  it("finds an operator by part of a word in its description", async () => {
    mountBar();
    await openBar();
    await type("status");
    await press("Enter");
    await type("great");
    expect(rowKeys()).toEqual(["gt", "gte"]);
    await type("les");
    expect(rowKeys()).toEqual(["lt", "lte"]);
  });

  it("finds an operator inside a description with no spaces, as in Chinese", () => {
    const labels: Record<string, string> = {
      "filterBar.operators.gt": "大于",
      "filterBar.operators.gte": "大于或等于",
    };
    const editor = useFilterBarEditor({
      tree: ref(emptyFilterGroup()),
      fields: ref(fields),
      config: ref(FILTER_PROFILES.logs),
      loadValues: ref(undefined),
      t: ((key: string) => raw(labels[key] ?? key)) as TranslateFn,
      commit: () => {},
      submit: () => {},
    });
    editor.select("status", new MouseEvent("click"));
    editor.text.value = "大于";
    expect(editor.suggestions.value.map((row) => row.key)).toEqual(["gt", "gte"]);
  });

  it("finds the regex operators by their readable name and by re_match", async () => {
    expect(await operatorsFor("regex")).toEqual(["regex", "not_regex"]);
    wrapper?.unmount();
    expect(await operatorsFor("re_match")).toEqual(["regex"]);
  });

  it("names regex operators in words on SQL chips and keeps =~ in PromQL", async () => {
    mountBar({ modelValue: parseSqlFilter("re_match(level, 'a.*')")! });
    expect(segment("level", "operator").text()).toBe("Matches Regex");
    wrapper?.unmount();
    mountBar({ dialect: "promql", modelValue: parseSqlFilter("re_match(level, 'a.*')")! });
    expect(segment("level", "operator").text()).toBe("=~");
  });
});

describe("isNumberOrVariable", () => {
  it.each(["42", "-5", "0.25", "-0.5", "1e3", "2.5E-3"])("accepts the number %s", (value) => {
    expect(isNumberOrVariable(value, false)).toBe(true);
    expect(isNumberOrVariable(value, true)).toBe(true);
  });

  it.each([
    "$status",
    "${status}",
    "${status:csv}",
    "${ status }",
    "{{status}}",
    "{{ status : csv }}",
    "(${status})",
  ])("accepts the variable %s only where variables are on", (value) => {
    expect(isNumberOrVariable(value, true)).toBe(true);
    expect(isNumberOrVariable(value, false)).toBe(false);
  });

  // The SQL writer quotes these, so taking them would compare a number column to text.
  it.each([
    "+7",
    ".5",
    "1.",
    "abc",
    "12px",
    "--5",
    ".",
    "NaN",
    "Infinity",
    "4 2",
    "1,000",
    "$",
    "($x",
  ])("refuses %s", (value) => expect(isNumberOrVariable(value, true)).toBe(false));
});

describe("QueryFilterBar values reaching a number field another way", () => {
  it("refuses a shorthand with text for a number field and keeps it typed", async () => {
    const state = mountBar();
    await openBar();
    await type("status=abc");
    expect(rowKeys()[0]).toBe("\u0000shorthand");
    expect(rows()[0].textContent).toContain("Enter a number");
    await press("Enter");
    expect(sql(state)).toBe("");
    expect(input()!.value).toBe("status=abc");
    await type("status=500");
    await press("Enter");
    expect(sql(state)).toBe("status = 500");
  });

  it("asks for a new value when a chip moves to a number field its value does not fit", async () => {
    const state = mountBar({
      modelValue: parseSqlFilter("level = 'error'")!,
      loadValues: vi.fn(async () => []),
    });
    await editPart("level", "field");
    await type("status");
    await press("Enter");
    expect(sql(state)).toBe("level = 'error'");
    expect(input()!.value).toBe("");
    await type("500");
    await press("Enter");
    expect(sql(state)).toBe("status = 500");
  });

  it("keeps the value when a chip moves to a number field it fits", async () => {
    const state = mountBar({ modelValue: parseSqlFilter("level = '42'")! });
    await editPart("level", "field");
    await type("status");
    await press("Enter");
    expect(sql(state)).toBe("status = 42");
  });
});

describe("QueryFilterBar value edit with an empty value loaded", () => {
  it("keeps the chip's value first, so Enter does not swap it for (empty)", async () => {
    const state = mountBar({
      modelValue: parseSqlFilter("level = 'error'")!,
      loadValues: vi.fn(async () => ["", "error", "warn"]),
    });
    await editPart("level", "value");
    await vi.waitFor(() => expect(rowKeys()).toEqual(["error", "", "warn"]));
    await press("Enter");
    expect(sql(state)).toBe("level = 'error'");
  });
});

describe("a half-built filter when focus leaves the bar (e.g. the Run query button)", () => {
  const focusLeaves = async () => {
    wrapper!.findComponent({ name: "OChipInput" }).vm.$emit("leave");
    await flushPromises();
  };

  it("applies ticked is-any-of values instead of dropping them", async () => {
    const state = mountBar();
    await openBar();
    await clickRow("level");
    await clickRow("in");
    await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
    await clickRow("error");
    await clickRow("warn");

    await focusLeaves();

    expect(sql(state)).toBe("level IN ('error', 'warn')");
    expect(wrapper!.find('[data-test="query-filter-bar-draft"]').exists()).toBe(false);
  });

  it("applies a value that was typed but not confirmed with Enter", async () => {
    const state = mountBar();
    await openBar();
    await type("level");
    await press("Enter");
    await press("Enter");
    await type("error");

    await focusLeaves();

    expect(sql(state)).toBe("level = 'error'");
  });

  it("adds a value typed after ticking some, for is any of", async () => {
    const state = mountBar();
    await openBar();
    await clickRow("level");
    await clickRow("in");
    await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
    await clickRow("error");
    await type("custom");

    await focusLeaves();

    expect(sql(state)).toBe("level IN ('error', 'custom')");
  });

  describe("when the press lands outside while the value list is open", () => {
    const pressLandsOutside = async () => {
      wrapper!.findComponent({ name: "OChipInput" }).vm.$emit("close");
      await flushPromises();
    };

    it("applies ticked is-any-of values", async () => {
      const state = mountBar();
      await openBar();
      await clickRow("level");
      await clickRow("in");
      await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
      await clickRow("error");
      await clickRow("warn");

      await pressLandsOutside();

      expect(sql(state)).toBe("level IN ('error', 'warn')");
    });

    it("applies a typed value that was not confirmed with Enter", async () => {
      const state = mountBar();
      await openBar();
      await type("level");
      await press("Enter");
      await press("Enter");
      await type("error");

      await pressLandsOutside();

      expect(sql(state)).toBe("level = 'error'");
    });
  });

  it("reverts a half-typed edit of an existing chip when focus leaves", async () => {
    const state = mountBar({ modelValue: parseSqlFilter("level = 'error' AND status = 1")! });
    await editPart("level", "value");
    await type("warn");

    await focusLeaves();

    expect(sql(state)).toBe("level = 'error' AND status = 1");
  });

  it("drops a draft that has no value to apply", async () => {
    const state = mountBar();
    await openBar();
    await clickRow("level");
    await clickRow("in");

    await focusLeaves();

    expect(sql(state)).toBe("");
    expect(wrapper!.find('[data-test="query-filter-bar-draft"]').exists()).toBe(false);
  });

  it("still discards the draft on Escape", async () => {
    const state = mountBar();
    await openBar();
    await clickRow("level");
    await clickRow("in");
    await vi.waitFor(() => expect(rowKeys()).toContain("warn"));
    await clickRow("error");

    await press("Escape");
    await press("Escape");

    expect(sql(state)).toBe("");
  });
});

describe("QueryFilterBar: the time column is not suggested as a field", () => {
  const timeFields: FilterField[] = [
    { name: "_timestamp", type: "number" },
    { name: "event_time", type: "number" },
    { name: "timestamp_ms", type: "number" },
    { name: "error_id", type: "string" },
  ];
  const mountWithStore = (zoConfig: Record<string, unknown> | undefined, props = {}) => {
    const state = { tree: emptyFilterGroup() };
    wrapper = mount(QueryFilterBar, {
      attachTo: document.body,
      props: { modelValue: state.tree, fields: timeFields, loadValues: vi.fn(), ...props },
      global: { plugins: [createStore({ state: { zoConfig } })] },
    });
  };

  it("lists every field but _timestamp with no store config at all", async () => {
    mountBar({ fields: timeFields });
    await openBar();
    expect(rowKeys()).toEqual(["event_time", "timestamp_ms", "error_id", "\u0000group"]);
  });

  it("also drops the configured time column", async () => {
    mountWithStore({ timestamp_column: "event_time" });
    await openBar();
    expect(rowKeys()).toEqual(["timestamp_ms", "error_id", "\u0000group"]);
  });

  it("keeps timestamp_ms for a matching prefix", async () => {
    mountWithStore({ timestamp_column: "_timestamp" });
    await openBar();
    await type("ti");
    expect(rowKeys()).toContain("timestamp_ms");
    expect(rowKeys()).not.toContain("_timestamp");
  });

  it("still lets the user reach the column by typing its full name", async () => {
    mountWithStore({ timestamp_column: "_timestamp" });
    await openBar();
    await type("_timestamp");
    expect(rowKeys()).toContain("_timestamp");
  });

  it("keeps an existing _timestamp chip readable", async () => {
    const state = { tree: parseSqlFilter("_timestamp > 5")! };
    mountBar({ fields: timeFields, modelValue: state.tree });
    expect(wrapper!.find('[data-test="query-filter-bar-chip-_timestamp-field"]').exists()).toBe(
      true,
    );
  });
});
