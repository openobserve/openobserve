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

import { describe, it, expect, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import enUS from "@/locales/languages/en-US.json";
import ProfilesLabelRail from "./ProfilesLabelRail.vue";

const i18n = createI18n({ legacy: false, locale: "en-US", messages: { "en-US": enUS } });

const stubs = {
  OButton: {
    template: "<button><slot /></button>",
  },
  OIcon: true,
  OSkeleton: true,
  OTruncatedText: { template: "<span><slot /></span>" },
};

const mountRail = (overrides: Record<string, unknown> = {}) =>
  mount(ProfilesLabelRail, {
    props: {
      labels: ["k8s_pod_name", "container_id"],
      filters: [],
      loadValues: vi.fn().mockResolvedValue(["pod-a", "pod-b"]),
      scopeKey: "a",
      ...overrides,
    },
    global: { plugins: [i18n], stubs },
  });

describe("ProfilesLabelRail", () => {
  it("renders the label and value names through the real OTruncatedText", async () => {
    const { OTruncatedText: _unstubbed, ...realTruncation } = stubs;
    const wrapper = mount(ProfilesLabelRail, {
      props: {
        labels: ["k8s_pod_name"],
        filters: [],
        loadValues: vi.fn().mockResolvedValue(["pod-a"]),
        scopeKey: "a",
      },
      global: { plugins: [i18n], stubs: realTruncation },
    });
    await wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]').text()).toBe(
      "k8s_pod_name",
    );
    expect(wrapper.get('[data-test="profiles-label-rail-value-k8s_pod_name-pod-a"]').text()).toBe(
      "pod-a",
    );
  });

  it("lists every label, closed", () => {
    const wrapper = mountRail();
    expect(wrapper.find('[data-test="profiles-label-rail-toggle-k8s_pod_name"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="profiles-label-rail-toggle-container_id"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test^="profiles-label-rail-value-"]').exists()).toBe(false);
  });

  it("loads a label's values when it opens and emits the picked value", async () => {
    const loadValues = vi.fn().mockResolvedValue(["pod-a", "pod-b"]);
    const wrapper = mountRail({ loadValues });
    await wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]').trigger("click");
    await flushPromises();
    expect(loadValues).toHaveBeenCalledWith("k8s_pod_name", "");
    await wrapper
      .get('[data-test="profiles-label-rail-value-k8s_pod_name-pod-b"]')
      .trigger("click");
    expect(wrapper.emitted("pick")).toEqual([["k8s_pod_name", "pod-b"]]);
  });

  it("keeps the label's current value focusable, marked current, and ignores a click on it", async () => {
    const wrapper = mountRail({
      filters: [{ key: "k8s_pod_name", op: "=", value: "pod-a" }],
    });
    await wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]').trigger("click");
    await flushPromises();
    const active = wrapper.get('[data-test="profiles-label-rail-value-k8s_pod_name-pod-a"]');
    expect(active.attributes("disabled")).toBeUndefined();
    expect(active.attributes("aria-disabled")).toBe("true");
    expect(active.attributes("aria-current")).toBe("true");
    expect(active.attributes("aria-pressed")).toBeUndefined();
    await active.trigger("click");
    expect(wrapper.emitted("pick")).toBeUndefined();
    const other = wrapper.get('[data-test="profiles-label-rail-value-k8s_pod_name-pod-b"]');
    expect(other.attributes("aria-current")).toBeUndefined();
    await other.trigger("click");
    expect(wrapper.emitted("pick")).toEqual([["k8s_pod_name", "pod-b"]]);
  });

  it("exposes the rail as a labelled group, not a navigation landmark", () => {
    const root = mountRail().get('[data-test="profiles-label-rail"]');
    expect(root.element.tagName).toBe("DIV");
    expect(root.attributes("role")).toBe("group");
    expect(root.attributes("aria-label")).toBe("Labels");
  });

  it("marks the skeletons busy and the failed note as a status", async () => {
    const loading = mountRail({ labels: [], loading: true });
    expect(loading.get('[data-test="profiles-label-rail-skeleton"]').attributes("aria-busy")).toBe(
      "true",
    );

    const wrapper = mountRail({ loadValues: vi.fn(() => new Promise<string[]>(() => {})) });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    expect(wrapper.get('[data-test="profiles-label-rail-loading"]').attributes("aria-busy")).toBe(
      "true",
    );

    const failed = mountRail({ loadValues: vi.fn().mockRejectedValue(new Error("boom")) });
    await failed.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    expect(failed.get('[data-test="profiles-label-rail-failed"]').attributes("role")).toBe(
      "status",
    );
  });

  it("says so when the values cannot be loaded", async () => {
    const wrapper = mountRail({ loadValues: vi.fn().mockRejectedValue(new Error("boom")) });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="profiles-label-rail-failed"]').exists()).toBe(true);
  });

  it("reloads the open label when the scope changes", async () => {
    const loadValues = vi.fn().mockResolvedValue(["x"]);
    const wrapper = mountRail({ loadValues });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    await wrapper.setProps({ scopeKey: "b" });
    await flushPromises();
    expect(loadValues).toHaveBeenCalledTimes(2);
  });

  it("closes the open label when a new label list no longer has it", async () => {
    const wrapper = mountRail();
    const toggle = () => wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]');
    await toggle().trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test^="profiles-label-rail-value-"]').exists()).toBe(true);

    await wrapper.setProps({ labels: ["k8s_pod_name"] });
    await wrapper.setProps({ labels: ["k8s_pod_name", "container_id"] });
    expect(toggle().attributes("aria-expanded")).toBe("false");
    expect(wrapper.find('[data-test^="profiles-label-rail-value-"]').exists()).toBe(false);
  });

  it("marks the open label with aria-expanded and closes it on a second click", async () => {
    const wrapper = mountRail();
    const toggle = () => wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]');
    expect(toggle().attributes("aria-expanded")).toBe("false");
    await toggle().trigger("click");
    await flushPromises();
    expect(toggle().attributes("aria-expanded")).toBe("true");
    expect(wrapper.find('[data-test^="profiles-label-rail-value-"]').exists()).toBe(true);
    await toggle().trigger("click");
    expect(toggle().attributes("aria-expanded")).toBe("false");
    expect(wrapper.find('[data-test^="profiles-label-rail-value-"]').exists()).toBe(false);
  });

  it("does not reload a label that loaded, but retries one that failed", async () => {
    const loadValues = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(["pod-a"]);
    const wrapper = mountRail({ loadValues });
    const toggle = () => wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]');
    await toggle().trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="profiles-label-rail-failed"]').exists()).toBe(true);

    await toggle().trigger("click");
    await toggle().trigger("click");
    await flushPromises();
    expect(loadValues).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="profiles-label-rail-failed"]').exists()).toBe(false);
    expect(
      wrapper.find('[data-test="profiles-label-rail-value-k8s_pod_name-pod-a"]').exists(),
    ).toBe(true);

    await toggle().trigger("click");
    await toggle().trigger("click");
    expect(loadValues).toHaveBeenCalledTimes(2);
  });

  it("says there are no values when the label has none", async () => {
    const wrapper = mountRail({ loadValues: vi.fn().mockResolvedValue([]) });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("No values");
    expect(wrapper.find('[data-test^="profiles-label-rail-value-"]').exists()).toBe(false);
  });

  it("drops a response that lands after the scope changed", async () => {
    let resolveFirst: (items: string[]) => void = () => {};
    const loadValues = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => (resolveFirst = resolve)))
      .mockResolvedValue(["fresh"]);
    const wrapper = mountRail({ loadValues });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await wrapper.setProps({ scopeKey: "b" });
    await flushPromises();
    resolveFirst(["stale"]);
    await flushPromises();
    expect(
      wrapper.find('[data-test="profiles-label-rail-value-container_id-fresh"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-test="profiles-label-rail-value-container_id-stale"]').exists(),
    ).toBe(false);
  });

  it("keeps the open label's values on screen while a scope change refetches, then swaps them", async () => {
    let resolveSecond: (items: string[]) => void = () => {};
    const loadValues = vi
      .fn()
      .mockResolvedValueOnce(["old"])
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => (resolveSecond = resolve)));
    const wrapper = mountRail({ loadValues });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    const oldValue = () => wrapper.find('[data-test="profiles-label-rail-value-container_id-old"]');
    const button = oldValue().element;
    await wrapper.setProps({ scopeKey: "b" });
    expect(loadValues).toHaveBeenLastCalledWith("container_id", "");
    expect(oldValue().exists()).toBe(true);
    expect(oldValue().element).toBe(button);
    expect(wrapper.find('[data-test="profiles-label-rail-loading"]').exists()).toBe(false);

    resolveSecond(["new"]);
    await flushPromises();
    expect(oldValue().exists()).toBe(false);
    expect(wrapper.find('[data-test="profiles-label-rail-value-container_id-new"]').exists()).toBe(
      true,
    );
  });

  it("shows the failed state when the open label's refetch fails after a scope change", async () => {
    const loadValues = vi
      .fn()
      .mockResolvedValueOnce(["old"])
      .mockRejectedValueOnce(new Error("boom"));
    const wrapper = mountRail({ loadValues });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    await wrapper.setProps({ scopeKey: "b" });
    await flushPromises();
    expect(wrapper.find('[data-test="profiles-label-rail-failed"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="profiles-label-rail-value-container_id-old"]').exists()).toBe(
      false,
    );
  });

  it("drops the cached values of closed labels on a scope change so they refetch on open", async () => {
    const loadValues = vi.fn().mockResolvedValue(["x"]);
    const wrapper = mountRail({ loadValues });
    const toggle = (label: string) =>
      wrapper.get(`[data-test="profiles-label-rail-toggle-${label}"]`);
    await toggle("k8s_pod_name").trigger("click");
    await flushPromises();
    await toggle("container_id").trigger("click");
    await flushPromises();
    expect(loadValues).toHaveBeenCalledTimes(2);

    await wrapper.setProps({ scopeKey: "b" });
    await flushPromises();
    expect(loadValues).toHaveBeenCalledTimes(3);
    await toggle("k8s_pod_name").trigger("click");
    await flushPromises();
    expect(loadValues).toHaveBeenCalledTimes(4);
    expect(loadValues).toHaveBeenLastCalledWith("k8s_pod_name", "");
  });

  it("renders at most 200 values and notes how many are shown of the total", async () => {
    const many = Array.from({ length: 250 }, (_, i) => `v${i}`);
    const wrapper = mountRail({ loadValues: vi.fn().mockResolvedValue(many) });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll('[data-test^="profiles-label-rail-value-"]')).toHaveLength(200);
    expect(wrapper.get('[data-test="profiles-label-rail-truncated"]').text()).toContain(
      "Showing 200 of 250",
    );
  });

  it("formats the counts by locale and shows a capped list's total as 10,000+", async () => {
    const some = Array.from({ length: 1500 }, (_, i) => `v${i}`);
    const wrapper = mountRail({ loadValues: vi.fn().mockResolvedValue(some) });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-test="profiles-label-rail-truncated"]').text()).toContain(
      `Showing 200 of ${(1500).toLocaleString()} values`,
    );

    const capped = Array.from({ length: 10_000 }, (_, i) => `v${i}`);
    const cappedWrapper = mountRail({ loadValues: vi.fn().mockResolvedValue(capped) });
    await cappedWrapper
      .get('[data-test="profiles-label-rail-toggle-container_id"]')
      .trigger("click");
    await flushPromises();
    expect(cappedWrapper.get('[data-test="profiles-label-rail-truncated"]').text()).toContain(
      `Showing 200 of ${(10_000).toLocaleString()}+ values`,
    );
  });

  it("shows no truncation note when every value fits", async () => {
    const wrapper = mountRail({
      loadValues: vi.fn().mockResolvedValue(["a", "b", "c"]),
    });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll('[data-test^="profiles-label-rail-value-"]')).toHaveLength(3);
    expect(wrapper.find('[data-test="profiles-label-rail-truncated"]').exists()).toBe(false);
  });

  it("closes the open label, and does not fetch it, when a scope change drops it", async () => {
    const loadValues = vi.fn().mockResolvedValue(["x"]);
    const wrapper = mountRail({ loadValues });
    await wrapper.get('[data-test="profiles-label-rail-toggle-container_id"]').trigger("click");
    await flushPromises();
    loadValues.mockClear();
    await wrapper.setProps({ labels: ["k8s_pod_name"], scopeKey: "b" });
    await flushPromises();
    expect(loadValues).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="profiles-label-rail-toggle-container_id"]').exists()).toBe(
      false,
    );
  });

  it("shows a skeleton instead of the empty note while loading", () => {
    const wrapper = mountRail({ labels: [], loading: true });
    expect(wrapper.find('[data-test="profiles-label-rail-skeleton"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="profiles-label-rail-empty"]').exists()).toBe(false);
  });

  it("shows an empty note when the range has no labels", () => {
    const wrapper = mountRail({ labels: [] });
    expect(wrapper.find('[data-test="profiles-label-rail-empty"]').exists()).toBe(true);
  });

  it("says the labels failed to load, not that the range is empty, and loading wins", () => {
    const failed = mountRail({ labels: [], failed: true });
    expect(failed.get('[data-test="profiles-label-rail-labels-failed"]').text()).toBe(
      "Could not load labels",
    );
    expect(failed.find('[data-test="profiles-label-rail-empty"]').exists()).toBe(false);
    const loading = mountRail({ labels: [], failed: true, loading: true });
    expect(loading.find('[data-test="profiles-label-rail-labels-failed"]').exists()).toBe(false);
  });
});
