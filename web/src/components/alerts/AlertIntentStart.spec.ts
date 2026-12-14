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
import { describe, expect, it, vi } from "vitest";
import { set } from "lodash-es";
import AlertIntentStart from "@/components/alerts/AlertIntentStart.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import type { IntentFill } from "@/utils/alerts/alertIntents";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { ALERT_FORM_CONTEXT_KEY } from "@/components/alerts/alertFormContext";

const SERIES = ["a", "b", "c", "d"].map((host) => ({ __name__: "m", host }));

vi.mock("@/services/alert_preview.queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  promqlDaySeriesQuery: (_org: string, metric: string) => ({
    queryKey: ["spec-series", metric],
    queryFn: async () => SERIES,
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
        await Promise.resolve();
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
  };
});

// Stands in for AddAlert: it writes what a chip fills into the form and folds step 1 away and back.
const mountStep = (
  stream: "metrics" | "logs" = "metrics",
  formContext?: object,
  carried?: Record<string, unknown>,
) => {
  const values = reactive<Record<string, unknown>>({ ...carried });
  const form = { useStore: <R>(pick: (s: any) => R) => computed(() => pick({ values })) };
  const shown = ref(true);
  const active = ref<string | null>(carried ? "countWhere" : null);
  const applied = ref(false);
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
              metricStreams: [{ name: "m", metrics_meta: { metric_type: "gauge" } }],
              periodMinutes: 10,
              anomalyAvailable: false,
              sentence: true,
              showLibrary: false,
              active: active.value,
              applied: applied.value,
              defaultPick: !!carried && !applied.value,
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
  return { wrapper, select, toggleStep, fills, values };
};

describe("AlertIntentStart", () => {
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
    expect(String(conditionWaits.value)).toBe("Pick what is missing above first");
    select("value").vm.$emit("update:modelValue", ["Killing"]);
    await flushPromises();
    expect(conditionWaits.value).toBeNull();
    wrapper.unmount();
  });

  it("shows the filter and threshold a form arrives with, not a hold on the empty sentence", async () => {
    const conditionWaits = ref<unknown>(null);
    const { wrapper, select } = mountStep(
      "logs",
      { conditionWaits },
      {
        query_condition: {
          type: "custom",
          conditions: {
            filterType: "group",
            logicalOperator: "AND",
            groupId: "g",
            conditions: [
              { filterType: "condition", column: "level", operator: "=", value: "error", id: "c" },
            ],
          },
        },
        trigger_condition: { operator: ">=", threshold: 1 },
      },
    );
    await flushPromises();
    expect(select("field").props("modelValue")).toBe("level");
    expect(select("value").props("modelValue")).toEqual(["error"]);
    expect(wrapper.find('[data-test="add-alert-intent-threshold-waits"]').exists()).toBe(false);
    expect(conditionWaits.value).toBeNull();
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
});
