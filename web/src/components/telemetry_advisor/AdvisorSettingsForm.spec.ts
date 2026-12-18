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

import { ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { describe, expect, it, vi } from "vitest";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import i18n from "@/locales";
import type { AdvisorConfig } from "@/services/telemetry_advisor";
import AdvisorSettingsForm from "./AdvisorSettingsForm.vue";

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/lib/forms/SaveBar/useLeaveGuard", () => ({ useLeaveGuard: vi.fn() }));

const config = (enabled: boolean): AdvisorConfig => ({
  org: "acme",
  enabled,
  frequency_minutes: 1440,
  window_days: 30,
  history_from: null,
  history_to: null,
  created_at: 1,
  updated_at: 1,
  can_edit: true,
  can_run: true,
});

async function mountForm(enabled: boolean | null, savedAt: number | null) {
  const queryClient = new QueryClient();
  const wrapper = mount(AdvisorSettingsForm, {
    props: { config: enabled === null ? null : config(enabled), savedAt },
    global: { plugins: [i18n, [VueQueryPlugin, { queryClient }]] },
  });
  await flushPromises();
  return wrapper;
}

describe("AdvisorSettingsForm", () => {
  it("disables the schedule fields while the Advisor is off", async () => {
    const off = await mountForm(false, null);
    expect(off.findAllComponents(OFormSelect).map((s) => s.props("disabled"))).toEqual([
      true,
      true,
    ]);
    const on = await mountForm(true, null);
    expect(on.findAllComponents(OFormSelect).map((s) => s.props("disabled"))).toEqual([
      false,
      false,
    ]);
  });

  it("shows Last saved only when the settings were saved", async () => {
    const never = await mountForm(true, null);
    expect(never.find('[data-test="telemetry-advisor-settings-last-saved"]').exists()).toBe(false);
    const saved = await mountForm(true, 1_757_004_000_000_000);
    expect(saved.find('[data-test="telemetry-advisor-settings-last-saved"]').exists()).toBe(true);
  });

  it("loads in place, then shows the saved values with nothing to save", async () => {
    const wrapper = await mountForm(null, null);
    const rows = () => wrapper.findAll("[data-o-setting-row]");
    const bar = () => wrapper.get('[data-test="telemetry-advisor-settings-save-bar"]');
    expect(rows().map((r) => r.attributes("aria-busy"))).toEqual(["true", "true", "true"]);
    expect(bar().attributes("data-state")).toBe("loading");

    await wrapper.setProps({ config: { ...config(true), window_days: 90 } });
    await flushPromises();
    expect(rows().map((r) => r.attributes("aria-busy"))).toEqual([undefined, undefined, undefined]);
    expect(wrapper.findAllComponents(OFormSelect)[1].text()).toContain("90");
    expect(bar().attributes("data-state")).toBe("clean");
  });

  it("keeps an unsaved edit when the saved values change underneath", async () => {
    const wrapper = await mountForm(true, null);
    const toggle = () => wrapper.get('[role="switch"]');
    await toggle().trigger("click");
    await wrapper.setProps({ config: { ...config(true), updated_at: 2 } });
    await flushPromises();
    expect(toggle().attributes("aria-checked")).toBe("false");
    expect(
      wrapper.get('[data-test="telemetry-advisor-settings-save-bar"]').attributes("data-state"),
    ).toBe("changed");
  });

  it("hides the save bar from a reader", async () => {
    const wrapper = await mountForm(true, null);
    await wrapper.setProps({ config: { ...config(true), can_edit: false } });
    expect(wrapper.find('[data-test="telemetry-advisor-settings-save-bar"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="telemetry-advisor-settings-read-only"]').exists()).toBe(true);
  });
});
