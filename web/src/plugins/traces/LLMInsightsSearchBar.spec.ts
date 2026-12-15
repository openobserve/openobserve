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

// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { mount } from "@vue/test-utils";
import type * as Vuex from "vuex";
import i18n from "@/locales";
import LLMInsightsSearchBar from "./LLMInsightsSearchBar.vue";

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof Vuex>()),
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: vi.fn().mockResolvedValue({ schema: [] }) }),
}));
vi.mock("@/composables/useSuggestions", () => ({
  default: () => ({
    autoCompleteData: ref({ org: "", streamType: "", streamName: "" }),
    effectiveKeywords: ref([]),
    effectiveSuggestions: ref([]),
    updateFieldKeywords: vi.fn(),
    resolveFieldValues: vi.fn(),
    setValuesTimeRange: vi.fn(),
  }),
}));

let typed = "";
const EditorStub = defineComponent({
  name: "CodeQueryEditor",
  props: { query: { type: String, default: "" } },
  emits: ["run-query", "focus", "update:query"],
  setup(_, { expose }) {
    expose({ getValue: () => typed });
    return () => h("div", { "data-test": "editor-stub" });
  },
});

function mountBar(applied: string) {
  return mount(LLMInsightsSearchBar, {
    props: { stream: "s", applied, startTime: 1, endTime: 2 },
    global: { plugins: [i18n], stubs: { CodeQueryEditor: EditorStub, OTooltip: true } },
  });
}

async function typeAndApply(applied: string, text: string) {
  const w = mountBar(applied);
  typed = text;
  w.findComponent(EditorStub).vm.$emit("run-query");
  await w.vm.$nextTick();
  return w.emitted("apply")?.at(-1)?.[0];
}

const chips = (w: ReturnType<typeof mountBar>) =>
  w.findAll('[data-test="llm-insights-search-chip"]').map((c) => c.text());

describe("LLMInsightsSearchBar", () => {
  it("shows each top-level AND clause as its own chip", () => {
    expect(chips(mountBar("model = 'a' and status = 'x'"))).toEqual([
      "model = 'a'",
      "status = 'x'",
    ]);
  });

  it("keeps a BETWEEN range in one chip", () => {
    expect(chips(mountBar("duration between 1 and 5 and model = 'a'"))).toEqual([
      "duration between 1 and 5",
      "model = 'a'",
    ]);
  });

  it("keeps a filter with a top-level OR whole", () => {
    expect(chips(mountBar("status = 'x' or status = 'y'"))).toEqual([
      "status = 'x' or status = 'y'",
    ]);
  });

  it("ignores AND inside quotes and parentheses", () => {
    expect(chips(mountBar("name = 'a and b' and (x = 1 and y = 2)"))).toEqual([
      "name = 'a and b'",
      "(x = 1 and y = 2)",
    ]);
  });

  it("brackets a typed clause with a top-level OR before joining it to the applied ones", async () => {
    expect(await typeAndApply("model = 'a'", "status = 'x' or status = 'y'")).toBe(
      "model = 'a' and (status = 'x' or status = 'y')",
    );
  });

  it("brackets an applied OR filter when a clause is added to it", async () => {
    expect(await typeAndApply("status = 'x' or status = 'y'", "model = 'a'")).toBe(
      "(status = 'x' or status = 'y') and model = 'a'",
    );
  });

  it("leaves a lone OR filter unbracketed", async () => {
    expect(await typeAndApply("", "status = 'x' or status = 'y'")).toBe(
      "status = 'x' or status = 'y'",
    );
  });

  it("keeps a typed BETWEEN range whole when joining", async () => {
    expect(await typeAndApply("model = 'a'", "duration between 1 and 5")).toBe(
      "model = 'a' and duration between 1 and 5",
    );
  });

  it("keeps the typed filter in the box until the page takes it", async () => {
    const w = mountBar("");
    typed = "model = 'a'";
    const editor = w.findComponent(EditorStub);
    editor.vm.$emit("update:query", typed);
    editor.vm.$emit("run-query");
    await w.vm.$nextTick();
    expect(w.emitted("apply")?.at(-1)?.[0]).toBe("model = 'a'");
    expect(editor.props("query")).toBe("model = 'a'");
    await w.setProps({ applied: "model = 'a'" });
    expect(editor.props("query")).toBe("");
  });

  it("puts a filter the page refused back in the box to fix", async () => {
    const w = mountBar("");
    await w.setProps({ rejected: "gen_ai.agent.version = '1'" });
    expect(w.findComponent(EditorStub).props("query")).toBe("gen_ai.agent.version = '1'");
  });

  it("clears the box without a reload when the typed filter is already applied", async () => {
    const w = mountBar("model = 'a'");
    typed = "model = 'a'";
    const editor = w.findComponent(EditorStub);
    editor.vm.$emit("update:query", typed);
    editor.vm.$emit("run-query");
    await w.vm.$nextTick();
    expect(w.emitted("apply")).toBeUndefined();
    expect(editor.props("query")).toBe("");
  });

  it("does not reload an applied filter written with upper-case AND on an empty Enter", async () => {
    expect(await typeAndApply("a = 1 AND b = 2", "")).toBeUndefined();
    expect(await typeAndApply("a = 1 AND b = 2", "b = 2")).toBeUndefined();
    expect(await typeAndApply("a = 1 AND b = 2", "c = 3")).toBe("a = 1 and b = 2 and c = 3");
  });

  it("gives a refused filter's reason to the keyboard and screen readers", async () => {
    const w = mountBar("");
    await w.setProps({ error: "unknown column" });
    const icon = w.get('[data-test="llm-insights-search-error"]');
    expect(icon.attributes("tabindex")).toBe("0");
    expect(icon.attributes("role")).toBe("img");
    expect(icon.attributes("aria-label")).toContain("unknown column");
  });

  it("removes one chip and re-joins the rest", async () => {
    const w = mountBar("model = 'a' and (s = 'x' or s = 'y') and env = 'p'");
    await w.findAll('[data-test="llm-insights-search-chip-remove"]')[0].trigger("click");
    expect(w.emitted("apply")?.at(-1)?.[0]).toBe("(s = 'x' or s = 'y') and env = 'p'");
  });
});
