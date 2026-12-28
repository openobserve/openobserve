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

import "vitest-canvas-mock";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import * as echarts from "echarts/core";
import MapsRenderer from "./MapsRenderer.vue";

vi.mock("@/composables/useTheme", async () => {
  const { ref } = await import("vue");
  return { default: () => ({ isDark: ref(false) }) };
});

const options = {
  tooltip: { trigger: "item" },
  toolbox: { show: true, left: "left", top: "top" },
  visualMap: { min: 0, max: 100, calculable: true },
  series: [{ type: "map", map: "world", data: [{ name: "India", value: 80 }] }],
};

// No other chart renderer is imported here, so ECharts has only what MapsRenderer registers.
describe("MapsRenderer on a dashboard with no other chart type", () => {
  let wrapper: VueWrapper | undefined;

  beforeAll(() => {
    // jsdom lays nothing out, so the chart box is given a real size.
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 800,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 400,
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  const mountMap = async () => {
    wrapper = mount(MapsRenderer, { props: { data: { options } }, attachTo: document.body });
    for (let tick = 0; tick < 8; tick++) await nextTick();
    await flushPromises();
    return echarts.getInstanceByDom(wrapper.find("#chart-map").element as HTMLElement);
  };

  it("draws the map on a canvas", async () => {
    const chart = await mountMap();

    expect(chart).toBeDefined();
    expect(wrapper!.find("#chart-map canvas").exists()).toBe(true);
  });

  it("keeps the tooltip, colour legend and toolbox from the panel options", async () => {
    const option = (await mountMap())?.getOption() as Record<string, unknown[]> | undefined;

    // getOption() returns a registered component as an array; an unregistered one stays a bare object.
    expect(option?.tooltip).toHaveLength(1);
    expect(option?.visualMap).toHaveLength(1);
    expect(option?.toolbox).toHaveLength(1);
  });
});
