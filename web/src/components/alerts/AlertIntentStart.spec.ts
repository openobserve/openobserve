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

import { flushPromises, mount } from "@vue/test-utils";
import { computed, defineComponent, h, provide, reactive, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { set } from "lodash-es";
import AlertIntentStart from "@/components/alerts/AlertIntentStart.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { queryClient } from "@/composables/query/queryClient";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { compareFunction, compareRule, type IntentFill } from "@/utils/alerts/alertIntents";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { ALERT_FORM_CONTEXT_KEY } from "@/components/alerts/alertFormContext";

const SERIES = ["a", "b", "c", "d"].map((host) => ({ __name__: "m", host }));
// What each read answers; a test swaps one to stand for a live metric or a failed read.
const seriesReads = vi.hoisted(() => ({
  hour: async (): Promise<Record<string, string>[]> => [],
  day: null as null | (() => Promise<Record<string, string>[]>),
}));

vi.mock("@/services/alert_preview.queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  promqlHourSeriesQuery: (_org: string, metric: string) => ({
    queryKey: ["spec-hour-series", metric],
    queryFn: () => seriesReads.hour(),
    staleTime: 0,
    retry: false,
  }),
  // The metric was quiet for the last hour, so its labels come from the day.
  promqlDaySeriesQuery: (_org: string, metric: string) => ({
    queryKey: ["spec-series", metric],
    queryFn: async () => (seriesReads.day ? seriesReads.day() : SERIES),
    staleTime: 0,
    retry: false,
  }),
}));
vi.mock("@/services/alerts.queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  firingAlertsQuery: () => ({ queryKey: ["spec-alerts"], queryFn: async () => ({ list: [] }) }),
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// A logs stream whose one text field splits its events three ways, as the sample and shape searches see it.
const { REASONS } = vi.hoisted(() => ({ REASONS: { Killing: 60, Pulled: 30, Failed: 10 } }));
vi.mock("@/composables/alerts/useAlertStreamQuery", async () => {
  const { ref } = await import("vue");
  return {
    useAlertStreamQuery: () => {
      const state = ref("idle");
      const hits = ref<Record<string, unknown>[]>([]);
      const run = async (req: { size: number }) => {
        state.value = "loading";
        await searchGate.wait;
        const reasons = Object.entries(REASONS);
        hits.value =
          req.size === 1
            ? [{ t: 100, c0: 100, d0: 3, v0: reasons.map(([value, count]) => ({ value, count })) }]
            : reasons.map(([reason]) => ({ reason }));
        state.value = "ready";
      };
      return { state, hits, run, cancel: () => {} };
    },
  };
});
// What the value list can show; a test swaps it to stand for counts still on their way.
// Holds the searches open, so a test can look at the form while they run.
const searchGate = vi.hoisted(() => ({ wait: Promise.resolve() as Promise<void> }));
const REASON_LIST = Object.entries(REASONS).map(([value, count]) => ({ value, count }));
const listed = ref({ values: REASON_LIST, counted: true, loading: false });
vi.mock("@/composables/alerts/useStreamDiscovery", async (importOriginal) => {
  const entry = {
    state: "ready",
    truncated: false,
    at: 0,
    values: Object.entries(REASONS).map(([value, count]) => ({ value, count })),
  };
  return {
    ...(await importOriginal<object>()),
    cachedValueCounts: () => entry,
    loadValueCounts: async () => entry,
    // The 24-hour counts never land here, so no test passes by waiting for them.
    loadFieldValues: () => new Promise(() => {}),
    fieldValueList: () => listed.value,
  };
});

// Stands in for AddAlert: it writes what a chip fills into the form and folds step 1 away and back.
const mountStep = (stream: "metrics" | "logs" = "metrics", formContext?: object) => {
  const values = reactive<Record<string, unknown>>({});
  const form = { useStore: <R>(pick: (s: any) => R) => computed(() => pick({ values })) };
  const shown = ref(true);
  const active = ref<string | null>(null);
  const applied = ref(false);
  const columnsLoading = ref(false);
  const fills: IntentFill[] = [];
  const Host = defineComponent({
    setup() {
      provide(FORM_CONTEXT_KEY, form as never);
      if (formContext) provide(ALERT_FORM_CONTEXT_KEY, formContext as never);
      return () =>
        shown.value
          ? h(AlertIntentStart, {
              streamType: stream,
              streamName: "m",
              columns:
                stream === "logs"
                  ? [{ value: "reason", type: "Utf8" }]
                  : [{ value: "host" }, { value: "value" }],
              columnsLoading: columnsLoading.value,
              metricStreams: [{ name: "m", metrics_meta: { metric_type: "gauge" } }],
              periodMinutes: 10,
              anomalyAvailable: false,
              sentence: true,
              showLibrary: false,
              active: active.value,
              applied: applied.value,
              onApply: ({ fill }: { fill: IntentFill }) => {
                fills.push(fill);
                Object.entries(fill.values).forEach(([path, v]) => set(values, path, v));
                active.value = fill.intent;
                applied.value = true;
              },
              onPending: ({ intent }: { intent: string }) => {
                active.value = intent;
                applied.value = false;
              },
            })
          : null;
    },
  });
  const wrapper = mount(Host, { global: { provide: { store }, plugins: [i18n] } });
  const select = (id: string) =>
    wrapper
      .findAllComponents(OSelect)
      .find((c) => c.vm.$attrs["data-test"] === `add-alert-intent-slot-${id}`)!;
  const toggleStep = async () => {
    shown.value = false;
    await flushPromises();
    shown.value = true;
    await flushPromises();
  };
  return { wrapper, select, toggleStep, fills, values, columnsLoading };
};

describe("AlertIntentStart", () => {
  it("a chip pressed before the stream's fields load still gets its suggestion", async () => {
    const { wrapper, select, fills, columnsLoading } = mountStep("logs");
    columnsLoading.value = true;
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-countWhere"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-intent-loading"]').exists()).toBe(true);
    expect(fills).toHaveLength(0);
    columnsLoading.value = false;
    await flushPromises();
    expect(select("field").props("modelValue")).toBe("reason");
    expect(fills).toHaveLength(1);
  });

  it("another pick keeps the answer to firing while last week has no data", async () => {
    const { wrapper, select, fills, values } = mountStep("logs");
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-compareLastWeek"]').trigger("click");
    await flushPromises();
    const path = "query_condition.vrl_function";
    expect(compareRule(String(fills.at(-1)?.values[path]))?.needsBaseline).toBe(true);
    set(values, path, compareFunction(2));
    await flushPromises();
    select("value").vm.$emit("update:modelValue", ["Pulled"]);
    select("value").vm.$emit("close");
    await flushPromises();
    expect(compareRule(String(fills.at(-1)?.values[path]))?.needsBaseline).toBe(false);
  });

  describe("while the searches for its suggestions still run", () => {
    let finish = () => {};
    beforeEach(() => {
      searchGate.wait = new Promise((resolve) => (finish = resolve));
    });
    afterEach(() => {
      searchGate.wait = Promise.resolve();
    });
    const find = (w: ReturnType<typeof mountStep>["wrapper"], id: string) =>
      w.find(`[data-test="add-alert-intent-${id}"]`);

    it("selects the chip and shows its sentence at once, and says what it is reading", async () => {
      const { wrapper, select, fills } = mountStep("logs");
      await flushPromises();
      await find(wrapper, "countWhere").trigger("click");
      await flushPromises();
      const chip = find(wrapper, "countWhere");
      expect(chip.attributes("aria-pressed")).toBe("true");
      expect(chip.text()).not.toBe("");
      expect(find(wrapper, "sentence").exists()).toBe(true);
      expect(find(wrapper, "field-loading").exists()).toBe(true);
      const note = find(wrapper, "loading");
      expect(note.attributes("role")).toBe("status");
      expect(note.text()).toContain("Reading recent events in m");
      expect(fills).toHaveLength(0);

      finish();
      await flushPromises();
      expect(find(wrapper, "loading").exists()).toBe(false);
      expect(find(wrapper, "field-loading").exists()).toBe(false);
      expect(select("field").props("modelValue")).toBe("reason");
      expect(fills).toHaveLength(1);
    });

    it("keeps a field and value the user picks first, and the late suggestion changes nothing", async () => {
      const { wrapper, select, fills } = mountStep("logs");
      await flushPromises();
      await find(wrapper, "compareLastWeek").trigger("click");
      await flushPromises();
      select("field").vm.$emit("update:modelValue", "host");
      await flushPromises();
      select("value").vm.$emit("update:modelValue", ["web-1"]);
      select("value").vm.$emit("close");
      await flushPromises();
      expect(find(wrapper, "loading").exists()).toBe(false);
      const written = fills.length;
      expect(written).toBeGreaterThan(0);

      finish();
      await flushPromises();
      expect(fills).toHaveLength(written);
      expect(select("field").props("modelValue")).toBe("host");
      expect(select("value").props("modelValue")).toEqual(["web-1"]);
    });

    it("drops the late suggestion once the user builds it by hand", async () => {
      const { wrapper, fills } = mountStep("logs");
      await flushPromises();
      await find(wrapper, "countWhere").trigger("click");
      await wrapper.find('[data-test="add-alert-start-from-scratch"]').trigger("click");
      finish();
      await flushPromises();
      expect(fills).toHaveLength(0);
    });
  });

  it("offers Write PromQL on a metric only, and hands up a starter query for it", async () => {
    const metric = mountStep();
    await flushPromises();
    await metric.wrapper.find('[data-test="add-alert-intent-promql"]').trigger("click");
    const [[promql]] = metric.wrapper.findComponent(AlertIntentStart).emitted("scratch")!;
    expect(promql).toContain("m");
    const logs = mountStep("logs");
    await flushPromises();
    expect(logs.wrapper.find('[data-test="add-alert-intent-promql"]').exists()).toBe(false);
  });

  it("opens a starter as one alert, and keeps the user's picks when the step folds away and back", async () => {
    const { wrapper, select, toggleStep, fills, values } = mountStep();
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-metricAbove"]').trigger("click");
    await flushPromises();
    expect(fills.at(-1)?.values["query_condition.aggregation"]).toMatchObject({
      group_by: [],
      multi_alert: false,
    });
    select("agg").vm.$emit("update:modelValue", "p95");
    select("group").vm.$emit("update:modelValue", ["host"]);
    await flushPromises();
    expect(fills.at(-1)?.values["query_condition.aggregation"]).toMatchObject({
      group_by: ["host"],
      multi_alert: true,
    });
    await toggleStep();
    expect(select("agg").props("modelValue")).toBe("p95");
    expect(select("group").props("modelValue")).toEqual(["host"]);
    set(values, "query_condition.aggregation.group_by", ["host", "dc"]);
    await flushPromises();
    expect(select("group").props("modelValue")).toEqual(["host", "dc"]);
    const applied = fills.length;
    await wrapper.find('[data-test="add-alert-intent-metricAbove"]').trigger("click");
    await flushPromises();
    expect(fills.length).toBe(applied);
    await wrapper.find('[data-test="add-alert-intent-ratio"]').trigger("click");
    await flushPromises();
    select("label").vm.$emit("update:modelValue", "host");
    await flushPromises();
    await toggleStep();
    expect(select("label").props("modelValue")).toBe("host");
  });

  it("tells the form what the sentence waits for, so Test it can wait with the same words", async () => {
    const conditionWaits = ref<unknown>(null);
    const { wrapper, select } = mountStep("logs", { conditionWaits });
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-countWhere"]').trigger("click");
    await flushPromises();
    expect(conditionWaits.value).toBeNull();
    select("value").vm.$emit("update:modelValue", []);
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-intent-threshold-waits"]').exists()).toBe(true);
    expect(String(conditionWaits.value)).toBe("Pick a value in Where first");
    select("field").vm.$emit("update:modelValue", "");
    await flushPromises();
    expect(String(conditionWaits.value)).toBe("Pick a field and value in Where first");
    expect(wrapper.get('[data-test="add-alert-intent-threshold-waits"]').text()).toBe(
      "Pick a field and value in Where first",
    );
    select("field").vm.$emit("update:modelValue", "reason");
    await flushPromises();
    select("value").vm.$emit("update:modelValue", ["Killing"]);
    await flushPromises();
    expect(conditionWaits.value).toBeNull();
    wrapper.unmount();
  });

  it("lists values before their counts, with a placeholder per count and no row moving once they land", async () => {
    const { wrapper, select } = mountStep("logs");
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-countWhere"]').trigger("click");
    await flushPromises();
    const rows = () =>
      (select("value").props("options") as Record<string, unknown>[]).map((o) => [
        o.value,
        o.suffix && String(o.suffix),
        o.countPending,
      ]);
    listed.value = {
      values: [
        { value: "Pulled", count: 3 },
        { value: "Failed", count: 1 },
      ],
      counted: false,
      loading: true,
    };
    await flushPromises();
    select("value").vm.$emit("open");
    await flushPromises();
    expect(rows()).toEqual([
      ["Pulled", undefined, true],
      ["Failed", undefined, true],
    ]);
    expect(select("value").props("loading")).toBe(false);

    const day = [
      { value: "Killing", count: 8_374_925 },
      { value: "Failed", count: 255_869 },
      { value: "Pulled", count: 900 },
    ];
    listed.value = { values: day, counted: true, loading: false };
    await flushPromises();
    expect(rows()).toEqual([
      ["Pulled", "900", false],
      ["Failed", "256K", false],
      ["Killing", "8.4M", false],
    ]);
    select("value").vm.$emit("close");
    await flushPromises();
    expect(rows().map(([value]) => value)).toEqual(["Killing", "Failed", "Pulled"]);
    listed.value = { values: REASON_LIST, counted: true, loading: false };
    wrapper.unmount();
  });

  it("names the Watch row when the percentile has no field to measure", async () => {
    const conditionWaits = ref<unknown>(null);
    const { wrapper, select } = mountStep("logs", { conditionWaits });
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-percentile"]').trigger("click");
    await flushPromises();
    select("measure").vm.$emit("update:modelValue", "");
    await flushPromises();
    expect(String(conditionWaits.value)).toBe("Pick a field in Watch first");
    wrapper.unmount();
  });

  it("leaves which events a per-event alert fires on to the user, and flags a typed value no event carried", async () => {
    const { wrapper, select } = mountStep("logs");
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-anyEvent"]').trigger("click");
    await flushPromises();
    expect(select("field").props("modelValue")).toBe("reason");
    expect(select("value").props("modelValue")).toEqual([]);
    // The empty value waits quietly; it turns into a field error only after a Save.
    expect(wrapper.find('[data-test="add-alert-intent-value-error"]').exists()).toBe(false);
    const notSeen = () => wrapper.find('[data-test="add-alert-intent-value-not-seen"]');
    select("value").vm.$emit("create", "OOMKilled");
    await flushPromises();
    expect(notSeen().text()).toContain("OOMKilled");
    select("value").vm.$emit("update:modelValue", ["Killing"]);
    await flushPromises();
    expect(notSeen().exists()).toBe(false);
  });

  it("a filter picked for Count events stays out of a percentile, whose sentence has none", async () => {
    const { wrapper, select, fills } = mountStep("logs");
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-countWhere"]').trigger("click");
    await flushPromises();
    const filters = () =>
      (fills.at(-1)?.values["query_condition.conditions"] as { conditions: unknown[] }).conditions;
    expect(filters()).toHaveLength(1);

    await wrapper.find('[data-test="add-alert-intent-percentile"]').trigger("click");
    select("measure").vm.$emit("update:modelValue", "took");
    await flushPromises();
    expect(fills.at(-1)?.intent).toBe("percentile");
    expect(filters()).toEqual([]);
    wrapper.unmount();
  });

  it("an emptied comparison factor is a number on its way, not a new factor", async () => {
    const { wrapper, fills } = mountStep("logs");
    await flushPromises();
    await wrapper.find('[data-test="add-alert-intent-compareLastWeek"]').trigger("click");
    await flushPromises();
    const factor = () =>
      wrapper
        .findAllComponents(OInput)
        .find((c) => c.vm.$attrs["data-test"] === "add-alert-intent-slot-factor")!;
    const before = fills.length;
    const shown = factor().props("modelValue");

    factor().vm.$emit("update:modelValue", "");
    await flushPromises();
    expect(fills).toHaveLength(before);
    expect(factor().props("modelValue")).toBe("");

    factor().vm.$emit("blur");
    await flushPromises();
    expect(factor().props("modelValue")).toBe(shown);

    factor().vm.$emit("update:modelValue", "5");
    await flushPromises();
    const rule = compareRule(String(fills.at(-1)?.values["query_condition.vrl_function"]));
    expect(rule?.factor).toBe(5);
    wrapper.unmount();
  });

  describe("a label value the metric's series lack", () => {
    afterEach(() => {
      seriesReads.hour = async () => [];
      seriesReads.day = null;
      queryClient.clear();
    });
    const typeValue = async (value: string) => {
      queryClient.clear();
      const { wrapper, select } = mountStep("metrics");
      await flushPromises();
      await wrapper.find('[data-test="add-alert-intent-ratio"]').trigger("click");
      await flushPromises();
      select("label").vm.$emit("update:modelValue", "host");
      await flushPromises();
      select("value").vm.$emit("create", value);
      await flushPromises();
      const line = wrapper.find('[data-test="add-alert-intent-value-not-seen"]');
      const text = line.exists() ? line.text() : "";
      wrapper.unmount();
      return text;
    };

    it("is called not seen only after the whole day was read", async () => {
      expect(await typeValue("zz")).toContain("zz");
    });

    it("that an earlier hour carried is not called unseen", async () => {
      seriesReads.hour = async () => SERIES;
      seriesReads.day = async () => [...SERIES, { __name__: "m", host: "zz" }];
      expect(await typeValue("zz")).toBe("");
    });

    it("says nothing when the series could not be read, or were cut at the server's limit", async () => {
      seriesReads.hour = async () => {
        throw new Error("down");
      };
      expect(await typeValue("zz")).toBe("");
      seriesReads.hour = async () => [];
      seriesReads.day = async () =>
        Array.from({ length: 1000 }, (_, i) => ({ __name__: "m", host: `h${i}` }));
      expect(await typeValue("zz")).toBe("");
    });
  });
});
