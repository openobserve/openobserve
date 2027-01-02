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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import IncidentLogVolume from "./IncidentLogVolume.vue";
import type { TimeRange } from "./logSearch";
import { volumeStep, type VolumeBar } from "./logVolume";

// `__esModule` is load-bearing: the chart is reached through defineAsyncComponent.
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: {
    name: "ChartRenderer",
    props: ["data", "label"],
    emits: ["updated:dataZoom", "click"],
    template: '<div class="chart-renderer-stub" />',
  },
}));

const MIN = 60_000_000;
const START = Date.UTC(2026, 11, 9, 18, 0) * 1000;
const range = { startTime: START, endTime: START + 10 * MIN };
const step = { ...volumeStep({ startTime: START, endTime: START + 60 * MIN }) };
const bars: VolumeBar[] = Array.from({ length: 10 }, (_, i) => ({
  at: START + i * MIN,
  lines: 10,
  errors: i === 3 ? 4 : 0,
}));

type Props = InstanceType<typeof IncidentLogVolume>["$props"];
let wrapper: VueWrapper<InstanceType<typeof IncidentLogVolume>>;
const render = async (props: Partial<Props> = {}) => {
  wrapper = mount(IncidentLogVolume, {
    props: {
      bars,
      step,
      range,
      firings: [{ alert_id: "a", fired_at: START + 2.5 * MIN, labels: {} }],
      alertNames: new Map([["a", "High latency"]]),
      zone: "UTC",
      loading: false,
      failed: false,
      refused: false,
      errorsKnown: "all",
      missing: [],
      hovered: null,
      selection: null,
      "onUpdate:selection": (selection: TimeRange | null) => wrapper.setProps({ selection }),
      ...props,
    },
    global: { plugins: [i18n, store] },
  });
  await import("@/components/dashboards/panels/ChartRenderer.vue");
  await flushPromises();
  return wrapper;
};
const find = (part: string) => wrapper.find(`[data-test="incident-log-volume-${part}"]`);
const chart = () => wrapper.findComponent({ name: "ChartRenderer" });

describe("IncidentLogVolume", () => {
  beforeEach(() => {
    // ChartRenderer hands over the browser's clock; with the zone at UTC both agree.
    vi.stubEnv("TZ", "UTC");
  });
  afterEach(() => {
    wrapper.unmount();
    vi.unstubAllEnvs();
  });

  it("names what the chart holds for a screen reader", async () => {
    await render();
    expect(chart().props("label")).toContain("100");
    expect(find("errors").exists()).toBe(true);
  });

  it("keeps a dragged range on whole bars until it is cleared", async () => {
    await render();
    chart().vm.$emit("updated:dataZoom", {
      start: (START + 2.4 * MIN) / 1000,
      end: (START + 4.6 * MIN) / 1000,
    });
    await flushPromises();
    expect(wrapper.props("selection")).toEqual({
      startTime: START + 2 * MIN,
      endTime: START + 5 * MIN,
    });
    expect(chart().exists()).toBe(true);
    await find("clear").trigger("click");
    expect(wrapper.props("selection")).toBeNull();
    expect(find("clear").exists()).toBe(false);
  });

  it("picks one bar on a click, but not on a firing's mark or an empty brush", async () => {
    await render();
    chart().vm.$emit("click", { dataIndex: 0, componentType: "markLine" });
    chart().vm.$emit("updated:dataZoom", { start: 5, end: 5 });
    chart().vm.$emit("click", undefined);
    await flushPromises();
    expect(wrapper.props("selection")).toBeNull();
    chart().vm.$emit("click", { dataIndex: 3, componentType: "series" });
    await flushPromises();
    expect(wrapper.props("selection")).toEqual({
      startTime: START + 3 * MIN,
      endTime: START + 4 * MIN,
    });
  });

  it("picks a range from the keyboard only once the thumb rests", async () => {
    await render();
    const slider = wrapper.findComponent({ name: "ORange" });
    slider.vm.$emit("update:modelValue", { min: 1, max: 4 });
    await flushPromises();
    expect(wrapper.props("selection")).toBeNull();
    slider.vm.$emit("change", { min: 1, max: 4 });
    await flushPromises();
    expect(wrapper.props("selection")).toEqual({
      startTime: START + MIN,
      endTime: START + 4 * MIN,
    });
    expect(slider.props("modelValue")).toEqual({ min: 1, max: 4 });
  });

  it("shows one state at a time, and asks again on retry", async () => {
    await render({ loading: true, bars: [] });
    expect(find("loading").exists()).toBe(true);
    await wrapper.setProps({ loading: false });
    expect(find("empty").exists()).toBe(true);
    await wrapper.setProps({ failed: true });
    expect(find("empty").exists()).toBe(false);
    await find("retry").trigger("click");
    expect(wrapper.emitted("retry")).toHaveLength(1);
    await wrapper.setProps({ refused: true });
    expect(find("error").exists()).toBe(false);
    expect(find("refused").exists()).toBe(true);
  });

  it("names the streams left out, and hides the errors it can't count", async () => {
    await render({ missing: ["web"], errorsKnown: "none" });
    expect(find("missing").text()).toContain("web");
    expect(find("errors").exists()).toBe(false);
  });
});
