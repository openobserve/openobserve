// @vitest-environment jsdom
// Copyright 2026 OpenObserve Inc.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { h } from "vue";
import SectionRail from "./SectionRail.vue";
import FeatureLockBoundary from "./FeatureLockBoundary.vue";

const push = vi.fn();
const currentRoute: { value: Record<string, unknown> } = { value: { query: {}, fullPath: "/" } };
vi.mock("vue-router", () => ({
  useRouter: () => ({ push, currentRoute }),
}));

vi.mock("@/types/i18n", async () => {
  const actual = await vi.importActual<typeof import("@/types/i18n")>("@/types/i18n");
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

const groups = [
  {
    label: "Monitor",
    items: [{ key: "insights", label: "Insights", icon: "insights", to: { name: "a" } }],
  },
  {
    label: "Experiment",
    items: [{ key: "playground", label: "Playground", icon: "play-circle", to: { name: "b" } }],
  },
] as any;

const stubs = {
  OTabs: { template: "<div><slot /></div>" },
  OTab: {
    name: "OTab",
    props: ["name", "label", "icon", "tooltip", "suffixIcon"],
    template: "<button :data-name='name'>{{ label }}<slot name='icon' /></button>",
  },
  OButton: {
    emits: ["click"],
    template: `<button v-bind="$attrs" @click="$emit('click')"><slot /></button>`,
  },
  OIcon: { props: ["name"], template: "<i :data-icon='name' />" },
  OTooltip: { name: "OTooltip", props: ["content"], template: "<span />" },
};

function mountRail(props: Record<string, unknown> = {}) {
  return mount(SectionRail, {
    props: { groups, title: "AI Observability", ...props },
    global: { stubs },
  });
}

describe("SectionRail", () => {
  beforeEach(() => {
    push.mockReset();
  });

  // Settings and IAM share this component and never opted in; their header must
  // stay exactly as it was.
  it("shows no toggle unless the rail opted in", () => {
    const wrapper = mountRail();
    expect(wrapper.find('[data-test="section-rail-toggle"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("AI Observability");
  });

  it("keeps the title and every label while expanded", () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    expect(wrapper.text()).toContain("AI Observability");
    expect(wrapper.text()).toContain("Insights");
    expect(wrapper.text()).toContain("Monitor");
  });

  it("drops the labels and the title once collapsed", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");

    expect(wrapper.text()).not.toContain("AI Observability");
    expect(wrapper.text()).not.toContain("Insights");
    expect(wrapper.find('[data-icon="auto-awesome"]').exists()).toBe(true);
  });

  // The label has to survive somewhere, or a collapsed rail is a column of
  // unexplained glyphs.
  it("moves each label into a tooltip when collapsed", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    const tab = () => wrapper.findComponent({ name: "OTab" });

    expect(tab().props("tooltip")).toBeUndefined();
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    expect(tab().props("tooltip")).toBe("Insights");
    expect(tab().props("label")).toBeUndefined();
  });

  // The headings do not fit, but running four sections into one list of icons
  // loses the grouping entirely.
  it("replaces group headings with a rule when collapsed", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    expect(wrapper.find('[data-test="section-rail-group-divider"]').exists()).toBe(false);

    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    expect(wrapper.text()).not.toContain("Experiment");
    // One rule BETWEEN two groups, not one above each.
    expect(wrapper.findAll('[data-test="section-rail-group-divider"]')).toHaveLength(1);
  });

  // The mark stands in for the title it replaced, so it has to say which module
  // the rail belongs to — "Expand" alone leaves a collapsed rail unlabelled.
  it("names the module on the collapsed control", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");

    const toggle = wrapper.get('[data-test="section-rail-toggle"]');
    expect(toggle.attributes("aria-label")).toBe("AI Observability");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(wrapper.findComponent({ name: "OTooltip" }).props("content")).toBe("AI Observability");
  });

  it("reopens from the collapsed control", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    expect(wrapper.text()).toContain("AI Observability");
  });

  // Otherwise the rail renders collapsed with no control to reopen it.
  it("ignores `collapsed` from a rail that never opted in", () => {
    const wrapper = mountRail({ collapsed: true });
    expect(wrapper.text()).toContain("AI Observability");
    expect(wrapper.text()).toContain("Insights");
  });

  // The owner holds the state, because it also sizes the rail.
  it("reports the change to its owner rather than keeping it", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    expect(wrapper.emitted("update:collapsed")?.[0]).toEqual([true]);
  });

  it("still navigates from a collapsed item", async () => {
    const wrapper = mountRail({ collapsible: true, icon: "auto-awesome" });
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    await wrapper.get('[data-name="insights"]').trigger("click");
    expect(push).toHaveBeenCalledWith({ name: "a" });
  });

  const lockedGroups = (flags: Record<string, unknown>) => [
    {
      label: "Permissions",
      items: [{ key: "roles", label: "Roles", to: { name: "roles" }, ...flags }],
    },
  ];

  it("keeps its links enabled inside a license-locked page", async () => {
    const wrapper = mount(FeatureLockBoundary, {
      props: { feature: "rbac" },
      slots: { default: () => h(SectionRail, { groups }) },
      global: { stubs: { OTooltip: stubs.OTooltip } },
    });
    const tab = wrapper.get('[role="tab"]');
    expect(tab.attributes("disabled")).toBeUndefined();
    expect(tab.attributes("aria-disabled")).toBeUndefined();
    await tab.trigger("click");
    expect(push).toHaveBeenCalledWith({ name: "a" });
    wrapper.unmount();
  });

  it("routes an edition-locked item to its feature's locked page", async () => {
    const wrapper = mountRail({ groups: lockedGroups({ locked: true, featureKey: "rbac" }) });
    expect(wrapper.findComponent({ name: "OTab" }).props("suffixIcon")).toBe("lock");
    await wrapper.get('[data-name="roles"]').trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ feature: "rbac", source: "rail" }),
      }),
    );
  });

  it("tells the embedded locked page which item was clicked", async () => {
    const wrapper = mountRail({ groups: lockedGroups({ locked: true, featureKey: "rbac" }) });
    currentRoute.value.matched = [
      { meta: { lockedRouteName: "iamFeatureLocked", lockedFeatureKeys: ["rbac"] } },
    ];
    await wrapper.get('[data-name="roles"]').trigger("click");
    delete currentRoute.value.matched;
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "iamFeatureLocked",
        query: expect.objectContaining({ feature: "rbac", item: "roles" }),
      }),
    );
  });

  it("falls back to the catalog for a locked item without a gate key", async () => {
    const wrapper = mountRail({ groups: lockedGroups({ locked: true }) });
    await wrapper.get('[data-name="roles"]').trigger("click");
    expect(push).toHaveBeenCalledWith({ name: "enterpriseFeatures" });
  });

  it("explains the lock with the shared tooltip on a locked row", () => {
    const wrapper = mountRail({ groups: lockedGroups({ locked: true, featureKey: "rbac" }) });
    // The mocked t() returns the key, so this is the shared lock-tooltip key.
    expect(wrapper.findComponent({ name: "OTab" }).props("tooltip")).toBe(
      "featureLock.availableInEnterprise",
    );
  });

  // The licensed page shows its own banner, so the upgrade page would only hide it.
  it("shows the lock on a license-locked item but still opens its page", async () => {
    const wrapper = mountRail({ groups: lockedGroups({ licenseLocked: true }) });
    expect(wrapper.findComponent({ name: "OTab" }).props("suffixIcon")).toBe("lock");
    await wrapper.get('[data-name="roles"]').trigger("click");
    expect(push).toHaveBeenCalledWith({ name: "roles" });
  });

  it("swaps the lock suffix for a corner badge once collapsed", async () => {
    const wrapper = mountRail({
      groups: lockedGroups({
        licenseLocked: true,
        lockedLabel: "Locked: needs RBAC",
        icon: "lock",
      }),
      collapsible: true,
      icon: "auto-awesome",
    });
    await wrapper.get('[data-test="section-rail-toggle"]').trigger("click");
    expect(wrapper.findComponent({ name: "OTab" }).props("suffixIcon")).toBeUndefined();
    expect(wrapper.get(".sr-only").text()).toBe("Locked: needs RBAC");
    expect(wrapper.find(".text-icon-locked").exists()).toBe(true);
  });

  const headings = (wrapper: ReturnType<typeof mountRail>) =>
    wrapper.findAll("div.text-text-secondary.font-semibold");

  it("renders no heading for a group with an empty label", () => {
    const wrapper = mountRail({ groups: [groups[0], { ...groups[1], label: "" }] });
    expect(headings(wrapper).map((h) => h.text())).toEqual(["Monitor"]);
    expect(wrapper.find('[data-name="playground"]').exists()).toBe(true);
  });

  it("renders the items of two unlabelled groups without a duplicate key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const item = (key: string) => ({ key, label: key, icon: "insights", to: { name: key } });
    const mixed = [
      { label: "Monitor", items: [item("a")] },
      { label: "", items: [item("b")] },
      { label: "", items: [item("c")] },
      { label: "Experiment", items: [item("d")] },
    ];
    const wrapper = mountRail({ groups: mixed });
    // Vue reports a duplicate key only when a reorder forces a keyed diff.
    await wrapper.setProps({ groups: [...mixed].reverse() });
    const duplicateKey = warn.mock.calls.some((args) => String(args[0]).includes("Duplicate keys"));
    warn.mockRestore();

    expect(["a", "b", "c", "d"].every((k) => wrapper.find(`[data-name="${k}"]`).exists())).toBe(
      true,
    );
    expect(headings(wrapper).map((h) => h.text())).toEqual(["Experiment", "Monitor"]);
    expect(duplicateKey).toBe(false);
  });
});
