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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { computed, nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import grouped from "@/test/fixtures/alerts/evaluate-grouped-fired.json";
import noSeries from "@/test/fixtures/alerts/evaluate-promql-no-series.json";
import { ALERT_TEST_RUN_KEY, createAlertTestRun } from "@/composables/alerts/useAlertTestRun";
import { testRunKey } from "@/utils/alerts/alertTestRun";
import AlertTestRun from "./AlertTestRun.vue";
import { ALERT_FORM_CONTEXT_KEY } from "./alertFormContext";

const evaluate = vi.fn();
const testSend = vi.fn();
vi.mock("@/services/alerts", () => ({
  default: { evaluate: (...a: unknown[]) => evaluate(...a) },
}));
vi.mock("@/services/alert_destination", () => ({
  default: { testSend: (...a: unknown[]) => testSend(...a) },
}));
const splitRun = vi.fn();
const splitPartial = vi.hoisted(() => ({ value: false }));
vi.mock("@/composables/alerts/useAlertStreamQuery", async () => {
  const { ref } = await import("vue");
  const state = ref("idle");
  const hits = ref<Record<string, unknown>[]>([]);
  return {
    useAlertStreamQuery: () => ({
      state,
      hits,
      partial: splitPartial,
      cancel: () => {},
      run: (req: unknown) => {
        splitRun(req);
        hits.value = [{ v: "Killing", n: 900 }];
        state.value = "ready";
      },
    }),
  };
});

const BODY = {
  stream_type: "logs",
  stream_name: "app_logs",
  is_real_time: false,
  query_condition: { type: "custom" },
  trigger_condition: { period: 10, operator: ">=", threshold: 1, frequency: 10, silence: 30 },
} as any;

const blocked = { response: { status: 403, data: { code: 403, message: "Writes are disabled" } } };

const mountRun = (props: Record<string, unknown> = {}) => {
  const run = createAlertTestRun();
  run.currentKey.value = testRunKey(BODY);
  const wrapper = mount(AlertTestRun, {
    props: { body: BODY, folder: "f1", destinations: [], ...props },
    global: { plugins: [i18n, store], provide: { [ALERT_TEST_RUN_KEY]: run } },
  });
  return { wrapper, run };
};
const text = (w: ReturnType<typeof mountRun>["wrapper"], id: string) =>
  w.find(`[data-test="alert-test-run-${id}"]`).text();

afterEach(() => vi.clearAllMocks());

describe("AlertTestRun", () => {
  it("tests the unsaved alert on open and lists the groups that fired", async () => {
    evaluate.mockResolvedValue({ data: grouped });
    const { wrapper } = mountRun();
    await nextTick();
    expect(text(wrapper, "running")).toContain("Testing 144 checks over the last 24 hours");
    await flushPromises();

    expect(evaluate).toHaveBeenCalledWith("default", { alert: BODY }, "f1", expect.anything(), {
      track: true,
    });
    // No destination is chosen, so the day is told as firings, not notifications.
    expect(text(wrapper, "summary")).toContain("would have fired in 2 checks, for 2 groups");
    expect(text(wrapper, "summary")).toContain("no destination chosen");
    expect(text(wrapper, "groups")).toContain("checkout");
    expect(text(wrapper, "groups")).toContain("2 checks");
    // The day's strip lives in this panel, so Test it never adds a row to the form.
    expect(wrapper.findAll('[data-test="add-alert-backtest-hour-fired"]')).toHaveLength(1);

    await wrapper.find('[data-test="alert-test-run-rerun"]').trigger("click");
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("counts an AutoResolve picked in Destinations as somewhere the alert goes", async () => {
    evaluate.mockResolvedValue({ data: grouped });
    const run = createAlertTestRun();
    run.currentKey.value = testRunKey(BODY);
    const wrapper = mount(AlertTestRun, {
      props: { body: BODY, folder: "f1", destinations: [] },
      global: {
        plugins: [i18n, store],
        provide: {
          [ALERT_TEST_RUN_KEY]: run,
          [ALERT_FORM_CONTEXT_KEY]: { autoResolves: computed(() => ["s-scale"]) },
        },
      },
    });
    await flushPromises();

    expect(text(wrapper, "summary")).not.toContain("no destination chosen");
  });

  it.each([
    { whole: true, cut: false },
    { whole: false, cut: true },
  ])(
    "splits a real-time day by value only when the whole day was read: $whole",
    async ({ whole, cut }) => {
      splitPartial.value = cut;
      const conditions = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          { filterType: "condition", column: "reason", operator: "in", value: ["Killing", "OOM"] },
        ],
      };
      const body = { ...BODY, is_real_time: true, query_condition: { type: "custom", conditions } };
      evaluate.mockResolvedValue({ data: { ...grouped, is_real_time: true } });
      const run = createAlertTestRun();
      run.currentKey.value = testRunKey(body);
      const wrapper = mount(AlertTestRun, {
        props: { body, destinations: [] },
        global: { plugins: [i18n, store], provide: { [ALERT_TEST_RUN_KEY]: run } },
      });
      await flushPromises();
      expect(wrapper.find('[data-test="alert-test-run-by-value"]').exists()).toBe(whole);
      splitPartial.value = false;
      splitRun.mockClear();
    },
  );

  it("splits a real-time day by the filter's values and counts the day from that split", async () => {
    const group = {
      filterType: "group",
      logicalOperator: "AND",
      conditions: [
        { filterType: "condition", column: "reason", operator: "in", value: ["Killing", "OOM"] },
      ],
    };
    const body = {
      ...BODY,
      is_real_time: true,
      query_condition: { type: "custom", conditions: { version: 2, conditions: group } },
    };
    const realTime = {
      ...grouped,
      is_real_time: true,
      checks: grouped.checks.map((c) => ({ ...c, value: 10 })),
      summary: { ...grouped.summary, groups_fired: [] },
    };
    evaluate.mockResolvedValue({ data: realTime });
    const run = createAlertTestRun();
    run.currentKey.value = testRunKey(body);
    run.eventDay.value = {
      events: 880,
      windows: [{ startMs: 0, events: 880, minutes: 60 }],
      startMs: 1000,
    };
    const wrapper = mount(AlertTestRun, {
      props: { body, destinations: [] },
      global: { plugins: [i18n, store], provide: { [ALERT_TEST_RUN_KEY]: run } },
    });
    await flushPromises();
    expect(splitRun.mock.calls[0][0]).toMatchObject({ startTime: 1_000_000 });
    expect(splitRun.mock.calls[0][0].sql).toContain("WHERE reason IN ('Killing', 'OOM')");
    expect(text(wrapper, "by-value")).toBe("Of these: Killing 900 and OOM 0.");
    expect(text(wrapper, "summary")).toContain("900 matching events");

    // An edited filter drops the breakdown: its new value was never searched.
    group.conditions = [{ ...group.conditions[0], value: ["Killing", "Evicted"] }];
    run.currentKey.value = "edited";
    await wrapper.setProps({ body: JSON.parse(JSON.stringify(body)) });
    expect(wrapper.find('[data-test="alert-test-run-by-value"]').exists()).toBe(false);
    expect(splitRun).toHaveBeenCalledTimes(1);
  });

  it("states its promise, takes focus on open and closes on Escape", async () => {
    evaluate.mockReturnValue(new Promise(() => {}));
    const run = createAlertTestRun();
    const wrapper = mount(AlertTestRun, {
      attachTo: document.body,
      props: { body: BODY, destinations: [] },
      global: { plugins: [i18n, store], provide: { [ALERT_TEST_RUN_KEY]: run } },
    });
    expect(text(wrapper, "title")).toBe("Dry Run");
    expect(text(wrapper, "subtitle")).toBe(
      "How this alert would have behaved over the last 24 hours. Nothing is sent or saved.",
    );
    expect(document.activeElement).toBe(wrapper.find('[data-test="alert-test-run-title"]').element);
    await wrapper.find('[data-test="alert-test-run"]').trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });

  it("shows no day strip when no check was due", async () => {
    evaluate.mockResolvedValue({ data: { ...grouped, checks: [], end: 0 } });
    const { wrapper } = mountRun();
    await flushPromises();
    expect(text(wrapper, "summary")).toBe("No check was due in the last 24 hours.");
    expect(wrapper.find('[data-test="alert-test-run-day"]').exists()).toBe(false);
  });

  it("says the stream had no data when an unfiltered day found nothing", async () => {
    const empty = {
      ...grouped,
      checks: grouped.checks.map((c) => ({
        ...c,
        state: "quiet",
        fired: false,
        reason: "no_data",
        value: 0,
      })),
      summary: {
        ...grouped.summary,
        fired: 0,
        notifications: 0,
        notified_at: [],
        groups_fired: [],
      },
    };
    evaluate.mockResolvedValue({ data: empty });
    const { wrapper } = mountRun();
    await flushPromises();
    expect(text(wrapper, "matchedNothing")).toBe("No data in 24 h");
  });

  it("says a PromQL query returned no data instead of advising a threshold change", async () => {
    const body = {
      ...BODY,
      query_condition: { type: "promql", promql: "http_requests_total" },
    };
    const noData = {
      ...noSeries,
      checks: noSeries.checks.map((c) => ({ ...c, reason: "below_threshold" })),
      diagnostics: { metrics: [{ name: "http_requests_total", series: 0 }] },
    };
    evaluate.mockResolvedValue({ data: noData });
    const run = createAlertTestRun();
    run.currentKey.value = testRunKey(body);
    const wrapper = mount(AlertTestRun, {
      props: { body, destinations: [] },
      global: { plugins: [i18n, store], provide: { [ALERT_TEST_RUN_KEY]: run } },
    });
    await flushPromises();
    expect(text(wrapper, "noSeries")).toContain("has no data");
    expect(wrapper.text()).not.toContain("threshold");
  });

  it("says in red what stopped the test", async () => {
    evaluate.mockRejectedValue(blocked);
    const { wrapper } = mountRun();
    await flushPromises();

    const failed = wrapper.find('[data-test="alert-test-run-failed"]');
    expect(failed.attributes("role")).toBe("alert");
    expect(failed.classes()).toContain("text-status-error-text");
    expect(failed.text()).toBe("Couldn't test the alert: Writes are disabled");
  });

  it("marks the answer as old once the alert changes", async () => {
    evaluate.mockResolvedValue({ data: grouped });
    const { wrapper, run } = mountRun();
    await flushPromises();
    expect(wrapper.find('[data-test="alert-test-run-stale"]').exists()).toBe(false);

    run.currentKey.value = "another alert";
    await flushPromises();
    expect(run.fresh.value).toBeNull();
    expect(wrapper.find('[data-test="alert-test-run-stale"]').exists()).toBe(true);
    // Only the page's Save is primary, so Run again stays outline when the answer is old.
    expect(wrapper.findComponent('[data-test="alert-test-run-rerun"]').props("variant")).toBe(
      "outline",
    );
  });

  it("keeps only the latest of two runs", async () => {
    let answerFirst: (v: unknown) => void = () => {};
    evaluate
      .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValueOnce({ data: grouped });
    const { run } = mountRun();
    void run.run("default", BODY, i18n.global.t as any, "f1");
    await flushPromises();
    answerFirst({ data: { ...grouped, summary: { ...grouped.summary, notifications: 0 } } });
    await flushPromises();
    expect(run.result.value).toEqual(grouped);
  });

  it("says how long a slow test has run once it passes 10 seconds", async () => {
    vi.useFakeTimers();
    evaluate.mockReturnValue(new Promise(() => {}));
    const { wrapper } = mountRun();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(wrapper.find('[data-test="alert-test-run-elapsed"]').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(text(wrapper, "elapsed")).toContain("12");
    vi.useRealTimers();
  });

  it("closes when a first test is cancelled", async () => {
    evaluate.mockReturnValue(new Promise(() => {}));
    const { wrapper } = mountRun();
    await nextTick();
    await wrapper.find('[data-test="alert-test-run-cancel"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("asks for a destination before it can send a test message", async () => {
    evaluate.mockResolvedValue({ data: grouped });
    const { wrapper } = mountRun();
    await flushPromises();
    expect(wrapper.find('[data-test="alert-test-run-send"]').exists()).toBe(false);
    expect(text(wrapper, "no-destination")).toBe("Pick a destination to send a test message");
  });

  it("sends to every destination after the confirm and says what each answered, once per reason", async () => {
    evaluate.mockResolvedValue({ data: grouped });
    testSend.mockImplementation(({ destination_name }: { destination_name: string }) =>
      destination_name === "slack" ? Promise.resolve({ data: {} }) : Promise.reject(blocked),
    );
    const { wrapper } = mountRun({ destinations: ["slack", "pager", "mail"] });
    await flushPromises();
    expect(wrapper.find('[data-test="alert-test-run-send"]').text()).toBe("Send Real Test Message");
    expect(text(wrapper, "send-note")).toBe("Delivers a message to slack, pager, and mail now.");

    await wrapper.find('[data-test="alert-test-run-send"]').trigger("click");
    expect(testSend).not.toHaveBeenCalled();
    wrapper.findComponent({ name: "ConfirmDialog" }).vm.$emit("update:ok");
    await flushPromises();

    expect(testSend).toHaveBeenCalledTimes(3);
    expect(testSend.mock.calls[0][0]).toMatchObject({ org_identifier: "default" });
    expect(testSend.mock.calls[0][0].data.definition).toBeTruthy();
    expect(testSend.mock.calls[0][1]).toEqual({ silentForbidden: true });
    const lines = wrapper.findAll('[data-test="alert-test-run-send-result"]').map((l) => l.text());
    expect(lines).toEqual([
      "Test message sent to slack",
      "Couldn't send the test message to pager and mail: Writes are disabled",
    ]);
    // The answer above keeps its room: send results are not added to the fixed action bar.
    expect(
      wrapper
        .find('[data-test="alert-test-run-actions"] [data-test="alert-test-run-send-result"]')
        .exists(),
    ).toBe(false);
  });
});
