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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import HostsToolbar from "./HostsToolbar.vue";
import i18n from "@/locales";
import analytics from "@/services/product_analytics";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const facet = (entries: Record<string, number>, visible = true) => ({
  visible,
  options: Object.entries(entries).map(([value, count]) => ({ value, count })),
});

const facets = (over = {}) => ({
  total: 107,
  status: [
    { value: "ACTIVE", count: 104 },
    { value: "INACTIVE", count: 3 },
  ],
  kind: facet({ kubernetes: 101, other: 6 }),
  os: facet({ linux: 101, windows: 6 }),
  ...over,
});

let wrapper: VueWrapper<any>;

const render = (props: Record<string, unknown> = {}) => {
  wrapper = mount(HostsToolbar, {
    props: {
      name: "",
      status: "",
      kind: [],
      os: [],
      facets: facets(),
      loaded: true,
      hideStatus: false,
      filtered: false,
      filterCount: 0,
      matches: 107,
      ...props,
    } as any,
    global: {
      plugins: [i18n],
      stubs: {
        ODrawer: {
          name: "ODrawer",
          props: ["open", "title"],
          template: "<div v-if='open'><slot /><slot name='footer' /></div>",
        },
      },
    },
  });
  return wrapper;
};

const byTest = (name: string) => wrapper.find(`[data-test="${name}"]`);
const select = (id: string) =>
  wrapper
    .findAllComponents({ name: "OSelect" })
    .find((s) => s.attributes("data-test") === `hosts-filter-${id}`);

describe("HostsToolbar", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper?.unmount());

  it("offers All and each status with its count, one choice at a time", async () => {
    render();
    expect(byTest("hosts-facet-status-all").text()).toBe("All 107");
    expect(byTest("hosts-facet-status-ACTIVE").text()).toBe("Active 104");
    expect(byTest("hosts-facet-status-UNKNOWN").exists()).toBe(false);
    await byTest("hosts-facet-status-INACTIVE").trigger("click");
    expect(wrapper.emitted("update:status")).toEqual([["INACTIVE"]]);
    expect(analytics.track).toHaveBeenCalledWith("infra_hosts_filter_applied", {
      facet: "status",
    });
    await wrapper.setProps({ status: "INACTIVE" });
    await byTest("hosts-facet-status-all").trigger("click");
    expect(wrapper.emitted("update:status")).toEqual([["INACTIVE"], [""]]);
  });

  it("shows no count before the first load, rather than a false zero", () => {
    render({ loaded: false });
    expect(byTest("hosts-facet-status-all").text()).toBe("All");
  });

  it("hides the Status chips when the live check failed", () => {
    render({ hideStatus: true });
    expect(byTest("hosts-facet-status").exists()).toBe(false);
    expect(byTest("hosts-name-filter").exists()).toBe(true);
  });

  it("shows only the filters that can narrow the fleet, with counts", () => {
    render({ facets: facets({ kind: facet({ kubernetes: 107 }, false) }) });
    expect(select("kind")).toBeUndefined();
    expect(select("os")!.props("options")).toEqual([
      { label: "linux", value: "linux", suffix: "101" },
      { label: "windows", value: "windows", suffix: "6" },
    ]);
    expect(select("os")!.props("multiple")).toBe(true);
  });

  it("names each kind the way the Host column does", () => {
    render();
    expect(select("kind")!.props("options")).toEqual([
      { label: "Kubernetes node", value: "kubernetes", suffix: "101" },
      { label: "Other host", value: "other", suffix: "6" },
    ]);
  });

  it("offers no Cluster filter", () => {
    render();
    expect(select("cluster")).toBeUndefined();
  });

  it("sizes each menu by a wrapper, since a menu fills whatever holds it", () => {
    render();
    const holder = select("kind")!.element.parentElement!;
    expect(holder).not.toBe(byTest("hosts-toolbar").element);
    expect(holder.className).toMatch(/\bw-\d+/);
  });

  it("names each menu by what it filters, not by its placeholder", async () => {
    render();
    const names = ["kind", "os"].map((id) => select(id)!.attributes("aria-label"));
    const inner = ["kind", "os"].map((id) => select(id)!.html());
    ["Kind", "OS"].forEach((name, i) => expect(names[i] ?? inner[i], name).toContain(name));
    for (const html of inner) expect(html).not.toMatch(/aria-label="Any /);
    await byTest("hosts-filters-btn").trigger("click");
    for (const [id, label] of [
      ["kind", "Kind"],
      ["os", "OS"],
    ])
      expect(select(`${id}-mobile`)!.find("label").text()).toBe(label);
  });

  it("emits several values, and an empty list when a menu is cleared", async () => {
    render();
    select("os")!.vm.$emit("update:modelValue", ["linux", "windows"]);
    select("kind")!.vm.$emit("update:modelValue", undefined);
    expect(wrapper.emitted("update:os")).toEqual([[["linux", "windows"]]]);
    expect(wrapper.emitted("update:kind")).toEqual([[[]]]);
    expect(analytics.track).toHaveBeenCalledWith("infra_hosts_filter_applied", {
      facet: "os",
    });
  });

  it("offers Clear filters only while something narrows the list", async () => {
    render();
    expect(byTest("hosts-filter-clear").exists()).toBe(false);
    await wrapper.setProps({ filtered: true });
    await byTest("hosts-filter-clear").trigger("click");
    expect(wrapper.emitted("clear")).toHaveLength(1);
  });

  it("moves every filter but the search into a drawer on a phone", async () => {
    render({ filterCount: 2, filtered: true, matches: 12 });
    expect(byTest("hosts-filters-drawer").exists()).toBe(false);
    const button = byTest("hosts-filters-btn");
    expect(button.classes()).toContain("md:hidden");
    expect(button.text()).toContain("2");
    await button.trigger("click");
    const drawer = byTest("hosts-filters-drawer");
    expect(drawer.find('[data-test="hosts-facet-status-mobile"]').exists()).toBe(true);
    expect(drawer.find('[data-test="hosts-filter-kind-mobile"]').exists()).toBe(true);
    expect(drawer.find('[data-test="hosts-filter-os-mobile"]').exists()).toBe(true);
    expect(drawer.text()).toContain("12 hosts match");
    await drawer.find('[data-test="hosts-filter-clear-mobile"]').trigger("click");
    expect(wrapper.emitted("clear")).toHaveLength(1);
  });
});
