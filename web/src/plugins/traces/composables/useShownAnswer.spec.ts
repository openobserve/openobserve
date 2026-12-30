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
import { defineComponent, reactive } from "vue";
import { flushPromises, mount } from "@vue/test-utils";

const executeQuery = vi.fn();
const cancelAll = vi.fn();
vi.mock("./useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll }),
}));

import { createSelectionCache, type CachedAnswer } from "../llmInsightsCache";
import { provideInsightsLoad, type InsightsView } from "./useInsightsLoad";
import { useShownAnswer } from "./useShownAnswer";

const cache = createSelectionCache<CachedAnswer<string[]>>();
const viewOf = (over: Partial<InsightsView> = {}): InsightsView => ({
  key: "a",
  cacheKey: "a",
  stream: "llm",
  scope: "",
  startTime: 1,
  endTime: 2,
  refreshKey: 0,
  ...over,
});

/** A panel inside a page that stands on `standsOn`. */
function mountPanel() {
  const page = reactive({ standsOn: "a", isLoading: false });
  let end = () => {};
  let panel!: ReturnType<typeof useShownAnswer<InsightsView, string[]>>;
  const Panel = defineComponent({
    setup() {
      panel = useShownAnswer<InsightsView, string[]>(cache);
      return () => null;
    },
  });
  const Page = defineComponent({
    components: { Panel },
    setup() {
      ({ end } = provideInsightsLoad(
        () => page.standsOn,
        () => page.isLoading,
      ));
    },
    template: "<Panel />",
  });
  const wrapper = mount(Page);
  const load = (view: InsightsView) => {
    page.standsOn = view.key;
    return panel.load({ ...view, key: JSON.stringify(view.key) }, view.cacheKey, (run) => run("Q"));
  };
  return { wrapper, page, panel, load, end: () => end() };
}

beforeEach(() => {
  vi.resetAllMocks();
  cache.clear();
});

describe("useShownAnswer", () => {
  it("shows an answer with its own view, warning and failure", async () => {
    const { panel, load } = mountPanel();
    executeQuery.mockImplementationOnce(async (...args: any[]) => {
      args[4].onIncomplete(["clamped"]);
      return ["part"];
    });
    await load(viewOf());
    expect(panel.shown.value).toMatchObject({
      view: { startTime: 1, endTime: 2 },
      answer: ["part"],
      partialReasons: ["clamped"],
    });

    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    executeQuery.mockRejectedValueOnce(new Error("boom"));
    await load(viewOf({ startTime: 5, endTime: 6, refreshKey: 1 }));
    expect(panel.shown.value).toMatchObject({
      view: { startTime: 5, endTime: 6 },
      answer: null,
      partialReasons: null,
    });
  });

  it("asks once for a whole answer, and a return within the minute keeps the window it was asked for", async () => {
    const { panel, load } = mountPanel();
    executeQuery.mockResolvedValue(["whole"]);
    await load(viewOf());
    await load(viewOf({ startTime: 3, endTime: 4 }));
    expect(executeQuery).toHaveBeenCalledTimes(1);
    expect(panel.shown.value?.view).toMatchObject({ startTime: 1, endTime: 2 });
    await load(viewOf({ refreshKey: 1 }));
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });

  it.each([
    { of: "a refresh of the same selection", asked: "a" },
    { of: "another selection", asked: "b" },
  ])(
    "on Cancel of $of, shows nothing, neither the answer before nor the late one",
    async ({ asked }) => {
      const { panel, load, end } = mountPanel();
      executeQuery.mockResolvedValueOnce(["first"]);
      await load(viewOf());
      const late = Promise.withResolvers<string[]>();
      executeQuery.mockReturnValue(late.promise);
      void load(viewOf({ key: asked, cacheKey: asked, startTime: 3, endTime: 4 }));
      void load(viewOf({ key: asked, cacheKey: asked, startTime: 5, endTime: 6, refreshKey: 1 }));

      end();
      expect(panel.loading.value).toBe(false);
      late.resolve(["late"]);
      await flushPromises();
      expect(panel.shown.value).toBeNull();
      expect(cache.has(asked)).toBe(asked === "a");
    },
  );

  it("keeps an answer that landed before the Cancel", async () => {
    const { panel, load, end } = mountPanel();
    executeQuery.mockResolvedValueOnce(["first"]);
    await load(viewOf());
    end();
    expect(panel.shown.value?.answer).toEqual(["first"]);
  });

  it("shows an answer only while the page names its view, and waits while the page loads another", async () => {
    const { page, panel, load } = mountPanel();
    executeQuery.mockResolvedValueOnce(["a"]);
    await load(viewOf());
    Object.assign(page, { standsOn: "b", isLoading: true });
    expect([panel.shown.value, panel.loading.value]).toEqual([null, true]);
    page.isLoading = false;
    expect([panel.shown.value, panel.loading.value]).toEqual([null, false]);
    page.standsOn = "a";
    expect(panel.shown.value?.answer).toEqual(["a"]);
  });

  it("starts no query for a load that ended while it was still getting ready", async () => {
    const { panel, end } = mountPanel();
    const ready = Promise.withResolvers<void>();
    void panel.load(viewOf(), "a", async (run) => {
      await ready.promise;
      return run("Q");
    });
    end();
    ready.resolve();
    await flushPromises();
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("drops an answer that lands after the page is left", async () => {
    const { wrapper, panel, load } = mountPanel();
    const late = Promise.withResolvers<string[]>();
    executeQuery.mockReturnValueOnce(late.promise);
    void load(viewOf());
    wrapper.unmount();
    late.resolve(["late"]);
    await flushPromises();
    expect(panel.shown.value).toBeNull();
    expect(cache.has("a")).toBe(false);
  });
});
