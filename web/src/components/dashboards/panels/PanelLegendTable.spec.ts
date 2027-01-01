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
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import type { LegendTableRow } from "@/utils/dashboard/legendTable";
import PanelLegendTable from "./PanelLegendTable.vue";

const row = (name: string, max: number | undefined): LegendTableRow => {
  const shown = max === undefined ? "-" : `${max} GB`;
  return {
    name,
    label: `${name} label`,
    color: "#123456",
    min: max,
    max,
    mean: max,
    last: max,
    text: { min: shown, max: shown, mean: shown, last: shown },
  };
};

describe("PanelLegendTable", () => {
  let wrapper: VueWrapper<any>;
  const mountTable = (hidden: string[] = []) => {
    wrapper = mount(PanelLegendTable, {
      props: {
        rows: [row("a", 9), row("b", undefined), row("c", 100)],
        valueKeys: ["max"],
        valueWidth: 80,
        nameMinWidth: 140,
        pinNames: true,
        hiddenNames: new Set(hidden),
      },
      global: { plugins: [i18n, store] },
      attachTo: document.body,
    });
  };
  const names = () =>
    wrapper.findAll('[data-test="dashboard-legend-table-name"]').map((cell) => cell.text());
  const lineOf = (label: string) =>
    wrapper.findAll("tbody tr").find((tr) => tr.text().includes(label))!;

  afterEach(() => wrapper.unmount());

  it("lists the picked values as the panel formats them", () => {
    mountTable();
    expect(wrapper.findAll("thead th").map((th) => th.text())).toEqual(["Name", "Max"]);
    expect(names()).toEqual(["a label", "b label", "c label"]);
    expect(lineOf("c label").text()).toContain("100 GB");
  });

  it("keeps the names open and in place while the values scroll sideways", () => {
    mountTable();
    const name = wrapper.find('[data-test="o2-table-th-label"]').element as HTMLElement;
    expect(name.style.minWidth).toBe("140px");
    expect(name.style.position).toBe("sticky");
    expect(wrapper.findComponent({ name: "OTable" }).props("horizontalScroll")).toBe(true);
  });

  it("lets the names scroll away when they would cover the values", async () => {
    mountTable();
    await wrapper.setProps({ pinNames: false });
    const name = wrapper.find('[data-test="o2-table-th-label"]').element as HTMLElement;
    expect(name.style.position).not.toBe("sticky");
    expect(names()).toEqual(["a label", "b label", "c label"]);
  });

  it("sorts by number, not by text, with empty series last", async () => {
    mountTable();
    const sortByMax = () =>
      wrapper
        .find('[data-test="o2-table-th-max"] [data-test="o2-table-th-sort-trigger"]')
        .trigger("click");
    const direction = () => wrapper.find('[data-test="o2-table-th-max"]').attributes("aria-sort");
    await sortByMax();
    expect([direction(), ...names()]).toEqual(["descending", "c label", "a label", "b label"]);
    await sortByMax();
    expect([direction(), ...names()]).toEqual(["ascending", "a label", "c label", "b label"]);
  });

  it("toggles the clicked series by its chart name and dims hidden ones", async () => {
    mountTable(["b"]);
    await lineOf("a label").trigger("click");
    expect(wrapper.emitted("toggle")).toEqual([["a"]]);
    expect(lineOf("b label").classes()).toContain("opacity-50");
    expect(lineOf("a label").classes()).not.toContain("opacity-50");
  });
});
