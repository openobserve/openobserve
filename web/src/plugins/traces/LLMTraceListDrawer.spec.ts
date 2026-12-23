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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";

const { loadTraceList } = vi.hoisted(() => ({ loadTraceList: vi.fn() }));
vi.mock("./llmInsightsDrill", async (original) => ({
  ...(await original<typeof import("./llmInsightsDrill")>()),
  loadTraceList,
}));
vi.mock("./composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery: vi.fn(), cancelAll: vi.fn() }),
}));

import LLMTraceListDrawer from "./LLMTraceListDrawer.vue";

const selectionOf = (seriesValue: string) => ({ startTime: 1, endTime: 2, seriesValue });

describe("LLMTraceListDrawer", () => {
  let answers: { resolve: (rows: unknown[]) => void; reject: (e: Error) => void }[];
  beforeEach(() => {
    answers = [];
    loadTraceList.mockImplementation(
      () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("lists no trace of one selection under another, while it loads or after it failed", async () => {
    const drawer = mount(LLMTraceListDrawer, {
      props: {
        open: true,
        stream: "s",
        scope: "",
        selection: selectionOf("model-a"),
        title: raw("model-a"),
      },
      global: {
        plugins: [i18n, createStore({ state: { timezone: "UTC" } })],
        // Always mounted, so nothing but the drawer itself can drop the rows.
        stubs: { ODrawer: { template: "<div><slot /></div>" } },
      },
    });
    const text = () => drawer.findComponent(OTable).text();
    answers[0].resolve([{ trace_id: "trace-a", ts: 1, cost: 0, duration_ns: 1, error_spans: 0 }]);
    await flushPromises();
    expect(text()).toContain("trace-a");

    await drawer.setProps({ selection: selectionOf("model-b"), title: raw("model-b") });
    await flushPromises();
    expect(answers).toHaveLength(2);
    expect(text()).not.toContain("trace-a");

    answers[1].reject(new Error("boom"));
    await flushPromises();
    expect(text()).not.toContain("trace-a");
    expect(drawer.findComponent(OTable).props("emptyMessage")).toBe(
      i18n.global.t("llmInsightsDrill.loadFailed"),
    );
    drawer.unmount();
  });
});
