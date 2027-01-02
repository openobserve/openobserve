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
import { ref, type Ref } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";
import { b64DecodeUnicode } from "@/utils/zincutils";
import {
  ALERT_BACKTEST_SIGNAL_KEY,
  ALERT_SUGGESTIONS_KEY,
} from "@/composables/alerts/useAlertSuggestions";
import type { BacktestSignal } from "./alertSuggestions";
import { ALERT_TEST_RUN_KEY, createAlertTestRun } from "@/composables/alerts/useAlertTestRun";
import grouped from "@/test/fixtures/alerts/evaluate-grouped-fired.json";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import AlertBacktest from "./AlertBacktest.vue";
import { ALERT_FORM_CONTEXT_KEY } from "./alertFormContext";

interface StreamHandlers {
  data: (payload: unknown, response: unknown) => void;
  error: () => void;
  complete: () => void;
}

interface StreamCall {
  request: {
    traceId: string;
    queryReq: { query: { sql: string; start_time: number; end_time: number; size: number } };
  };
  handlers: StreamHandlers;
}

const calls: StreamCall[] = [];
const cancelMock = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (request: StreamCall["request"], handlers: StreamHandlers) =>
      calls.push({ request, handlers }),
    cancelStreamQueryBasedOnRequestId: cancelMock,
  }),
}));

vi.mock("@/stores", () => ({ default: store }));

const SQL = (stream: string) =>
  `SELECT histogram(_timestamp) AS zo_sql_key, COUNT(*) as zo_sql_val FROM "${stream}" GROUP BY zo_sql_key ORDER BY zo_sql_key ASC`;

const NOW = Date.UTC(2026, 10, 5, 12, 0);
const TRIGGER = { frequency: 5, frequency_type: "minutes", silence: 0 };

const mountBacktest = (
  query = SQL("default"),
  signal: Ref<BacktestSignal | null> = ref(null),
  { testRun, formContext, suggestions, ...extra }: Record<string, unknown> = {},
): VueWrapper =>
  mount(AlertBacktest, {
    props: {
      query,
      streamType: "logs",
      period: 10,
      operator: ">=",
      threshold: 5,
      triggerCondition: TRIGGER,
      ...extra,
    },
    global: {
      plugins: [i18n],
      provide: {
        [ALERT_BACKTEST_SIGNAL_KEY]: signal,
        ...(testRun ? { [ALERT_TEST_RUN_KEY]: testRun } : {}),
        ...(formContext ? { [ALERT_FORM_CONTEXT_KEY]: formContext } : {}),
        ...(suggestions ? { [ALERT_SUGGESTIONS_KEY]: suggestions } : {}),
      },
    },
  });

const respond = (call: StreamCall, hits: Record<string, unknown>[]) => {
  call.handlers.data(null, { type: "search_response_hits", content: { results: { hits } } });
  call.handlers.complete();
};

// The server read only from `fromMs` on, as a query range limit on the stream makes it.
const CLAMP = "Query duration is modified due to query range restriction of 1 hours";
const cutTo = (call: StreamCall, fromMs: number) =>
  call.handlers.data(null, {
    type: "search_response_metadata",
    content: {
      results: { is_partial: true, function_error: [CLAMP], new_start_time: fromMs * 1000 },
    },
  });
const resultText = (wrapper: VueWrapper) =>
  wrapper.find('[data-test="add-alert-backtest-result-text"]').text();
const dashed = (wrapper: VueWrapper) =>
  wrapper
    .findAll('[data-test="add-alert-backtest-hour"]')
    .filter((h) => h.classes().includes("border-dashed")).length;

const tips = (wrapper: VueWrapper) =>
  wrapper.findAllComponents(OTooltip).map((tip) => String(tip.props("content")));

const status = (wrapper: VueWrapper) =>
  wrapper.find('[data-test="add-alert-backtest-status"]').text();

describe("AlertBacktest", () => {
  let observer: ReturnType<typeof installFakeIntersectionObserver>;

  beforeEach(() => {
    observer = installFakeIntersectionObserver({ autoVisible: true });
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    calls.length = 0;
    cancelMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    observer.restore();
  });

  it.each([
    ["the look-back grows", { period: 60 }],
    [
      "the cron changes",
      { triggerCondition: { frequency_type: "cron", cron: "0 * * * *", timezone: "UTC" } },
    ],
  ])("scans again when %s", async (_name, change) => {
    const first =
      "triggerCondition" in (change as object)
        ? { triggerCondition: { frequency_type: "cron", cron: "* * * * *", timezone: "UTC" } }
        : {};
    const wrapper = mountBacktest(SQL("default"), ref(null), first);
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(1);
    await wrapper.setProps(change as Record<string, unknown>);
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(2);
  });

  it("scans nothing and draws no row for a cron whose year leaves the day out", async () => {
    const wrapper = mountBacktest(SQL("default"), ref(null), {
      triggerCondition: { frequency_type: "cron", cron: "0 0 9 * * * 2027", timezone: "UTC" },
    });
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(0);
    expect(wrapper.find('[data-test="add-alert-backtest"]').exists()).toBe(false);
  });

  it("never draws unread hours as quiet ones: they pulse while loading and are dashed after a failure", async () => {
    const wrapper = mountBacktest();
    const hours = () => wrapper.findAll('[data-test="add-alert-backtest-hour"]');
    const loading = () => wrapper.findAll('[data-test="add-alert-backtest-hour-loading"]');
    await vi.advanceTimersByTimeAsync(700);
    expect(loading()).toHaveLength(24);
    expect(hours()).toHaveLength(0);
    expect(wrapper.find('[data-test="add-alert-backtest-spinner"]').exists()).toBe(true);

    calls[0].handlers.error();
    await flushPromises();
    expect(loading()).toHaveLength(0);
    expect(wrapper.find('[data-test="add-alert-backtest-spinner"]').exists()).toBe(false);
    expect(hours()).toHaveLength(24);
    expect(hours().every((h) => h.classes().includes("border-dashed"))).toBe(true);

    await wrapper.find('[data-test="add-alert-backtest-retry"]').trigger("click");
    expect(loading()).toHaveLength(24);
    respond(calls[1], [{ zo_sql_key: "2026-11-05T11:00:00", zo_sql_val: 1 }]);
    await flushPromises();
    expect(loading()).toHaveLength(0);
    expect(hours()).toHaveLength(24);
    expect(hours().some((h) => h.classes().includes("border-dashed"))).toBe(false);
  });

  it.each([
    [
      "nothing fired",
      1,
      "Over the last 2 hours this would not have fired. Highest value 1, threshold 5.",
    ],
    ["it fired", 9, "Would have alerted 2 times in the last 2 hours, last at 11:55."],
  ])("says the hours it read when a range limit cut the day and %s", async (_name, value, text) => {
    const signal = ref<BacktestSignal | null>(null);
    const wrapper = mountBacktest(SQL("default"), signal);
    await vi.advanceTimersByTimeAsync(700);
    cutTo(calls[0], NOW - 125 * 60_000);
    respond(calls[0], [{ zo_sql_key: (NOW - 12 * 60_000) * 1000, zo_sql_val: value }]);
    await flushPromises();
    expect(resultText(wrapper)).toContain(text);
    expect(wrapper.text()).not.toMatch(/24 h(?! ago)|lower the threshold/);
    expect(dashed(wrapper)).toBe(22);
    expect(signal.value).toBeNull();
    wrapper.unmount();
  });

  it("real-time: claims no day when a range limit cut it", async () => {
    const testRun = createAlertTestRun();
    const wrapper = mountBacktest(SQL("k8s_events"), ref(null), { realTime: true, testRun });
    await vi.advanceTimersByTimeAsync(700);
    cutTo(calls[0], NOW - 3_600_000);
    respond(calls[0], [{ zo_sql_key: (NOW - 1_800_000) * 1000, zo_sql_val: 1 }]);
    await flushPromises();
    expect(resultText(wrapper)).toBe("Would have alerted once in the last 1 hour, last at 11:30.");
    expect(wrapper.find('[data-test="add-alert-backtest-volume"]').exists()).toBe(false);
    expect(testRun.eventDay.value).toBeNull();
    wrapper.unmount();
  });

  it.each([
    ["part of the cluster did not answer", ["node down"], undefined],
    ["the range limit is shorter than the look back", [CLAMP], (NOW - 5 * 60_000) * 1000],
  ])("gives no verdict when %s", async (_name, function_error, new_start_time) => {
    const wrapper = mountBacktest();
    await vi.advanceTimersByTimeAsync(700);
    calls[0].handlers.data(null, {
      type: "search_response_metadata",
      content: { results: { is_partial: true, function_error, new_start_time } },
    });
    respond(calls[0], []);
    await flushPromises();
    expect(status(wrapper)).toContain("Could not check the last 24 hours.");
    expect(wrapper.find('[data-test="add-alert-backtest-result"]').exists()).toBe(false);
    wrapper.unmount();
  });

  // One check every 10 minutes up to `end`, none over the limit.
  const quietRun = (count: number, patch: (i: number) => object = () => ({})) => ({
    ...grouped,
    checks: Array.from({ length: count }, (_, i) => ({
      ...grouped.checks.at(-1)!,
      time: grouped.end - (count - 1 - i) * 600_000_000,
      value: 0,
      groups: [],
      groups_total: 0,
      reason: "below_threshold",
      ...patch(i),
    })),
    summary: {
      ...grouped.summary,
      checks: count,
      fired: 0,
      notifications: 0,
      notified_at: [],
      groups_fired: [],
      groups_fired_total: 0,
    },
  });
  it.each([
    {
      name: "a run cut short",
      run: { ...quietRun(12), truncated: true },
      text: "Over the last 2 hours this would not have fired.",
      unread: 22,
    },
    {
      name: "a run cut short that matched nothing",
      run: { ...quietRun(12, () => ({ reason: "no_data" })), truncated: true },
      text: "Nothing matched in the last 2 hours",
      unread: 0,
    },
    {
      name: "a run where most checks failed",
      run: (() => {
        const r = quietRun(144, (i) =>
          i < 143 ? { error: { code: 500, message: "x" } } : { reason: "no_data" },
        );
        return { ...r, summary: { ...r.summary, errors: 143 } };
      })(),
      text: "Quiet in 1 of 144 checks; 143 failed",
      unread: 23,
    },
    {
      name: "a run that fired at Warning and notified no one",
      run: (() => {
        const r = quietRun(144, (i) => (i < 20 ? { fired: true, level: "warning" } : {}));
        return { ...r, summary: { ...r.summary, fired: 20 } };
      })(),
      text: "Over the last 24 hours this would have fired in 20 of 144 checks and sent no notification.",
      unread: 0,
    },
  ])("does not tell $name as a quiet day", async ({ run, text, unread }) => {
    const testRun = createAlertTestRun();
    testRun.result.value = run as any;
    testRun.state.value = "ready";
    testRun.testedKey.value = testRun.currentKey.value = "k";
    const wrapper = mountBacktest('SELECT count(*) FROM "default"', ref(null), { testRun });
    await flushPromises();
    expect(resultText(wrapper)).toContain(text);
    expect(wrapper.text()).not.toMatch(/Would not have alerted|lower the threshold/);
    expect(dashed(wrapper)).toBe(unread);
    wrapper.unmount();
  });

  it("says at least for a count that stopped at the server's cap", async () => {
    const testRun = createAlertTestRun();
    testRun.result.value = quietRun(144, (i) =>
      i === 143 ? { value: 1000, threshold: 5000, value_is_lower_bound: true } : {},
    ) as any;
    testRun.state.value = "ready";
    testRun.testedKey.value = testRun.currentKey.value = "k";
    const wrapper = mountBacktest('SELECT count(*) FROM "default"', ref(null), { testRun });
    await flushPromises();
    expect(resultText(wrapper)).toContain("Highest value at least 1,000");
    expect(tips(wrapper).at(-1)).toContain("peak at least 1,000");
    wrapper.unmount();
  });

  it("replays every check of the day in one scan and publishes the signal", async () => {
    const signal = ref<BacktestSignal | null>(null);
    const wrapper = mountBacktest(SQL("default"), signal);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(1);
    const { sql, start_time, end_time, size } = calls[0].request.queryReq.query;
    expect(b64DecodeUnicode(sql)).toContain("histogram(_timestamp, '5 minute')");
    expect(end_time - start_time).toBe((24 * 60 + 10) * 60 * 1000 * 1000);
    expect(size).toBeGreaterThanOrEqual((24 * 60 + 10) / 5);

    respond(calls[0], [{ zo_sql_key: (NOW - 7 * 60_000) * 1000, zo_sql_val: 9 }]);
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-backtest-result"]').text()).toContain(
      "Would have alerted 2 times in the last 24 h",
    );
    expect(wrapper.find('[data-test="add-alert-backtest-source"]').exists()).toBe(false);
    expect(signal.value).toEqual({
      checks: 288,
      alerts: 2,
      singleCheckSpikes: 0,
      refires: 0,
      frequencyMinutes: 5,
    });
    wrapper.unmount();
  });

  it("a noisy day reads as one amber line whose action opens Must last; the advice opens with Show", async () => {
    const formContext = { goToSection: vi.fn(), openSetting: vi.fn() };
    const wrapper = mountBacktest(SQL("default"), ref(null), { formContext });
    await vi.advanceTimersByTimeAsync(700);
    const hits = Array.from({ length: 300 }, (_, i) => ({
      zo_sql_key: (NOW - i * 5 * 60_000) * 1000,
      zo_sql_val: 9,
    }));
    respond(calls[0], hits);
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-backtest-result"]').classes()).toContain(
      "text-status-warning-text",
    );
    expect(wrapper.find('[data-test="add-alert-backtest-hint"]').exists()).toBe(false);
    await wrapper.find('[data-test="add-alert-backtest-hint-action"]').trigger("click");
    expect(formContext.openSetting).toHaveBeenCalledWith("holdFor");
    expect(wrapper.find('[data-test="add-alert-backtest-result"]').text()).toContain(
      i18n.global.t("alerts.sections.backtest.changeMustLast"),
    );
    wrapper.unmount();
  });

  it("offers Change Must last once: the panel leaves it to the Would Have Fired row", async () => {
    const held = {
      ...grouped,
      summary: { ...grouped.summary, notifications: 0, pending: 2 },
    } as any;
    const panel = mountBacktest("", ref(null), { tested: held });
    await vi.advanceTimersByTimeAsync(700);
    expect(panel.text()).not.toContain(i18n.global.t("alerts.sections.backtest.changeMustLast"));
    panel.unmount();
  });

  it("says the filters matched nothing, alone, instead of an empty day and a threshold", async () => {
    const wrapper = mountBacktest(
      SQL("default").replace("GROUP BY", "WHERE k8s_reason = 'OOMKilled' GROUP BY"),
    );
    await vi.advanceTimersByTimeAsync(700);
    respond(calls[0], []);
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-backtest-result-text"]').text()).toBe(
      i18n.global.t("alerts.sections.backtest.emptyFiltered"),
    );
    expect(wrapper.find('[data-test="add-alert-backtest-hint"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-alert-backtest-hour"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("real-time: counts the day's events by the hour, states what the wait lets through in amber, and opens the wait", async () => {
    const signal = ref<BacktestSignal | null>(null);
    const goToSection = vi.fn();
    const wrapper = mountBacktest(SQL("k8s_events"), signal, {
      realTime: true,
      threshold: 0,
      triggerCondition: { ...TRIGGER, silence: 10 },
      formContext: { goToSection },
    });
    await vi.advanceTimersByTimeAsync(700);
    const { sql, start_time, end_time } = calls[0].request.queryReq.query;
    expect(b64DecodeUnicode(sql)).toContain("histogram(_timestamp, '5 minute')");
    expect(end_time - start_time).toBe(24 * 60 * 60 * 1000 * 1000);

    respond(calls[0], [{ zo_sql_key: (NOW - 3_600_000) * 1000, zo_sql_val: 53_932 }]);
    await flushPromises();
    const result = wrapper.find('[data-test="add-alert-backtest-result"]');
    const tr = i18n.global.t;
    expect(wrapper.find('[data-test="add-alert-backtest-volume"]').text()).toBe(
      tr("alerts.sections.backtest.realtimeWait", {
        events: tr("alerts.sections.backtest.matchingEvents", { count: "54,000" }, 54_000),
        wait: tr("alerts.sections.review.minutes", { count: 10 }, 10),
        notifications: tr("alerts.sections.backtest.notifications", { count: "1" }, 1),
      }),
    );
    expect(result.classes()).toContain("text-status-warning-text");
    await wrapper.find('[data-test="add-alert-backtest-wait-action"]').trigger("click");
    expect(goToSection).toHaveBeenCalledWith("notify");
    expect(wrapper.findAll('[data-test="add-alert-backtest-hour-fired"]')).toHaveLength(1);
    // The hour's tip counts its events, which are not the alerts sent.
    expect(tips(wrapper).filter((tip) => tip.includes("53,932 matching events"))).toHaveLength(1);
    expect(signal.value).toBeNull();
    wrapper.unmount();
  });

  it("real-time: the verdict states the exact notification count, only the About line rounds", async () => {
    const wrapper = mountBacktest(SQL("k8s_events"), ref<BacktestSignal | null>(null), {
      realTime: true,
      threshold: 0,
    });
    await vi.advanceTimersByTimeAsync(700);
    // Ten notifications fit in each 5-minute bucket, one every 30 seconds.
    const busy = Array.from({ length: 123 }, (_, i) => ({
      zo_sql_key: (NOW - (i + 1) * 5 * 60_000) * 1000,
      zo_sql_val: 50,
    }));
    respond(calls[0], busy);
    await flushPromises();
    const text = wrapper.find('[data-test="add-alert-backtest-result"]').text();
    expect(text).toContain("1,230");
    expect(text).not.toContain("1,200");
    expect(wrapper.find('[data-test="add-alert-backtest-volume"]').text()).toContain("30 seconds");
    wrapper.unmount();
  });

  it("real-time: states the number Test it states for the same alert", async () => {
    const testRun = createAlertTestRun();
    const wrapper = mountBacktest(SQL("k8s_events"), ref(null), {
      realTime: true,
      triggerCondition: { ...TRIGGER, silence: 10 },
      testRun,
    });
    await vi.advanceTimersByTimeAsync(700);
    respond(calls[0], [{ zo_sql_key: (NOW - 3_600_000) * 1000, zo_sql_val: 100 }]);
    await flushPromises();
    const result = () => wrapper.find('[data-test="add-alert-backtest-result"]').text();
    expect(result()).toContain("alerted once");
    testRun.result.value = { ...grouped, is_real_time: true } as any;
    testRun.state.value = "ready";
    testRun.testedKey.value = testRun.currentKey.value = "k";
    await flushPromises();
    expect(result()).toContain("alerted 2 times");
    wrapper.unmount();
  });

  it("names the one alert's own time, and counts firing checks in the tips", async () => {
    const wrapper = mountBacktest(SQL("default"), ref(null), {
      period: 10,
      triggerCondition: { frequency: 10, frequency_type: "minutes", silence: 240 },
    });
    await vi.advanceTimersByTimeAsync(700);
    // Matching events from 02:00 to 05:00, so the first check past the limit is 02:10.
    const hits = Array.from({ length: 18 }, (_, i) => ({
      zo_sql_key: (Date.UTC(2026, 10, 5, 2, 0) + i * 600_000) * 1000,
      zo_sql_val: 9,
    }));
    respond(calls[0], hits);
    await flushPromises();
    const text = wrapper.find('[data-test="add-alert-backtest-result-text"]').text();
    expect(text).toContain("alerted once");
    expect(text).toContain("last at 02:10");
    expect(tips(wrapper).some((tip) => tip.includes("fired in 6 checks"))).toBe(true);
    expect(tips(wrapper).some((tip) => /\d alerts?/.test(tip))).toBe(false);
    wrapper.unmount();
  });

  it("follows Must last and the Warning limit without another scan", async () => {
    const wrapper = mountBacktest(SQL("default"), ref(null), { threshold: 100 });
    await vi.advanceTimersByTimeAsync(700);
    respond(calls[0], [{ zo_sql_key: (NOW - 10 * 60_000) * 1000, zo_sql_val: 80 }]);
    await flushPromises();
    const result = () => wrapper.find('[data-test="add-alert-backtest-result"]').text();
    expect(result()).toContain("Would not have alerted");

    await wrapper.setProps({ triggerCondition: { ...TRIGGER, warning_threshold: "50" } });
    expect(result()).toContain("Would have alerted 2 times");
    expect(result()).toContain("Highest value 80, threshold 50, Warning.");

    await wrapper.setProps({ mustLast: 30 });
    expect(result()).toContain("Would not have alerted");
    expect(result()).toContain("Change Must last");

    await wrapper.setProps({ triggerCondition: { ...TRIGGER, warning_threshold: "5.5" } });
    expect(status(wrapper)).toBe(i18n.global.t("alerts.sections.condition.fixLimit"));
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(1);
    wrapper.unmount();
  });

  it("reads the tested day in the alert's unit and names two real cron checks for flapping", async () => {
    const hourlyCron = {
      ...grouped,
      checks: grouped.checks.map((c, i) => ({
        ...c,
        time: grouped.end - (grouped.checks.length - 1 - i) * 3_600_000_000,
        value: 480_000,
        groups_total: 1,
      })),
    };
    const panel = mountBacktest("", ref(null), {
      tested: hourlyCron,
      unit: "microseconds",
      triggerCondition: { ...TRIGGER, frequency_type: "cron", cron: "0 0 * * * *" },
    });
    await flushPromises();
    expect(panel.find('[data-test="add-alert-backtest-flap"]').text()).toContain("120 min");
    expect(tips(panel).some((tip) => tip.includes("480 ms"))).toBe(true);
    panel.unmount();
  });

  it("replays nothing against a limit that needs fixing, and publishes null", async () => {
    const signal = ref<BacktestSignal | null>(null);
    const wrapper = mountBacktest(SQL("default"), signal);
    await vi.advanceTimersByTimeAsync(700);
    respond(calls[0], [{ zo_sql_key: (NOW - 7 * 60_000) * 1000, zo_sql_val: 9 }]);
    await wrapper.setProps({ threshold: 2.5 });
    await flushPromises();
    expect(status(wrapper)).toBe(i18n.global.t("alerts.sections.condition.fixLimit"));
    expect(wrapper.find('[data-test="add-alert-backtest-result"]').exists()).toBe(false);
    expect(signal.value).toBeNull();
    wrapper.unmount();
  });

  it("a failed check publishes null and shows Retry", async () => {
    const signal = ref<BacktestSignal | null>(null);
    const wrapper = mountBacktest(SQL("default"), signal);
    await vi.advanceTimersByTimeAsync(700);
    respond(calls[0], []);
    await flushPromises();
    expect(signal.value).not.toBeNull();

    await wrapper.setProps({ query: SQL("other") });
    await vi.advanceTimersByTimeAsync(700);
    calls[1].handlers.error();
    await flushPromises();
    expect(signal.value).toBeNull();
    expect(wrapper.find('[data-test="add-alert-backtest-retry"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("cancels a superseded scan at once and runs only the latest query", async () => {
    const wrapper = mountBacktest();
    await vi.advanceTimersByTimeAsync(700);
    const first = calls[0].request.traceId;

    await wrapper.setProps({ query: SQL("other") });
    expect(cancelMock).toHaveBeenCalledWith(expect.objectContaining({ trace_id: first }));
    await wrapper.setProps({ query: SQL("third") });
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(2);
    expect(b64DecodeUnicode(calls[1].request.queryReq.query.sql)).toContain('FROM "third"');
    wrapper.unmount();
  });

  it("stops waiting after 30 s, offers a retry, and the retry scans again", async () => {
    const wrapper = mountBacktest();
    await vi.advanceTimersByTimeAsync(700);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cancelMock).toHaveBeenCalledWith(
      expect.objectContaining({ trace_id: calls[0].request.traceId }),
    );
    expect(status(wrapper)).toContain("Took too long");

    await wrapper.find('[data-test="add-alert-backtest-retry"]').trigger("click");
    expect(calls).toHaveLength(2);
    expect(status(wrapper)).toContain("Checking");
    wrapper.unmount();
  });

  it("waits until the row is on screen before scanning", async () => {
    observer.restore();
    observer = installFakeIntersectionObserver();
    const wrapper = mountBacktest();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(0);
    expect(status(wrapper)).toContain("Checking");

    const row = wrapper.find('[data-test="add-alert-backtest"]').element;
    observer.setVisible(row, true);
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(1);

    observer.setVisible(row, false);
    observer.setVisible(row, true);
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(1);
    wrapper.unmount();
  });
  it("says Test it could not run when every check failed, with no advice to lower the threshold", async () => {
    const testRun = createAlertTestRun();
    testRun.result.value = {
      ...grouped,
      checks: grouped.checks.map((c: any) => ({
        ...c,
        fired: false,
        notified: false,
        error: { code: 400, message: "The query failed: Cast error" },
      })),
      summary: { ...grouped.summary, fired: 0, notifications: 0, errors: grouped.checks.length },
    } as any;
    testRun.state.value = "ready";
    testRun.testedKey.value = testRun.currentKey.value = "k";
    const signal = ref<BacktestSignal | null>(null);
    const wrapper = mountBacktest('SELECT count(*) FROM "default"', signal, { testRun });
    await vi.advanceTimersByTimeAsync(700);

    const row = wrapper.find('[data-test="add-alert-backtest"]').text();
    expect(row).toContain("Couldn't test: The query failed: Cast error");
    expect(row).not.toMatch(/lower the threshold|would not have/i);
    expect(signal.value).toBeNull();
    wrapper.unmount();
  });

  it("reads Test it's answer while the alert is unchanged; the panel draws that day with no row or signal, and its advice opens Must last", async () => {
    const testRun = createAlertTestRun();
    testRun.result.value = grouped as any;
    testRun.state.value = "ready";
    testRun.testedKey.value = testRun.currentKey.value = "k";
    const signal = ref<BacktestSignal | null>(null);
    const wrapper = mountBacktest('SELECT count(*) FROM "default"', signal, { testRun });
    await vi.advanceTimersByTimeAsync(700);

    expect(calls).toHaveLength(0);
    expect(wrapper.find('[data-test="add-alert-backtest-result"]').text()).toContain(
      "Would have alerted 2 times in the last 24 h",
    );
    // The row says its estimate was swapped for Test it's answer.
    expect(wrapper.find('[data-test="add-alert-backtest-source"]').text()).toBe("From Test it");
    // Suggestions read the same day, so a flapping note can't outlive an answer that says otherwise.
    expect(signal.value).toMatchObject({ checks: 6, alerts: 2, refires: 1, singleCheckSpikes: 1 });
    expect(wrapper.findAll('[data-test="add-alert-backtest-hour-fired"]')).toHaveLength(1);

    testRun.currentKey.value = "edited";
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-backtest"]').exists()).toBe(false);

    const panelSignal = ref<BacktestSignal | null>(null);
    const formContext = { goToSection: vi.fn(), openSetting: vi.fn() };
    const suggestions = { add: vi.fn() };
    const panel = mountBacktest("", panelSignal, {
      testRun,
      tested: grouped,
      formContext,
      suggestions,
    });
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toHaveLength(0);
    expect(panel.find('[data-test="alert-test-run-day"]').exists()).toBe(true);
    expect(panel.find('[data-test="add-alert-backtest-result"]').exists()).toBe(false);
    expect(panel.findAll('[data-test="add-alert-backtest-hour-fired"]')).toHaveLength(1);
    expect(panelSignal.value).toBeNull();
    // Must last can be folded under Optional Settings, so its advice opens it by name.
    await panel.find('[data-test="add-alert-backtest-hint-action"]').trigger("click");
    expect(formContext.openSetting).toHaveBeenCalledWith("holdFor");
    // With no row feeding step 3, the panel offers step 3's Keep firing for, at the value it names.
    await panel.find('[data-test="add-alert-backtest-flap-action"]').trigger("click");
    expect(suggestions.add).toHaveBeenCalledWith("keepFiring");
    await panel.setProps({ keepFiringFor: 600 });
    expect(panel.find('[data-test="add-alert-backtest-flap"]').exists()).toBe(false);
    panel.unmount();
    wrapper.unmount();
  });
});
