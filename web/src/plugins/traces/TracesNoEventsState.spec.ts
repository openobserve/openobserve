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
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { reactive, defineComponent, h } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

vi.mock("@/components/ai-assistant/entry/AiEntryButton.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "AiEntryButton",
      props: { dataTest: String, label: String, build: Function },
      setup: (props) => () => h("button", { "data-test": props.dataTest }, props.label),
    }),
  };
});

// ---------------------------------------------------------------------------
// Reactive mock — mutated directly in tests; vi.mock factory closes over it.
// ---------------------------------------------------------------------------
const mockSearchObj = reactive({
  data: {
    editorValue: "",
    datetime: {
      startTime: Date.now() - 3600000,
      endTime: Date.now(),
      relativeTimePeriod: "15m",
      type: "relative" as "relative" | "absolute",
    },
    stream: {
      selectedStream: [] as { label: string; value: string }[],
    },
    streamResults: {
      list: [] as {
        name: string;
        stats?: { doc_time_min: number; doc_time_max: number };
      }[],
    },
  },
});

const buildTracingQueryPrompt = vi.hoisted(() => vi.fn((input: unknown) => input));
vi.mock("@/utils/assistant/prompts", () => ({ buildTracingQueryPrompt }));

// vi.mock() is hoisted by Vitest — the component receives the mock before
// the real useTraces module is ever imported.
vi.mock("@/composables/useTraces", () => ({
  default: () => ({ searchObj: mockSearchObj }),
}));

import TracesNoEventsState from "./TracesNoEventsState.vue";

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

/**
 * Renders all named slots so slot-projected content is visible to assertions.
 */
const OEmptyStateStub = defineComponent({
  name: "OEmptyState",
  setup(_, { slots }) {
    return () =>
      h("div", { "data-test": "o-empty-state" }, [
        slots.title?.(),
        slots.description?.(),
        slots.actions?.(),
        slots.extra?.(),
      ]);
  },
});

/**
 * Renders the sublabel as text content (so we can assert on it) and
 * forwards the data-test attribute from the parent binding.
 * Emits "click" on click so jump-to-stream-data tests work.
 */
const EmptyStateActionCardStub = defineComponent({
  name: "EmptyStateActionCard",
  props: ["icon", "label", "sublabel"],
  inheritAttrs: false,
  emits: ["click"],
  setup(props, { attrs, emit: emitFn }) {
    return () =>
      h(
        "div",
        {
          "data-test": (attrs as Record<string, unknown>)["data-test"],
          onClick: () => emitFn("click"),
        },
        String(props.sublabel ?? ""),
      );
  },
});

// ---------------------------------------------------------------------------
// Mount factories
// ---------------------------------------------------------------------------
function mountComponent() {
  return mount(TracesNoEventsState, {
    global: {
      plugins: [i18n],
      stubs: {
        OEmptyState: OEmptyStateStub,
        EmptyStateActionCard: EmptyStateActionCardStub,
      },
    },
  });
}

/** Used by jump-to-stream-data and ask-ai tests: the store is required because
 *  jumpTargetSublabel reads store.state.timezone. */
function mountComponentWithStore(props: Record<string, unknown> = {}) {
  return mount(TracesNoEventsState, {
    props,
    global: {
      plugins: [i18n, store],
      stubs: {
        OEmptyState: OEmptyStateStub,
        EmptyStateActionCard: EmptyStateActionCardStub,
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------
describe("TracesNoEventsState", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    mockSearchObj.data.editorValue = "";
    mockSearchObj.data.stream.selectedStream = [];
    mockSearchObj.data.streamResults.list = [];
    mockSearchObj.data.datetime.type = "relative";
    mockSearchObj.data.datetime.relativeTimePeriod = "15m";
    wrapper = mountComponent();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Rendering
  // -------------------------------------------------------------------------
  describe("initial render", () => {
    it("should render without errors", () => {
      expect(wrapper.exists()).toBe(true);
    });

    it("names a calendar period in the no-events message, never as a NaN count", async () => {
      wrapper.unmount();
      mockSearchObj.data.datetime.relativeTimePeriod = "calendar:month:-1";
      wrapper = mountComponent();
      expect(wrapper.text()).toContain("Last month");
      expect(wrapper.text()).not.toContain("NaN");
    });

    it("should NOT render any expand range card (feature removed)", () => {
      expect(wrapper.find('[data-test="traces-no-events-expand-range-card"]').exists()).toBe(false);
    });

    it("should NOT render any remove filter card (removed from traces)", () => {
      expect(wrapper.find('[data-test="traces-no-events-remove-filter-card"]').exists()).toBe(
        false,
      );
    });

    it("should NOT render the expand range card when a filter is applied", async () => {
      mockSearchObj.data.editorValue = "service_name = 'frontend'";
      await flushPromises();

      expect(wrapper.find('[data-test="traces-no-events-expand-range-card"]').exists()).toBe(false);
      // and definitely no remove-filter card either
      expect(wrapper.find('[data-test="traces-no-events-remove-filter-card"]').exists()).toBe(
        false,
      );
    });
  });

  // -------------------------------------------------------------------------
  // 2. Ask AI door
  // -------------------------------------------------------------------------
  describe("ask-ai door", () => {
    const DOOR = '[data-test="ai-entry-empty-result-troubleshoot"]';

    it("should render the door when there are no stream stats", async () => {
      // streamResults.list is empty -> streamDocTimeRange undefined ->
      // jumpTarget null, so the door shows.
      const localWrapper = mountComponentWithStore();
      for (let i = 0; i < 3; i++) {
        await vi.dynamicImportSettled();
        await flushPromises();
      }
      expect(localWrapper.find(DOOR).exists()).toBe(true);

      localWrapper.unmount();
    });

    it("should NOT render the Ask AI button when the window is out of range (jumpTarget active)", async () => {
      // A window entirely before the stream's data range → jumpTarget is set,
      // so the Ask AI button is suppressed in favour of the jump card.
      mockSearchObj.data.stream.selectedStream = { value: "default" } as any;
      mockSearchObj.data.streamResults.list = [
        { name: "default", stats: { doc_time_min: 5_000_000, doc_time_max: 10_000_000 } },
      ];
      mockSearchObj.data.datetime = {
        type: "absolute",
        startTime: 100_000_000,
        endTime: 200_000_000,
        relativeTimePeriod: "",
      };
      const localWrapper = mountComponentWithStore();
      await flushPromises();

      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        true,
      );
      expect(localWrapper.find(DOOR).exists()).toBe(false);

      localWrapper.unmount();
    });
  });

  // -------------------------------------------------------------------------
  // 3. Parent-provided range (authoritative props win over streamResults)
  // -------------------------------------------------------------------------
  describe("parent-provided streamDocTimeRange / queryWindowUs", () => {
    it("renders the jump card from props even when streamResults has no stats", async () => {
      // Production scenario: streamResults.list carries no stats, but the parent
      // (traces Index) supplies the authoritative range via props.
      mockSearchObj.data.streamResults.list = [];
      const localWrapper = mountComponentWithStore({
        streamDocTimeRange: { min: 1_000_000, max: 10_000_000 },
        // Window is entirely AFTER the data → out of range → jump.
        queryWindowUs: { start: 100_000_000, end: 200_000_000 },
      });
      await flushPromises();

      const card = localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]');
      expect(card.exists()).toBe(true);

      localWrapper.unmount();
    });

    it("emits jump-to-stream-data with a 15-min window ending at doc_time_max from props", async () => {
      const FIFTEEN_MINS_US = 15 * 60 * 1_000_000;
      const END_NUDGE_US = 1_000_000;
      const max = 50_000_000_000;
      const localWrapper = mountComponentWithStore({
        streamDocTimeRange: { min: 1_000_000, max },
        queryWindowUs: { start: max + 100_000_000, end: max + 200_000_000 },
      });
      await flushPromises();

      await localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').trigger("click");

      expect(localWrapper.emitted("jump-to-stream-data")![0]).toEqual([
        max - FIFTEEN_MINS_US,
        max + END_NUDGE_US,
      ]);

      localWrapper.unmount();
    });

    it("renders the jump card when the window overlaps the data but no filter is applied (gap)", async () => {
      // No filter + zero results means the data sits in a gap of the selected
      // window, so we offer a jump to the most recent data.
      mockSearchObj.data.editorValue = "";
      const localWrapper = mountComponentWithStore({
        streamDocTimeRange: { min: 1_000_000, max: 100_000_000 },
        // Window sits inside the data range → overlap, but no records here.
        queryWindowUs: { start: 10_000_000, end: 90_000_000 },
      });
      await flushPromises();

      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        true,
      );

      localWrapper.unmount();
    });

    it("does NOT render the jump card when the window overlaps the data and a filter is applied", async () => {
      // A filter — not the range — is excluding records, so jumping won't help.
      mockSearchObj.data.editorValue = "service_name='api'";
      const localWrapper = mountComponentWithStore({
        streamDocTimeRange: { min: 1_000_000, max: 100_000_000 },
        queryWindowUs: { start: 10_000_000, end: 90_000_000 },
      });
      await flushPromises();

      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        false,
      );
      // Expand-range card was removed from the component — it should not be present.
      expect(localWrapper.find('[data-test="traces-no-events-expand-range-card"]').exists()).toBe(
        false,
      );

      localWrapper.unmount();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Stale stream stats (doc_time_max lags behind live data)
  // -------------------------------------------------------------------------
  describe("stale stream stats", () => {
    const FOUR_DAYS_US = 4 * 24 * 60 * 60 * 1_000_000;
    const FIFTEEN_MINS_US = 15 * 60 * 1_000_000;
    const windowEnd = 1_800_000_000_000_000;
    const staleProps = {
      // Stats say the last data is 4 days before a 15-minute window.
      streamDocTimeRange: { min: 1_000_000, max: windowEnd - FIFTEEN_MINS_US - FOUR_DAYS_US },
      queryWindowUs: { start: windowEnd - FIFTEEN_MINS_US, end: windowEnd },
    };

    it("asks to relax filters with Ask AI and no jump card when a filter is applied, even if stats lag", async () => {
      mockSearchObj.data.editorValue = "service_name='api'";
      const localWrapper = mountComponentWithStore(staleProps);
      for (let i = 0; i < 3; i++) {
        await vi.dynamicImportSettled();
        await flushPromises();
      }

      const descWithFilters = i18n.global
        .t("traces.noEvents.descWithFilters")
        .replace(/<[^>]+>/g, "");
      expect(localWrapper.text()).toContain(descWithFilters);
      expect(localWrapper.text()).not.toContain(i18n.global.t("traces.noEvents.descOutOfRange"));
      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        false,
      );
      expect(localWrapper.find('[data-test="ai-entry-empty-result-troubleshoot"]').exists()).toBe(
        true,
      );

      localWrapper.unmount();
    });

    it("still offers the jump card when no filter is applied and stats lag", async () => {
      mockSearchObj.data.editorValue = "";
      const localWrapper = mountComponentWithStore(staleProps);
      await flushPromises();

      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        true,
      );
      expect(localWrapper.text()).toContain(i18n.global.t("traces.noEvents.descOutOfRange"));

      localWrapper.unmount();
    });

    it("offers the jump card with a filter when the window ends before the stream's first record", async () => {
      mockSearchObj.data.editorValue = "service_name='api'";
      const localWrapper = mountComponentWithStore({
        streamDocTimeRange: { min: windowEnd, max: windowEnd + FOUR_DAYS_US },
        queryWindowUs: {
          start: windowEnd - FOUR_DAYS_US - FIFTEEN_MINS_US,
          end: windowEnd - FOUR_DAYS_US,
        },
      });
      await flushPromises();

      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        true,
      );
      expect(localWrapper.text()).toContain(i18n.global.t("traces.noEvents.descOutOfRange"));

      localWrapper.unmount();
    });

    it("asks to relax filters when a filter is applied and there are no stream stats", async () => {
      mockSearchObj.data.editorValue = "service_name='api'";
      mockSearchObj.data.streamResults.list = [];
      const localWrapper = mountComponentWithStore();
      await flushPromises();

      const descWithFilters = i18n.global
        .t("traces.noEvents.descWithFilters")
        .replace(/<[^>]+>/g, "");
      expect(localWrapper.text()).toContain(descWithFilters);
      expect(localWrapper.find('[data-test="traces-no-events-jump-to-data-card"]').exists()).toBe(
        false,
      );

      localWrapper.unmount();
    });
  });

  describe("query execution warning", () => {
    it("shows the Logs warning banner with the server text above the empty state", () => {
      const local = mountComponentWithStore({
        functionError: "Arrow error: Divide by zero error",
      });
      const banner = local.find('[data-test="traces-no-events-query-error"]');
      expect(banner.exists()).toBe(true);
      expect(banner.text()).toContain(i18n.global.t("logs.noEvents.queryWarning"));
      expect(banner.text()).toContain("Divide by zero");
      expect(local.find('[data-test="o-empty-state"]').text()).toContain(
        i18n.global.t("traces.noEvents.title"),
      );
      local.unmount();
    });

    it("troubleshoots the function error under the banner, even with a jump to data", async () => {
      const local = mountComponentWithStore({
        functionError: "Arrow error: Divide by zero error",
        streamDocTimeRange: { min: 1_000_000, max: 10_000_000 },
        queryWindowUs: { start: 100_000_000, end: 200_000_000 },
      });
      for (let i = 0; i < 3; i++) {
        await vi.dynamicImportSettled();
        await flushPromises();
      }
      const door = local.find('[data-test="ai-entry-query-error-troubleshoot"]');
      expect(door.text()).toBe(i18n.global.t("assistant.entry.troubleshootQuery"));
      expect(local.find('[data-test="ai-entry-empty-result-troubleshoot"]').exists()).toBe(false);
      await local.findComponent({ name: "AiEntryButton" }).props("build")();
      expect(buildTracingQueryPrompt).toHaveBeenLastCalledWith(
        expect.objectContaining({ error: "Arrow error: Divide by zero error" }),
      );
      local.unmount();
    });

    it("shows no banner without a function error", () => {
      expect(wrapper.find('[data-test="traces-no-events-query-error"]').exists()).toBe(false);
      const local = mountComponentWithStore({ functionError: "" });
      expect(local.find('[data-test="traces-no-events-query-error"]').exists()).toBe(false);
      local.unmount();
    });
  });
});
