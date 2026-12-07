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
import { toZonedTime } from "date-fns-tz";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import DrilldownHistogramStrip from "./DrilldownHistogramStrip.vue";
import type { DrillDownRange } from "./types";

// `__esModule` is load-bearing: the strip reaches this through defineAsyncComponent.
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: {
    name: "ChartRenderer",
    props: ["data", "label"],
    emits: ["updated:dataZoom", "click", "finished"],
    template: '<div class="chart-renderer-stub" />',
  },
}));

const STEP = 60_000_000;
const RANGE_START = Date.UTC(2026, 0, 1, 9, 0, 0) * 1000;
const range = { start: RANGE_START, end: RANGE_START + 120 * STEP };
const buckets = Array.from({ length: 120 }, (_, i) => ({ ts: RANGE_START + i * STEP, count: 1 }));
const at = (hour: number, minute = 0, second = 0) =>
  Date.UTC(2026, 0, 1, hour, minute, second) * 1000;

let wrapper: VueWrapper | null = null;
const processZone = process.env.TZ;

const mountStrip = (selection: DrillDownRange | null = null) => {
  wrapper = mount(DrilldownHistogramStrip, {
    props: { buckets, interval: STEP, loading: false, range, selection },
    global: { plugins: [i18n, store] },
  });
  return wrapper;
};

const chart = async () => {
  await import("@/components/dashboards/panels/ChartRenderer.vue");
  await flushPromises();
  return wrapper!.findComponent({ name: "ChartRenderer" });
};

type BandEdge = { xAxis: number | Date };
const bandEdges = async (): Promise<number[]> => {
  const options = (await chart()).props("data").options as {
    series: { markArea: { data: BandEdge[][] } }[];
  };
  return options.series[0].markArea.data[0].map((edge) => new Date(edge.xAxis).getTime());
};

describe("DrilldownHistogramStrip time zones", () => {
  beforeEach(() => {
    // A browser east of UTC is where a zone-blind conversion moves the window.
    process.env.TZ = "Asia/Kolkata";
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    process.env.TZ = processZone;
    store.state.timezone = "UTC";
  });

  it("reads a brush at 10:00 as 10:00 when the app zone is UTC", async () => {
    store.state.timezone = "UTC";
    mountStrip();
    (await chart()).vm.$emit("updated:dataZoom", {
      start: at(10, 0, 10) / 1000,
      end: at(10, 0, 50) / 1000,
    });
    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([
      { start: at(10), end: at(10, 1) - 1 },
    ]);
  });

  it("reads a brush in a non-UTC app zone back to the instant drawn there", async () => {
    store.state.timezone = "America/New_York";
    mountStrip();
    const drawn = (us: number) => toZonedTime(us / 1000, "America/New_York").getTime();
    (await chart()).vm.$emit("updated:dataZoom", {
      start: drawn(at(10, 0, 10)),
      end: drawn(at(10, 0, 50)),
    });
    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([
      { start: at(10), end: at(10, 1) - 1 },
    ]);
  });

  it.each(["UTC", "Asia/Kolkata", "America/New_York"])(
    "brushing the drawn band in %s gives back the same window",
    async (zone) => {
      store.state.timezone = zone;
      const selection = { start: at(10, 5), end: at(10, 8) - 1 };
      mountStrip(selection);
      const [start, end] = await bandEdges();
      (await chart()).vm.$emit("updated:dataZoom", { start, end });
      expect(wrapper!.emitted("update:selection")?.[0]).toEqual([selection]);
    },
  );
});
