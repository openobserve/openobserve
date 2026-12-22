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

import { mount, VueWrapper } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick } from "vue";
import FieldValuesPanel from "@/components/common/FieldValuesPanel.vue";

vi.mock("@/utils/zincutils", () => ({
  formatLargeNumber: vi.fn((n: number) => String(n)),
}));

vi.mock("@/components/icons/EqualIcon.vue", () => ({
  default: { template: "<span class='equal-icon' />" },
}));

vi.mock("@/components/icons/NotEqualIcon.vue", () => ({
  default: { template: "<span class='not-equal-icon' />" },
}));

// ─── Fixtures ────────────────────────────────────────────────────────────────

interface PanelValue {
  key: string;
  count: number;
}

// The script-setup state these specs drive directly.
interface PanelInternals {
  valueSearchTerm: string;
  displayValues: PanelValue[];
  selectedValues: string[];
  cachedValues: PanelValue[];
}

const buildFieldValues = (count = 3, extra: Record<string, unknown> = {}) => ({
  isLoading: false,
  values: Array.from({ length: count }, (_, i) => ({
    key: `value-${i + 1}`,
    count: (i + 1) * 10,
  })),
  errMsg: "",
  hasMore: false,
  ...extra,
});

describe("FieldValuesPanel.vue", () => {
  let wrapper: VueWrapper;

  const internals = () => wrapper.vm as unknown as PanelInternals;

  const createWrapper = (props: Record<string, unknown> = {}) =>
    mount(FieldValuesPanel, {
      props: {
        fieldName: "status",
        fieldValues: buildFieldValues(),
        showMultiSelect: true,
        defaultValuesCount: 10,
        theme: "light",
        ...props,
      },
    });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // ─── Mounting ───────────────────────────────────────────────────────────────

  describe("Mounting", () => {
    it("mounts without errors", () => {
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("renders the filter-values-container", () => {
      wrapper = createWrapper();
      expect(wrapper.find('[data-test="field-values-panel-container"]').exists()).toBe(true);
    });
  });

  // ─── Props defaults ─────────────────────────────────────────────────────────

  describe("Default props", () => {
    it("defaults showMultiSelect to true", () => {
      wrapper = mount(FieldValuesPanel, { props: { fieldName: "level" } });
      expect(wrapper.props("showMultiSelect")).toBe(true);
    });

    it("defaults defaultValuesCount to 10", () => {
      wrapper = mount(FieldValuesPanel, { props: { fieldName: "level" } });
      expect(wrapper.props("defaultValuesCount")).toBe(10);
    });

    it("defaults theme to 'light'", () => {
      wrapper = mount(FieldValuesPanel, { props: { fieldName: "level" } });
      expect(wrapper.props("theme")).toBe("light");
    });
  });

  // ─── Loading state ──────────────────────────────────────────────────────────

  describe("Loading state", () => {
    it("shows loading indicator when isLoading is true and no cached values", () => {
      wrapper = createWrapper({
        fieldValues: { isLoading: true, values: [], errMsg: "" },
      });
      const loading = wrapper.find('[data-test="field-values-panel-loading-indicator"]');
      expect(loading.exists()).toBe(true);
    });

    it("confines the loading overlay to its own box via a positioned wrapper", () => {
      // Regression: OInnerLoading is `absolute inset-0`, so its wrapper must be a
      // positioning context. Without `relative` the overlay escaped to the
      // nearest positioned ancestor (`.o-field-list__row`) and covered the field
      // row, blocking the click that collapses/cancels the request.
      wrapper = createWrapper({
        fieldValues: { isLoading: true, values: [], errMsg: "" },
      });
      const loading = wrapper.find('[data-test="field-values-panel-loading-indicator"]');
      expect(loading.exists()).toBe(true);
      const wrapperEl = loading.element.parentElement as HTMLElement;
      expect(wrapperEl.classList.contains("relative")).toBe(true);
    });

    it("hides values list while loading with no interim cache", () => {
      wrapper = createWrapper({
        fieldValues: { isLoading: true, values: [], errMsg: "" },
      });
      // The values list is a <ul> that's always rendered, but its <li>
      // children come from v-for over displayValues.
      // With no cached values during loading, no row items should be present.
      const valueRows = wrapper.findAll('[data-test^="logs-search-subfield-add-"]');
      expect(valueRows.length).toBe(0);
    });
  });

  // ─── No values state ────────────────────────────────────────────────────────

  describe("No values state", () => {
    it("shows 'No values found' when fieldValues.values is empty and not loading", () => {
      wrapper = createWrapper({
        fieldValues: { isLoading: false, values: [], errMsg: "" },
      });
      expect(wrapper.text()).toContain("No values found.");
      expect(wrapper.text()).toContain("Try a broader time range to see values.");
    });

    it("shows custom errMsg when provided and values list is empty", () => {
      wrapper = createWrapper({
        fieldValues: {
          isLoading: false,
          values: [],
          errMsg: "Stream not found",
        },
      });
      expect(wrapper.text()).toContain("Stream not found");
    });

    it("does not show error message when values are present", () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(2),
      });
      // The "No values found" element uses v-show so it stays in the DOM;
      // assert it is hidden rather than checking wrapper.text()
      const noValuesEl = wrapper.find('[data-test="field-values-panel-no-values-msg"]');
      expect(noValuesEl.exists()).toBe(true);
      expect(noValuesEl.isVisible()).toBe(false);
    });
  });

  // ─── Values list rendering ──────────────────────────────────────────────────

  describe("Values list rendering", () => {
    it("renders one list item per value", () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(3) });
      const items = wrapper.findAll('[data-test="field-values-panel-container"] [data-test]');
      // 3 items — each has a data-test attribute for log-search-subfield-add
      const subfields = items.filter((el) =>
        el.attributes("data-test")?.startsWith("logs-search-subfield-add-"),
      );
      expect(subfields.length).toBe(3);
    });

    it("renders value keys in the list", () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(2) });
      expect(wrapper.text()).toContain("value-1");
      expect(wrapper.text()).toContain("value-2");
    });

    it("renders formatted count via formatLargeNumber", () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(1) });
      expect(wrapper.text()).toContain("10");
    });

    it("renders value label when provided instead of key", () => {
      wrapper = createWrapper({
        fieldValues: {
          isLoading: false,
          values: [{ key: "k1", count: 5, label: "Custom Label" }],
        },
      });
      expect(wrapper.text()).toContain("Custom Label");
    });

    it("shows a multi-line value on one line, its first line, and keeps the full value for the tooltip (U12)", () => {
      wrapper = createWrapper({
        fieldValues: {
          isLoading: false,
          values: [{ key: "k1\nwith\nnewlines", count: 5 }],
        },
      });
      const text = wrapper.findComponent({ name: "OTruncatedText" });
      expect(text.props("truncate")).toBe("middle");
      expect(text.props("text")).toBe("k1\nwith\nnewlines");
      expect(text.text()).toContain("k1…");
      expect(text.text()).not.toContain("newlines\n");
    });

    it("keeps matching the full value of a multi-line value while searching (U12)", async () => {
      wrapper = createWrapper({
        fieldValues: { isLoading: false, values: [{ key: "k1\nwith\nnewlines", count: 5 }] },
      });
      await wrapper.setProps({ fieldValues: { isLoading: true, values: [], errMsg: "" } });
      internals().valueSearchTerm = "newlines";
      await nextTick();
      expect(internals().displayValues).toEqual([{ key: "k1\nwith\nnewlines", count: 5 }]);
    });

    describe("a value cut in the middle", () => {
      const LONG = "payment-service-production-eu-west-1";

      // jsdom has no layout or canvas: a narrow box and a per-character measure make the value cut.
      const mountCut = (showMultiSelect: boolean) => {
        vi.stubGlobal(
          "ResizeObserver",
          class {
            constructor(private readonly callback: ResizeObserverCallback) {}
            observe(target: Element) {
              const entry = { target, contentRect: { width: 25 } } as ResizeObserverEntry;
              this.callback([entry], this as unknown as ResizeObserver);
            }
            unobserve() {}
            disconnect() {}
          },
        );
        // The measuring canvas is shared per module, so the cut is sized for whichever measure it already holds.
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(25);
        wrapper = mount(FieldValuesPanel, {
          props: {
            fieldName: "status",
            fieldValues: { isLoading: false, values: [{ key: LONG, count: 5 }] },
            showMultiSelect,
          },
          attachTo: document.body,
        });
        return wrapper.find(`[data-test="logs-search-subfield-add-status-${LONG}"]`);
      };

      afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      });

      it("keeps the cut value out of the Tab order: the checkbox names it in full", async () => {
        const label = mountCut(true);
        await nextTick();
        const text = label.find('[data-test="field-values-panel-value-text"]');
        expect(text.find(".sr-only").text()).toBe(LONG);
        expect(text.attributes("tabindex")).toBeUndefined();
        const stops = label.findAll('button, [tabindex]:not([tabindex="-1"])');
        expect(stops).toHaveLength(1);
        expect(stops[0].attributes("role")).toBe("checkbox");
        expect(stops[0].attributes("aria-label")).toBe(LONG);
      });

      it("keeps the cut value focusable for its tooltip when there is no checkbox", async () => {
        const label = mountCut(false);
        await nextTick();
        const text = label.find('[data-test="field-values-panel-value-text"]');
        expect(text.find(".sr-only").exists()).toBe(true);
        expect(text.attributes("tabindex")).toBe("0");
      });
    });

    it("puts the count in a fixed-width, right-aligned column of tabular digits (U12)", () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(1) });
      const count = wrapper.find('[data-test="field-values-panel-value-count"]');
      expect(count.classes()).toEqual(
        expect.arrayContaining(["w-12", "shrink-0", "text-right", "tabular-nums"]),
      );
    });

    it("has no copy action in a value row", () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(1) });
      expect(wrapper.find('[data-test^="field-values-panel-copy-"]').exists()).toBe(false);
    });

    it("ticks a value from a click on its row when checkboxes show", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(1) });
      await wrapper.find('[data-test="field-values-panel-value-count"]').trigger("click");
      expect(wrapper.emitted("set-value-filters")![0]).toEqual(["status", ["value-1"], []]);
    });

    it("gives the NUL-keyed missing value a readable test id and still ticks it by its key (N1)", async () => {
      wrapper = createWrapper({
        fieldName: "body_kind",
        fieldValues: { isLoading: false, values: [{ key: "\u0000null", count: 4, label: "null" }] },
      });
      const ids = wrapper.findAll("[data-test]").map((el) => el.attributes("data-test") ?? "");
      expect(ids.some((id) => id.includes("\u0000"))).toBe(false);
      const checkbox = wrapper.findComponent(
        '[data-test="field-values-panel-checkbox-body_kind-__null__"]',
      );
      expect(checkbox.exists()).toBe(true);
      expect(
        wrapper.find('[data-test="logs-search-subfield-add-body_kind-__null__"]').exists(),
      ).toBe(true);
      checkbox.vm.$emit("update:modelValue", true);
      await nextTick();
      expect(wrapper.emitted("set-value-filters")?.[0]).toEqual(["body_kind", ["\u0000null"], []]);
    });

    it("drops a tick the page refused, even though the active values did not change", async () => {
      wrapper = createWrapper({
        fieldName: "user",
        fieldValues: { isLoading: false, values: [{ key: "root", count: 3 }] },
        activeIncludeValues: [],
      });
      const box = () =>
        wrapper.findComponent('[data-test="field-values-panel-checkbox-user-root"]') as VueWrapper;
      box().vm.$emit("update:modelValue", true);
      await nextTick();
      expect(box().props("modelValue")).toBe(true);
      await wrapper.setProps({ activeIncludeValues: [], refusedPicks: 1 });
      expect(box().props("modelValue")).toBe(false);
    });

    it("shows a selected missing value blank, apart from the text null, when the API returns no values", () => {
      wrapper = createWrapper({
        fieldName: "body_kind",
        fieldValues: { isLoading: false, values: [] },
        activeIncludeValues: ["\u0000null", "null"],
      });
      const texts = wrapper
        .findAll('[data-test="field-values-panel-value-text"]')
        .map((el) => el.text());
      expect(texts).toEqual(["", "null"]);
      expect(texts.some((text) => text.includes("\u0000"))).toBe(false);
      expect(wrapper.find('[data-test="field-values-panel-no-count-msg"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="field-values-panel-value-count"]').exists()).toBe(false);
    });
  });

  // ─── Multi-select controls ───────────────────────────────────────────────────

  describe("Multi-select controls", () => {
    it("renders checkboxes when showMultiSelect is true", () => {
      wrapper = createWrapper({ showMultiSelect: true, fieldValues: buildFieldValues(2) });
      expect(wrapper.findAllComponents({ name: "OCheckbox" }).length).toBeGreaterThan(0);
    });

    it("does not render checkboxes when showMultiSelect is false", () => {
      wrapper = createWrapper({ showMultiSelect: false, fieldValues: buildFieldValues(2) });
      expect(wrapper.findAllComponents({ name: "OCheckbox" }).length).toBe(0);
    });

    it("does not render include/exclude buttons when showMultiSelect is false", () => {
      wrapper = createWrapper({ showMultiSelect: false, fieldValues: buildFieldValues(2) });
      expect(
        wrapper.find('[data-test="log-search-subfield-list-equal-status-field-btn"]').exists(),
      ).toBe(false);
    });
  });

  const checkbox = (key: string) =>
    wrapper.find(`[data-test="field-values-panel-checkbox-status-${key}"] [role="checkbox"]`);
  const modeButton = (mode: "include" | "exclude") =>
    wrapper.find(`[data-test="field-values-panel-${mode}-mode-btn"]`);

  describe("One operator per field", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("ticks a value with the include mode", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(2) });
      await checkbox("value-1").trigger("click");
      expect(wrapper.emitted("set-value-filters")![0]).toEqual(["status", ["value-1"], []]);
    });

    it("adds a value ticked in exclude mode to the excluded list", async () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeExcludeValues: ["value-1"],
      });
      await checkbox("value-2").trigger("click");
      expect(wrapper.emitted("set-value-filters")![0]).toEqual([
        "status",
        [],
        ["value-1", "value-2"],
      ]);
    });

    it("flips every ticked value when the mode switches, sending one query", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1", "value-2"],
      });
      await modeButton("exclude").trigger("click");
      await modeButton("include").trigger("click");
      await modeButton("exclude").trigger("click");
      expect(wrapper.emitted("set-value-filters")).toBeFalsy();
      vi.advanceTimersByTime(300);
      expect(wrapper.emitted("set-value-filters")).toEqual([
        ["status", [], ["value-1", "value-2"]],
      ]);
    });

    it("sends nothing when the mode switches with no value ticked", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper({ fieldValues: buildFieldValues(2) });
      await modeButton("exclude").trigger("click");
      vi.advanceTimersByTime(300);
      expect(wrapper.emitted("set-value-filters")).toBeFalsy();
      expect(modeButton("exclude").attributes("aria-pressed")).toBe("true");
    });

    it("colours every ticked value by the mode", () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeExcludeValues: ["value-1", "value-2"],
      });
      for (const key of ["value-1", "value-2"]) {
        expect(checkbox(key).attributes("data-state")).toBe("checked");
        expect(checkbox(key).classes()).toContain("data-[state=checked]:bg-error-500");
      }
      expect(checkbox("value-3").attributes("data-state")).toBe("unchecked");
    });

    it("unticks the last value and removes the field filter", async () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
      });
      await checkbox("value-1").trigger("click");
      expect(wrapper.emitted("remove-field-filter")![0]).toEqual(["status"]);
    });

    it("puts a hand-typed mix of = and != under one operator, as main does", async () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
        activeExcludeValues: ["value-2"],
      });
      expect(modeButton("exclude").attributes("aria-pressed")).toBe("true");
      await checkbox("value-3").trigger("click");
      expect(wrapper.emitted("set-value-filters")![0]).toEqual([
        "status",
        [],
        ["value-1", "value-2", "value-3"],
      ]);
    });

    it("keeps a pending switch when the parent re-renders with the same values", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1", "value-2"],
      });
      await modeButton("exclude").trigger("click");
      await wrapper.setProps({ activeIncludeValues: ["value-1", "value-2"] });
      vi.advanceTimersByTime(300);
      expect(modeButton("exclude").attributes("aria-pressed")).toBe("true");
      expect(wrapper.emitted("set-value-filters")).toEqual([
        ["status", [], ["value-1", "value-2"]],
      ]);
    });

    it("sends one query when a value is ticked right after a switch", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
      });
      await modeButton("exclude").trigger("click");
      await checkbox("value-2").trigger("click");
      vi.advanceTimersByTime(300);
      expect(wrapper.emitted("set-value-filters")).toEqual([
        ["status", [], ["value-1", "value-2"]],
      ]);
    });

    it("sends nothing when the mode is switched and switched back", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
      });
      await modeButton("exclude").trigger("click");
      await modeButton("include").trigger("click");
      vi.advanceTimersByTime(300);
      expect(wrapper.emitted("set-value-filters")).toBeFalsy();
    });

    it("starts in exclude mode when the query excludes values", () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(2),
        activeExcludeValues: ["value-2"],
      });
      expect(modeButton("exclude").attributes("aria-pressed")).toBe("true");
    });

    it("follows the query when the parent re-parses it", async () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
      });
      await wrapper.setProps({ activeIncludeValues: [], activeExcludeValues: ["value-3"] });
      expect(checkbox("value-1").attributes("data-state")).toBe("unchecked");
      expect(checkbox("value-3").attributes("data-state")).toBe("checked");
      expect(modeButton("exclude").attributes("aria-pressed")).toBe("true");
    });
  });

  // ─── Infinite scroll: load-more-values ───────────────────────────────────────

  describe("Infinite scroll: load-more-values", () => {
    // Stands in for the browser: observe() reports the sentinel's current visibility at once.
    let sentinelInView = false;
    const observers: FakeObserver[] = [];

    class FakeObserver {
      observed = new Set<Element>();
      disconnected = false;
      constructor(
        readonly callback: (entries: { isIntersecting: boolean }[]) => void,
        readonly options: IntersectionObserverInit,
      ) {
        observers.push(this);
      }
      observe(el: Element) {
        this.observed.add(el);
        this.callback([{ isIntersecting: sentinelInView }]);
      }
      unobserve(el: Element) {
        this.observed.delete(el);
      }
      disconnect() {
        this.disconnected = true;
        this.observed.clear();
      }
    }

    beforeEach(() => {
      sentinelInView = false;
      observers.length = 0;
      vi.stubGlobal("IntersectionObserver", FakeObserver);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const observer = () => observers[observers.length - 1];
    const showSentinel = () => observer().callback([{ isIntersecting: true }]);
    // Mounts first, then brings the sentinel into view, so the source handler can reach the wrapper.
    const mountInView = async (props: Record<string, unknown>) => {
      wrapper = createWrapper(props);
      sentinelInView = true;
      showSentinel();
      await nextTick();
    };
    const loads = () => wrapper.emitted("load-more-values")?.length ?? 0;
    const skeleton = () => wrapper.find('[data-test="field-values-panel-load-more-skeleton"]');
    const status = () => wrapper.find('[data-test="field-values-panel-load-more-status"]');
    const rows = () => wrapper.findAll('[data-test="field-values-panel-values-list"] > li');

    const page = (extra: Record<string, unknown>) =>
      buildFieldValues(10, { hasMore: true, generation: 1, settled: 1, ...extra });

    // A real source starts the next fetch inside the emit, which bumps the generation.
    let generation = 1;
    const startsFetch = {
      onLoadMoreValues: () => {
        generation += 1;
        return wrapper.setProps({ fieldValues: page({ generation, settled: generation - 1 }) });
      },
    };
    const settle = (extra: Record<string, unknown> = {}) =>
      wrapper.setProps({ fieldValues: page({ generation, settled: generation, ...extra }) });

    beforeEach(() => {
      generation = 1;
    });

    it("renders no load-more button", () => {
      wrapper = createWrapper({ fieldValues: page({}) });
      expect(wrapper.find('[data-test="log-search-subfield-load-more-status"]').exists()).toBe(
        false,
      );
    });

    it("watches a sentinel after the last value inside the values scroller, with no prefetch margin", () => {
      wrapper = createWrapper({ fieldValues: page({}) });
      const scroller = wrapper.find('[data-test="field-values-panel-scroll"]').element;
      const sentinel = wrapper.find('[data-test="field-values-panel-load-more-sentinel"]').element;
      const list = wrapper.find('[data-test="field-values-panel-values-list"]').element;
      expect(observer().options.root).toBe(scroller);
      expect(observer().options.rootMargin).toBeUndefined();
      expect(observer().observed.has(sentinel)).toBe(true);
      expect(list.compareDocumentPosition(sentinel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    it("loads the next page when the sentinel comes into view and more values exist", async () => {
      wrapper = createWrapper({ fieldValues: page({}), ...startsFetch });
      showSentinel();
      await nextTick();
      expect(wrapper.emitted("load-more-values")).toEqual([["status"]]);
    });

    it("does not load when there are no more values", () => {
      wrapper = createWrapper({ fieldValues: page({ hasMore: false }) });
      showSentinel();
      expect(loads()).toBe(0);
    });

    it("does not load again while a page is loading", async () => {
      wrapper = createWrapper({ fieldValues: page({}), ...startsFetch });
      showSentinel();
      await nextTick();
      showSentinel();
      await wrapper.setProps({ fieldValues: page({ generation: 2 }) });
      showSentinel();
      expect(loads()).toBe(1);
    });

    it("does not load while the list is being refetched or a fetch is still streaming", async () => {
      wrapper = createWrapper({ fieldValues: page({ isLoading: true }) });
      showSentinel();
      await wrapper.setProps({ fieldValues: page({ settled: undefined }) });
      showSentinel();
      expect(loads()).toBe(0);
    });

    it("keeps loading pages while the first ones do not fill the scroller", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      expect(loads()).toBe(1);
      await settle();
      await nextTick();
      expect(loads()).toBe(2);
      sentinelInView = false;
      await settle();
      await nextTick();
      expect(loads()).toBe(2);
    });

    it("loads the page a fetch still streaming was holding back once it settles", async () => {
      await mountInView({ fieldValues: page({ settled: undefined }), ...startsFetch });
      expect(loads()).toBe(0);
      await wrapper.setProps({ fieldValues: page({}) });
      await nextTick();
      expect(loads()).toBe(1);
    });

    it("stops auto-loading after a failed page until the user scrolls again", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      await settle({ errMsg: "failed" });
      await nextTick();
      showSentinel();
      expect(loads()).toBe(1);
      expect(wrapper.find('[data-test="field-values-panel-load-error"]').text()).toContain(
        "failed",
      );
      await wrapper.find('[data-test="field-values-panel-scroll"]').trigger("scroll");
      await nextTick();
      expect(loads()).toBe(2);
    });

    it("offers Retry on a failed page, which asks for it again without a scroll", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      await settle({ errMsg: "failed" });
      await nextTick();
      expect(loads()).toBe(1);
      await wrapper.find('[data-test="field-values-panel-load-more-retry"]').trigger("click");
      await nextTick();
      expect(loads()).toBe(2);
    });

    it("offers no Retry when the failed answer left no next page to ask for", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      await settle({ errMsg: "failed", hasMore: false });
      await nextTick();
      expect(wrapper.find('[data-test="field-values-panel-load-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="field-values-panel-load-more-retry"]').exists()).toBe(false);
    });

    it("pauses auto-loading after three full pages that add no values, until the user scrolls", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      for (let i = 0; i < 3; i++) {
        await settle();
        await nextTick();
      }
      showSentinel();
      expect(loads()).toBe(3);
      await wrapper.find('[data-test="field-values-panel-scroll"]').trigger("scroll");
      await nextTick();
      expect(loads()).toBe(4);
    });

    it("keeps auto-loading while each page adds values", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      for (let i = 1; i <= 4; i++) {
        await settle({ values: buildFieldValues(10 + i).values });
        await nextTick();
      }
      expect(loads()).toBe(5);
    });

    it("resumes auto-loading when the list is refetched after a failed page", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      await settle({ errMsg: "failed" });
      await nextTick();
      expect(loads()).toBe(1);
      await wrapper.setProps({ fieldValues: page({ generation: 5, settled: 5 }) });
      await nextTick();
      expect(loads()).toBe(2);
    });

    it("stops auto-loading when the source starts no fetch for the page", async () => {
      await mountInView({ fieldValues: page({}) });
      await nextTick();
      showSentinel();
      expect(loads()).toBe(1);
      expect(skeleton().exists()).toBe(false);
    });

    it("loads the next page when keyboard focus reaches the last value", async () => {
      wrapper = createWrapper({ fieldValues: page({}), ...startsFetch });
      await rows().at(0)!.trigger("focusin");
      expect(loads()).toBe(0);
      await rows().at(-1)!.trigger("focusin");
      expect(loads()).toBe(1);
    });

    it("loads from keyboard focus even after a failed page", async () => {
      await mountInView({ fieldValues: page({}), ...startsFetch });
      await settle({ errMsg: "failed" });
      await rows().at(-1)!.trigger("focusin");
      expect(loads()).toBe(2);
    });

    it("does not load from keyboard focus when there are no more values", async () => {
      wrapper = createWrapper({ fieldValues: page({ hasMore: false }) });
      await rows().at(-1)!.trigger("focusin");
      expect(loads()).toBe(0);
    });

    it("announces the load politely and shows three placeholder rows after the list (L1)", async () => {
      wrapper = createWrapper({ fieldValues: page({}), ...startsFetch });
      expect(status().attributes("aria-live")).toBe("polite");
      expect(status().attributes("role")).toBe("status");
      expect(status().classes()).toContain("sr-only");
      expect(status().text()).toBe("");
      expect(skeleton().exists()).toBe(false);
      showSentinel();
      await nextTick();
      expect(status().text()).toBe("Loading more…");
      expect(skeleton().findAll(":scope > div")).toHaveLength(3);
      const list = wrapper.find('[data-test="field-values-panel-values-list"]').element;
      expect(list.compareDocumentPosition(skeleton().element)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      sentinelInView = false;
      await settle();
      expect(status().text()).toBe("");
      expect(skeleton().exists()).toBe(false);
    });

    it("dims the values it keeps while a refetch runs, and marks the list busy (X3)", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(3, { isLoading: true }) });
      const list = wrapper.find('[data-test="field-values-panel-scroll"]');
      expect(list.classes()).toContain("opacity-60");
      expect(list.attributes("aria-busy")).toBe("true");
      expect(wrapper.findAll('[data-test="field-values-panel-value-text"]')).toHaveLength(3);
      await wrapper.setProps({ fieldValues: buildFieldValues(3) });
      expect(list.classes()).not.toContain("opacity-60");
      expect(list.attributes("aria-busy")).toBeUndefined();
    });

    it("stops waiting when the last page adds no values", async () => {
      wrapper = createWrapper({ fieldValues: page({}), ...startsFetch });
      showSentinel();
      await nextTick();
      await wrapper.setProps({ fieldValues: page({ generation: 2 }) });
      expect(skeleton().exists()).toBe(true);
      await settle({ hasMore: false });
      expect(skeleton().exists()).toBe(false);
      showSentinel();
      expect(loads()).toBe(1);
    });

    it("keeps waiting while one stream has grown the list and another is still running", async () => {
      wrapper = createWrapper({ fieldValues: page({}), ...startsFetch });
      showSentinel();
      await nextTick();
      await wrapper.setProps({
        fieldValues: buildFieldValues(15, { hasMore: true, generation: 2, settled: 1 }),
      });
      expect(skeleton().exists()).toBe(true);
      await wrapper.setProps({
        fieldValues: buildFieldValues(18, { hasMore: true, generation: 2, settled: 2 }),
      });
      expect(skeleton().exists()).toBe(false);
    });

    it("keeps waiting while only an earlier fetch has settled", async () => {
      wrapper = createWrapper({
        fieldValues: page({ generation: 1, settled: undefined }),
        ...startsFetch,
      });
      await wrapper.setProps({ fieldValues: page({}) });
      showSentinel();
      await nextTick();
      await wrapper.setProps({ fieldValues: page({ generation: 2, settled: 1 }) });
      expect(skeleton().exists()).toBe(true);
    });

    it("keeps focus on the last value it loaded from while new rows append below", async () => {
      wrapper = mount(FieldValuesPanel, {
        props: { fieldName: "status", fieldValues: page({}), ...startsFetch },
        attachTo: document.body,
      });
      (checkbox("value-10").element as HTMLElement).focus();
      await rows().at(-1)!.trigger("focusin");
      await wrapper.setProps({
        fieldValues: buildFieldValues(12, { hasMore: false, generation: 2, settled: 2 }),
      });
      expect(loads()).toBe(1);
      expect(rows()).toHaveLength(12);
      expect(document.activeElement).toBe(checkbox("value-10").element);
    });

    it("disconnects the observer when the list closes", () => {
      wrapper = createWrapper({ fieldValues: page({}) });
      const current = observer();
      wrapper.unmount();
      expect(current.disconnected).toBe(true);
    });
  });

  // ─── Multi-select action bar ─────────────────────────────────────────────────

  describe("Multi-select action bar", () => {
    it("is hidden when no values are selected", () => {
      wrapper = createWrapper({ showMultiSelect: true, fieldValues: buildFieldValues(3) });
      expect(wrapper.find(".selection-count").exists()).toBe(false);
    });

    it("counts included and excluded values together", () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
        activeExcludeValues: ["value-2"],
      });
      expect(wrapper.find(".selection-count").text()).toContain("2 selected");
    });

    it("clears both lists and drops the field's filter", async () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
        activeExcludeValues: ["value-2"],
      });
      await wrapper.find('[data-test="field-values-panel-clear-selection-btn"]').trigger("click");
      expect(internals().selectedValues).toEqual([]);
      expect(wrapper.emitted("remove-field-filter")![0]).toEqual(["status"]);
    });

    it("gives the clear button and both mode buttons a tooltip with their label (U11)", () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(3),
        activeIncludeValues: ["value-1"],
      });
      for (const selector of [
        '[data-test="field-values-panel-clear-selection-btn"]',
        '[data-test="field-values-panel-include-mode-btn"]',
        '[data-test="field-values-panel-exclude-mode-btn"]',
      ]) {
        const button = wrapper.find(selector);
        expect(button.attributes("title")).toBeUndefined();
        expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
          button.attributes("aria-label"),
        );
      }
    });
  });

  // ─── Value search ────────────────────────────────────────────────────────────

  describe("Value search (U5)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const valuesList = () =>
      wrapper.find('[data-test="field-values-panel-values-list"]').element
        .parentElement as HTMLElement;

    it("sends a search after the pause and its clearing at once", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(3) });
      internals().valueSearchTerm = "val";
      await nextTick();
      expect(wrapper.emitted("search-field-values")).toBeFalsy();
      vi.advanceTimersByTime(300);
      expect(wrapper.emitted("search-field-values")![0]).toEqual(["status", "val"]);
      internals().valueSearchTerm = "";
      await nextTick();
      expect(wrapper.emitted("search-field-values")![1]).toEqual(["status", ""]);
    });

    it("sends nothing for a term cleared before it was sent", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(3) });
      internals().valueSearchTerm = "val";
      await nextTick();
      internals().valueSearchTerm = "";
      await nextTick();
      vi.advanceTimersByTime(300);
      expect(wrapper.emitted("search-field-values")).toBeFalsy();
    });

    it("keeps the scroll where it is on a load more after a term cleared before it was sent", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(30) });
      valuesList().scrollTop = 0;
      internals().valueSearchTerm = "val";
      await nextTick();
      internals().valueSearchTerm = "";
      await nextTick();
      vi.advanceTimersByTime(300);
      valuesList().scrollTop = 200;
      await wrapper.setProps({ fieldValues: buildFieldValues(40) });
      await nextTick();
      expect(valuesList().scrollTop).toBe(200);
    });

    it("puts the values list back at its scroll position once the search is cleared", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(30) });
      valuesList().scrollTop = 120;
      internals().valueSearchTerm = "value-2";
      await nextTick();
      vi.advanceTimersByTime(300);
      await wrapper.setProps({ fieldValues: buildFieldValues(2) });
      valuesList().scrollTop = 0;
      internals().valueSearchTerm = "";
      await nextTick();
      await wrapper.setProps({ fieldValues: buildFieldValues(30) });
      await nextTick();
      expect(valuesList().scrollTop).toBe(120);
    });
  });

  // ─── Search bar (showValueSearch) ───────────────────────────────────────────

  describe("Value search bar", () => {
    it("hides search bar when there are no values", () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(0),
      });
      expect(wrapper.find(".value-search-container").exists()).toBe(false);
    });

    it("shows search bar when values exist even below defaultValuesCount", () => {
      wrapper = createWrapper({
        defaultValuesCount: 10,
        fieldValues: buildFieldValues(5),
      });
      expect(wrapper.find(".value-search-container").exists()).toBe(true);
    });

    it("keeps search bar visible when searching returns no values but cache exists", async () => {
      wrapper = createWrapper({
        fieldValues: buildFieldValues(2),
      });
      await nextTick();
      await wrapper.setProps({
        fieldValues: {
          isLoading: false,
          values: [],
          errMsg: "",
        },
      });
      await nextTick();
      expect(wrapper.find(".value-search-container").exists()).toBe(true);
    });
  });

  // ─── displayValues computed ──────────────────────────────────────────────────

  describe("displayValues computed", () => {
    it("returns fieldValues.values when not loading or no searchTerm", () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(3) });
      expect(internals().displayValues).toHaveLength(3);
    });

    it("returns empty array when fieldValues is undefined", () => {
      wrapper = createWrapper({ fieldValues: undefined });
      expect(internals().displayValues).toEqual([]);
    });

    it("returns locally filtered cache while loading with a search term", async () => {
      wrapper = createWrapper({
        defaultValuesCount: 2,
        fieldValues: { isLoading: true, values: [], errMsg: "" },
      });
      // Pre-populate cache
      internals().cachedValues = [
        { key: "error", count: 5 },
        { key: "info", count: 10 },
        { key: "warning", count: 3 },
      ];
      internals().valueSearchTerm = "error";
      await nextTick();
      const display = internals().displayValues;
      expect(display).toHaveLength(1);
      expect(display[0].key).toBe("error");
    });

    it("keeps the values a refresh left on screen over the unfiltered cache", async () => {
      wrapper = createWrapper({ fieldValues: buildFieldValues(3) });
      await wrapper.find("input").setValue("value");
      const kept = [{ key: "value-9", count: 7 }];
      await wrapper.setProps({ fieldValues: { isLoading: true, values: kept, errMsg: "" } });
      expect(internals().displayValues).toEqual(kept);
    });
  });

  // ─── Cache watch ─────────────────────────────────────────────────────────────

  describe("cachedValues watcher", () => {
    it("caches incoming values when valueSearchTerm is empty", async () => {
      const fieldValues = buildFieldValues(2);
      wrapper = createWrapper({ fieldValues });
      // The watch triggers when fieldValues.values changes
      await wrapper.setProps({
        fieldValues: {
          isLoading: false,
          values: [{ key: "new-val", count: 99 }],
          errMsg: "",
        },
      });
      await nextTick();
      // cachedValues should contain the new value
      expect(internals().cachedValues).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: "new-val" })]),
      );
    });
  });

  // ─── Theme prop ──────────────────────────────────────────────────────────────

  describe("Theme-aware styling", () => {
    it("accepts 'dark' theme without errors", () => {
      wrapper = createWrapper({ theme: "dark", fieldValues: buildFieldValues(1) });
      expect(wrapper.exists()).toBe(true);
    });

    it("accepts 'light' theme without errors", () => {
      wrapper = createWrapper({ theme: "light", fieldValues: buildFieldValues(1) });
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("Counts status", () => {
    const list = () => wrapper.find('[data-test="field-values-panel-scroll"]');
    const hint = () => wrapper.find('[data-test="field-values-panel-filter-mode-bar"]').text();

    it("looks as before without a status", () => {
      wrapper = createWrapper();
      expect(hint()).toContain("Select Filter");
      expect(list().classes()).not.toContain("opacity-60");
      expect(wrapper.find('[data-test="field-values-panel-status-text"]').exists()).toBe(false);
    });

    it.each([
      ["stale", "Counts from an earlier run"],
      ["refreshing", "Updating counts…"],
      ["failed", "Couldn't update counts"],
    ])("dims the values and names the %s state in the filter bar", (status, text) => {
      wrapper = createWrapper({ status });
      expect(wrapper.find('[data-test="field-values-panel-status-text"]').text()).toBe(text);
      expect(hint()).not.toContain("Select Filter");
      expect(list().classes()).toContain("opacity-60");
      expect(wrapper.findAll('[data-test="field-values-panel-value-text"]')).toHaveLength(3);
    });

    it.each([
      ["stale", "Counts from an earlier run"],
      ["refreshing", "Updating counts…"],
      ["failed", "Couldn't update counts"],
    ])("names the %s state of a field without tick boxes, beside its info", (status, text) => {
      wrapper = createWrapper({
        status,
        showMultiSelect: false,
        activeIncludeValues: ["value-1"],
        info: { text: "note", testId: "values-info" },
      });
      expect(wrapper.findAll('[data-test="field-values-panel-status-text"]')).toHaveLength(1);
      expect(wrapper.find('[data-test="field-values-panel-status-text"]').text()).toBe(text);
      expect(wrapper.findAll('[data-test="values-info"]')).toHaveLength(1);
      for (const part of ["filter-mode-toggle", "selection-count", "clear-selection-btn"]) {
        expect(wrapper.find(`[data-test="field-values-panel-${part}"]`).exists()).toBe(false);
      }
    });

    it("keeps a failed recount's old counts with no error row below them", () => {
      wrapper = createWrapper({
        status: "failed",
        fieldValues: buildFieldValues(3, { errMsg: "failed", hasMore: true }),
      });
      expect(wrapper.find('[data-test="field-values-panel-load-error"]').exists()).toBe(false);
      expect(list().classes()).toContain("opacity-60");
    });

    it("still shows a failed next page on a field whose counts are only stale", () => {
      wrapper = createWrapper({
        status: "stale",
        fieldValues: buildFieldValues(3, { errMsg: "failed", hasMore: true }),
      });
      expect(wrapper.find('[data-test="field-values-panel-load-error"]').exists()).toBe(true);
    });

    it("shows the selection count beside the status text, never in place of it", () => {
      wrapper = createWrapper({ status: "stale", activeIncludeValues: ["value-1"] });
      expect(wrapper.find('[data-test="field-values-panel-selection-count"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="field-values-panel-status-text"]').text()).toBe(
        "Counts from an earlier run",
      );
    });
  });

  describe("Search text kept by the source", () => {
    const box = () => wrapper.find("input").element as HTMLInputElement;
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("opens with the text the list is filtered by, even over an empty list, and sends nothing", () => {
      wrapper = createWrapper({ searchTerm: "abc", fieldValues: buildFieldValues(0) });
      expect(box().value).toBe("abc");
      vi.advanceTimersByTime(500);
      expect(wrapper.emitted("search-field-values")).toBeUndefined();
    });

    it("asks for the whole list again when the restored text is cleared", async () => {
      wrapper = createWrapper({ searchTerm: "abc" });
      await wrapper.find("input").setValue("");
      expect(wrapper.emitted("search-field-values")).toEqual([["status", ""]]);
    });

    it("follows the source back to an earlier text without searching again", async () => {
      wrapper = createWrapper({ searchTerm: "abc" });
      await wrapper.find("input").setValue("abcd");
      await wrapper.setProps({ searchTerm: "ab" });
      expect(box().value).toBe("ab");
      vi.advanceTimersByTime(500);
      await nextTick();
      expect(wrapper.emitted("search-field-values")).toBeUndefined();
    });
  });
});
