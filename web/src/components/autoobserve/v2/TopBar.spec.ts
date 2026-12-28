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

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import TopBar from "./TopBar.vue";
import TopBarStatus from "./TopBarStatus.vue";
import ViewSwitch from "./ViewSwitch.vue";
import router from "@/test/unit/helpers/router";

const narrow = vi.hoisted(() => ({ value: false }));
vi.mock("@/composables/useNarrowPage", async () => {
  const { computed } = await import("vue");
  return { default: () => computed(() => narrow.value) };
});

const mountBar = (stubs: Record<string, unknown> = {}) =>
  mount(TopBar, { global: { plugins: [i18n], stubs: { ViewSwitch: true, ...stubs } } });

const mountStatus = (props: Record<string, unknown> = {}) =>
  mount(TopBarStatus, { props, global: { plugins: [i18n] } });

const has = (wrapper: { find: ReturnType<typeof mountBar>["find"] }, name: string) =>
  wrapper.find(`[data-test="autoobserve2-${name}"]`).exists();

const TODAY = raw("Thursday, November 5");

describe("TopBar", () => {
  it("the status is one line that never wraps, so a ticking time moves nothing", () => {
    const wrapper = mountStatus({ date: TODAY, checked: { kind: "none" } });
    expect(wrapper.find('[data-test="autoobserve2-topbar"]').classes()).toContain(
      "whitespace-nowrap",
    );
    expect(wrapper.text()).toContain("Thursday, November 5");
  });

  it("keeps search, History, Settings and How it works", () => {
    const wrapper = mountBar();
    for (const name of ["nav-search", "nav-history", "nav-settings", "nav-how-it-works"])
      expect(has(wrapper, name), name).toBe(true);
    expect(has(wrapper, "nav-search-open")).toBe(false);
  });

  it("on a narrow page one menu holds History, Settings and How it works", async () => {
    narrow.value = true;
    try {
      const wrapper = mountBar({
        ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
        ODropdownItem: {
          emits: ["select"],
          template: "<button type='button' @click=\"$emit('select')\"><slot /></button>",
        },
      });
      expect(wrapper.get('[data-test="autoobserve2-nav-more"]').attributes("aria-label")).toBe(
        "More",
      );
      for (const name of ["nav-history", "nav-settings", "nav-how-it-works"])
        await wrapper.get(`[data-test="autoobserve2-${name}"]`).trigger("click");
      expect(wrapper.emitted("open")).toEqual([["history"], ["settings"], ["howItWorks"]]);
      expect(has(wrapper, "nav-search-open")).toBe(true);
    } finally {
      narrow.value = false;
    }
  });

  it("the check slot follows the coverage pass", () => {
    const slot = (checked: Record<string, unknown>) =>
      mountStatus({ date: TODAY, checked }).find('[data-test="autoobserve2-topbar-checked"]');

    const loading = slot({ kind: "loading" });
    expect(loading.classes()).toContain("min-w-32");
    expect(loading.find('[aria-busy="true"]').exists()).toBe(true);
    expect(loading.text()).not.toContain("Checked");

    const ready = slot({ kind: "text", text: raw("Checked 12 minutes ago") });
    expect(ready.classes()).toContain("min-w-32");
    expect(ready.text()).toContain("Checked 12 minutes ago");
    expect(ready.find('[aria-busy="true"]').exists()).toBe(false);

    const none = slot({ kind: "none" });
    expect(none.exists()).toBe(true);
    expect(none.classes()).toContain("min-w-32");
    expect(none.attributes("aria-hidden")).toBe("true");
    expect(none.text()).toBe("");
  });
});

describe("ViewSwitch label", () => {
  it("names the full view by what it shows, not 'Nerd'", () => {
    const w = mount(ViewSwitch, { global: { plugins: [i18n, router] } });
    expect(w.find('[data-test="autoobserve-view-nerd"]').text()).toBe("Detailed");
  });
});
