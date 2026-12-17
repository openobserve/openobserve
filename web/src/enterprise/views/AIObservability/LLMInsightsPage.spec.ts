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
//
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from "vitest";
import { defineComponent, onMounted, reactive } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import type * as I18n from "@/types/i18n";

const route = { query: {} as Record<string, string> };
const replace = vi.fn((_to: { query: Record<string, string> }) => Promise.resolve());
vi.mock("vue-router", () => ({ useRoute: () => route, useRouter: () => ({ replace }) }));
// The date controller keeps the URL's org in step with the store's when it writes the URL.
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "default" } } }),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

// Like DateTime: the picker seeds itself from `dateState` in its own onMounted, which runs
// before the page's, and replays that window as a date-change.
const pickerSeed: { value: Record<string, unknown> | null } = { value: null };
vi.mock("@/enterprise/components/AIObservability/AiPageShell.vue", () => ({
  default: defineComponent({
    name: "AiPageShell",
    props: { dateState: Object, isLoading: Boolean, cancellable: Boolean, back: Object },
    emits: ["date-change", "refresh", "cancel"],
    setup(props, { emit }) {
      onMounted(() => {
        pickerSeed.value = { ...props.dateState };
        emit("date-change", { ...props.dateState, userChangedValue: false });
      });
    },
    template: "<div><slot name='title' /><slot /></div>",
  }),
}));

// What the page drives on the dashboard. A load never settles here, so it is in flight until cancelled.
const dashboard = reactive({
  refresh: vi.fn((_start?: number, _end?: number) => new Promise<void>(() => {})),
  cancel: vi.fn(),
  compareMode: false,
  comparePair: null as { a: string; b: string } | null,
  exitCompareMode: vi.fn(),
});
vi.mock("@/plugins/traces/LLMInsightsDashboard.vue", () => ({
  default: defineComponent({
    name: "LLMInsightsDashboard",
    emits: ["refresh"],
    setup(_, { expose }) {
      expose(dashboard);
    },
    template: "<div />",
  }),
}));

const SAVED = {
  valueType: "absolute",
  startTime: 1_000_000,
  endTime: 2_000_000,
  relativeTimePeriod: null,
};

async function mountPage(query: Record<string, string>) {
  route.query = query;
  // The shared date state is a module singleton loaded from localStorage at import, so each
  // test re-imports the page to load the range it saved.
  vi.resetModules();
  const Page = (await import("./LLMInsightsPage.vue")).default;
  return mount(Page);
}

beforeEach(() => {
  pickerSeed.value = null;
  replace.mockClear();
  dashboard.refresh.mockClear();
  dashboard.cancel.mockClear();
  dashboard.exitCompareMode.mockClear();
  dashboard.compareMode = false;
  dashboard.comparePair = null;
  localStorage.setItem("aiObservability:dateRange", JSON.stringify(SAVED));
});

describe("LLMInsightsPage deep link over a saved date range", () => {
  it("seeds the picker and the URL with the link's from/to", async () => {
    await mountPage({ from: "5000000", to: "9000000", stream: "agent_e2e" });
    expect(pickerSeed.value).toMatchObject({
      valueType: "absolute",
      startTime: 5_000_000,
      endTime: 9_000_000,
    });
    for (const [arg] of replace.mock.calls) {
      expect(arg.query).toMatchObject({ from: "5000000", to: "9000000", stream: "agent_e2e" });
    }
  });

  it("seeds the picker with the link's period", async () => {
    await mountPage({ period: "6h" });
    expect(pickerSeed.value).toMatchObject({ valueType: "relative", relativeTimePeriod: "6h" });
    for (const [arg] of replace.mock.calls) expect(arg.query.period).toBe("6h");
  });

  it("keeps the saved range when the link has no date", async () => {
    await mountPage({ stream: "agent_e2e" });
    expect(pickerSeed.value).toMatchObject({ startTime: 1_000_000, endTime: 2_000_000 });
  });
});

describe("LLMInsightsPage header Cancel", () => {
  it("offers Cancel while a refresh is loading, and Cancel stops the dashboard's load", async () => {
    const wrapper = await mountPage({});
    const shell = wrapper.findComponent({ name: "AiPageShell" });
    expect(shell.props("cancellable")).toBe(true);

    shell.vm.$emit("refresh");
    await flushPromises();
    expect(shell.props("isLoading")).toBe(true);

    shell.vm.$emit("cancel");
    await flushPromises();
    expect(dashboard.cancel).toHaveBeenCalledTimes(1);
    expect(shell.props("isLoading")).toBe(false);
  });
});

describe("LLMInsightsPage cancelled state's Refresh", () => {
  it("re-anchors a relative window to now, like the header Refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
      const wrapper = await mountPage({ period: "15m" });
      await flushPromises();
      const [, mountEnd] = dashboard.refresh.mock.calls.at(-1)!;
      vi.setSystemTime(new Date("2026-12-04T10:10:00Z"));
      dashboard.refresh.mockClear();

      // AiCancelGate's Refresh goes through the shell's own refresh.
      wrapper.findComponent({ name: "AiPageShell" }).vm.$emit("refresh");
      await flushPromises();

      expect(dashboard.refresh).toHaveBeenCalledTimes(1);
      const [start, end] = dashboard.refresh.mock.calls[0];
      expect(end! - mountEnd!).toBe(10 * 60 * 1_000_000);
      expect(end! - start!).toBe(15 * 60 * 1_000_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LLMInsightsPage compare header", () => {
  it("shows the shared Back and a Compare A vs B title, and Back leaves compare", async () => {
    const wrapper = await mountPage({});
    const shell = wrapper.findComponent({ name: "AiPageShell" });
    expect(shell.props("back")).toBeUndefined();
    expect(wrapper.find('[data-test="llm-insights-compare-title"]').exists()).toBe(false);

    dashboard.compareMode = true;
    dashboard.comparePair = { a: "2.1.341", b: "2.1.345" };
    await flushPromises();
    const back = shell.props("back") as { label: string; onClick: () => void };
    expect(back.label).toBe("aiObservability.nav.llmInsights");
    const title = wrapper.get('[data-test="llm-insights-compare-title"]');
    expect(title.text()).not.toContain("aiObservability.nav.llmInsights");
    expect(title.text()).toContain("aiObservability.versionCompare.pageTitle");

    back.onClick();
    expect(dashboard.exitCompareMode).toHaveBeenCalledTimes(1);
  });
});
