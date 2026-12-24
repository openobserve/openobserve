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

import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import SeriesAddMenu from "@/components/dashboards/SeriesAddMenu.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import i18n from "@/locales";

let wrapper: VueWrapper<any> | undefined;

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  document.body.innerHTML = "";
});

const openMenu = async (props: Record<string, unknown>) => {
  wrapper = mount(SeriesAddMenu, { attachTo: document.body, props, global: { plugins: [i18n] } });
  wrapper.findComponent(ODropdown).vm.$emit("update:open", true);
  await flushPromises();
  return wrapper;
};

const item = (dataTest: string) =>
  wrapper!.findAllComponents(ODropdownItem).find((c) => c.attributes("data-test") === dataTest)!;

// Whether the menu keeps its trigger from taking focus back as it closes.
const closeKeepsFocusAway = () => {
  const event = new Event("closeAutoFocus", { cancelable: true });
  wrapper!.findComponent(ODropdown).vm.$emit("close-auto-focus", event);
  return event.defaultPrevented;
};

describe("SeriesAddMenu", () => {
  it("leaves focus to the new regex rule when it closes, once", async () => {
    await openMenu({ names: ["api"] });
    item("dashboard-series-format-add-regex").vm.$emit("select", new Event("select"));
    expect(wrapper!.emitted("add-regex")).toHaveLength(1);
    expect(closeKeepsFocusAway()).toBe(true);
    expect(closeKeepsFocusAway()).toBe(false);
  });

  it("hands focus back to its button after a legend name is added", async () => {
    await openMenu({ names: ["api"] });
    item("dashboard-series-format-add-name").vm.$emit("select", new Event("select"));
    expect(wrapper!.emitted("add-name")).toEqual([["api"]]);
    expect(closeKeepsFocusAway()).toBe(false);
  });

  it("with no legend names, asks to run the query until it has run, then says it returned none", async () => {
    const menu = await openMenu({ names: [] });
    const empty = () => document.querySelector('[data-test="dashboard-series-format-add-empty"]');
    expect(empty()?.textContent?.trim()).toBe("No series yet. Run the query first.");
    await menu.setProps({ queryRan: true });
    expect(empty()?.textContent?.trim()).toBe("The query returned no series.");
  });
});
