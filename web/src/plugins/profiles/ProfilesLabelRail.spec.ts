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
    props: ["disabled"],
    template: "<button :disabled='disabled'><slot /></button>",
  },
  OIcon: true,
  OSkeleton: true,
  OTruncatedText: { props: ["text"], template: "<span>{{ text }}</span>" },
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

  it("disables a value that is already the label's filter", async () => {
    const wrapper = mountRail({
      filters: [{ key: "k8s_pod_name", op: "=", value: "pod-a" }],
    });
    await wrapper.get('[data-test="profiles-label-rail-toggle-k8s_pod_name"]').trigger("click");
    await flushPromises();
    const active = wrapper.get('[data-test="profiles-label-rail-value-k8s_pod_name-pod-a"]');
    expect(active.attributes("disabled")).toBeDefined();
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

  it("shows an empty note when the range has no labels", () => {
    const wrapper = mountRail({ labels: [] });
    expect(wrapper.find('[data-test="profiles-label-rail-empty"]').exists()).toBe(true);
  });
});
