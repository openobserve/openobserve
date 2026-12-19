// Copyright 2026 OpenObserve Inc.
// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import AiPageShell from "./AiPageShell.vue";

const shortcuts = vi.hoisted(() => ({ handlers: new Map<string, () => void>() }));
vi.mock("@/lib/vue-shortcut-manager", () => ({
  useShortcuts: (list: { id: string; handler: () => void }[]) =>
    list.forEach(({ id, handler }) => shortcuts.handlers.set(id, handler)),
}));

// Lightweight stubs for the O2 library primitives so the spec asserts the
// shell's OWN wiring (which data-test values it derives, slot passthrough,
// event forwarding) rather than the internals of the shared components —
// those are covered by their own specs.
const OPageLayout = {
  props: ["dataTest", "title", "subtitle", "icon", "bleed", "scroll"],
  template:
    '<div class="o-page-layout" :data-test="dataTest" :data-title="title" :data-subtitle="subtitle" :data-icon="icon"><slot name="actions" /><slot name="subnav" /><slot /></div>',
};
const DateTime = {
  props: {
    autoApply: Boolean,
    menuAlign: String,
    defaultType: String,
    defaultAbsoluteTime: Object,
    defaultRelativeTime: String,
    dataTest: String,
    calendarPresets: Boolean,
  },
  emits: ["on:date-change"],
  template:
    '<div class="date-time" :data-test="dataTest" :data-calendar-presets="calendarPresets" @click="$emit(\'on:date-change\', { valueType: \'relative\' })" />',
};
const stubs = { OPageLayout, DateTime };

const baseDateState = {
  valueType: "relative" as const,
  startTime: null,
  endTime: null,
  relativeTimePeriod: "15m",
};

const baseProps = {
  dataTest: "ai-agent-behavior",
  title: "Agent Behavior",
  subtitle: "Understand agent behavior",
  icon: "troubleshoot",
  dateState: baseDateState,
  lastRunAt: 1234,
  isLoading: false,
};

const mountShell = (overrides: Record<string, unknown> = {}, slots: Record<string, string> = {}) =>
  mount(AiPageShell, {
    global: { stubs },
    props: { ...baseProps, ...overrides },
    slots,
  });

describe("AiPageShell", () => {
  it("refreshes from the R shortcut unless a load is already running", async () => {
    const idle = mountShell();
    shortcuts.handlers.get("aiPageRefresh")!();
    expect(idle.emitted("refresh")).toHaveLength(1);

    const busy = mountShell({ isLoading: true });
    shortcuts.handlers.get("aiPageRefresh")!();
    expect(busy.emitted("refresh")).toBeUndefined();
  });

  it("renders the page layout with the title/subtitle/icon and the exact page data-test (`${dataTest}-page`)", () => {
    const w = mountShell();
    const layout = w.find('[data-test="ai-agent-behavior-page"]');
    expect(layout.exists()).toBe(true);
    expect(layout.attributes("data-title")).toBe("Agent Behavior");
    expect(layout.attributes("data-subtitle")).toBe("Understand agent behavior");
    expect(layout.attributes("data-icon")).toBe("troubleshoot");
  });

  it("derives the date-time and refresh data-test values from the dataTest prefix", () => {
    const w = mountShell();
    expect(w.find('[data-test="ai-agent-behavior-date-time"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-agent-behavior-refresh-btn"]').exists()).toBe(true);
  });

  it("reproduces each page's exact data-test values unchanged (prefix parameterization)", () => {
    const w = mountShell({ dataTest: "ai-sessions" });
    expect(w.find('[data-test="ai-sessions-page"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-sessions-date-time"]').exists()).toBe(true);
    expect(w.find('[data-test="ai-sessions-refresh-btn"]').exists()).toBe(true);
  });

  // The page header carries a primary Refresh; the staleness dot and age lead the date picker.
  it("spins the header's primary Refresh while loading, with the age before the picker", () => {
    const w = mountShell({ isLoading: true, lastRunAt: Date.now() - 8_000, cancellable: false });
    expect(w.find('[data-test="ai-agent-behavior-last-refreshed"]').exists()).toBe(false);

    const btn = w.find('[data-test="ai-agent-behavior-refresh-btn"]');
    expect(btn.text()).toContain("Refresh");
    expect(btn.text()).not.toContain("8s ago");
    expect(w.text()).toContain("8s ago");
    expect(btn.attributes("aria-busy")).toBe("true");
  });

  it("renders the header refresh as a primary button, at the picker's height", () => {
    const w = mountShell();
    const btn = w.find('[data-test="ai-agent-behavior-refresh-btn"]');
    expect(btn.attributes("data-o2-variant")).toBe("primary");
    expect(btn.classes()).toContain("h-8.5!");
  });

  it("forwards the date-time on:date-change as a date-change event", async () => {
    const w = mountShell();
    expect(w.find(".date-time").classes()).toContain("h-8.5");
    await w.find(".date-time").trigger("click");
    expect(w.emitted("date-change")).toBeTruthy();
    expect(w.emitted("date-change")![0][0]).toEqual({ valueType: "relative" });
  });

  it("puts the page's own actions first in the header row", () => {
    const w = mountShell({}, { actions: '<button data-test="page-new-btn" />' });
    const actions = w.findAll("[data-test]").map((el) => el.attributes("data-test"));
    expect(actions.indexOf("page-new-btn")).toBeLessThan(
      actions.indexOf("ai-agent-behavior-refresh-btn"),
    );
  });

  it("leaves refresh to the page's toolbar when the page has no time range", () => {
    const w = mountShell(
      { dateState: undefined },
      { actions: '<button data-test="page-new-btn" />' },
    );
    expect(w.find('[data-test="page-new-btn"]').exists()).toBe(true);
    expect(w.find(".date-time").exists()).toBe(false);
    expect(w.find('[data-test="ai-agent-behavior-last-refreshed"]').exists()).toBe(false);
    expect(w.find('[data-test="ai-agent-behavior-refresh-btn"]').exists()).toBe(false);
  });

  it("offers the calendar ranges in the picker", () => {
    const w = mountShell();
    expect(w.find(".date-time").attributes("data-calendar-presets")).toBe("true");
  });

  it("forwards the refresh button click as a refresh event", async () => {
    const w = mountShell();
    await w.find('[data-test="ai-agent-behavior-refresh-btn"]').trigger("click");
    expect(w.emitted("refresh")).toBeTruthy();
  });

  it("keeps Refresh while loading on a page that opts out of Cancel", () => {
    const w = mountShell({ isLoading: true, cancellable: false });
    const btn = w.find('[data-test="ai-agent-behavior-refresh-btn"]');
    expect(btn.text()).not.toContain("Cancel");
    expect(btn.attributes("data-o2-variant")).toBe("primary");
  });

  it("turns the refresh button into an enabled Cancel while a page loads, by default", async () => {
    const w = mountShell({ isLoading: true });
    const btn = w.find('[data-test="ai-agent-behavior-refresh-btn"]');
    expect(btn.text()).toContain("Cancel");
    expect(btn.attributes("data-o2-variant")).toBe("cancel-query");
    expect(btn.attributes("disabled")).toBeUndefined();
    expect(btn.attributes("aria-busy")).toBeUndefined();

    await btn.trigger("click");
    expect(w.emitted("cancel")).toHaveLength(1);
    expect(w.emitted("refresh")).toBeUndefined();
  });

  it("is Refresh again once a cancellable page stops loading", async () => {
    const w = mountShell({ isLoading: true, cancellable: true });
    await w.setProps({ isLoading: false });
    const btn = w.find('[data-test="ai-agent-behavior-refresh-btn"]');
    expect(btn.text()).not.toContain("Cancel");
    expect(btn.attributes("disabled")).toBeUndefined();

    await btn.trigger("click");
    expect(w.emitted("refresh")).toHaveLength(1);
    expect(w.emitted("cancel")).toBeUndefined();
  });

  it("clears the header age when Cancel stops a view change, as the Refresh tooltip does", async () => {
    const w = mountShell({ isLoading: true, lastRunAt: Date.now() - 120_000, viewKey: "a" });
    await w.setProps({ isLoading: false });
    const age = () => w.find('[data-test="ai-agent-behavior-refresh-age"]');
    expect(age().text()).toContain("2m ago");

    await w.setProps({ viewKey: "b", isLoading: true });
    await w.find('[data-test="ai-agent-behavior-refresh-btn"]').trigger("click");
    await w.setProps({ isLoading: false });
    expect(age().text()).not.toContain("ago");
    expect(age().find(".bg-refresh-dot-idle").exists()).toBe(true);
  });

  it("keeps the header age of the data on screen when Cancel stops a Refresh", async () => {
    const w = mountShell({ isLoading: true, lastRunAt: Date.now() - 120_000, viewKey: "a" });
    await w.setProps({ isLoading: false });
    await w.setProps({ isLoading: true });
    await w.find('[data-test="ai-agent-behavior-refresh-btn"]').trigger("click");
    await w.setProps({ isLoading: false, lastRunAt: Date.now() });
    expect(w.find('[data-test="ai-agent-behavior-refresh-age"]').text()).toContain("2m ago");
  });

  // A page without a time range draws its own age in the actions slot, under the same Cancel rule.
  it("hands the cancel-aware run time to the page's own actions", async () => {
    const w = mountShell(
      { dateState: undefined, isLoading: true, lastRunAt: 1234, viewKey: "a" },
      {
        actions:
          '<template #actions="{ shownRunAt }"><i data-test="age">{{ shownRunAt }}</i></template>',
      },
    );
    await w.setProps({ isLoading: false });
    expect(w.find('[data-test="age"]').text()).toBe("1234");
  });

  it("renders the subnav and default slots", () => {
    const w = mountShell(
      {},
      {
        subnav: '<div class="my-subnav" />',
        default: '<div class="my-body" />',
      },
    );
    expect(w.find(".my-subnav").exists()).toBe(true);
    expect(w.find(".my-body").exists()).toBe(true);
  });
});
