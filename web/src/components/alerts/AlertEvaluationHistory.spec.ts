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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getHistory: vi.fn(),
    },
  });
});

const access = vi.hoisted(() => ({ loaded: { value: true }, canEnter: { value: false } }));
vi.mock("@/composables/security/useSecurityAccess", () => ({ useSecurityAccess: () => access }));

import AlertEvaluationHistory from "./AlertEvaluationHistory.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import alertsService from "@/services/alerts";

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/** One TriggerData record — one evaluation of the alert (D8). */
function makeEvaluation(overrides: Record<string, any> = {}) {
  return {
    timestamp: 1700000000000000,
    status: "firing",
    actual_value: 92.5,
    threshold_operator: ">=",
    threshold_value: 80,
    level: "critical",
    evaluation_took_in_secs: 0.412,
    query_took: 231,
    error: null,
    retries: 0,
    ...overrides,
  };
}

async function mountComp({
  hits = [makeEvaluation()],
  total = hits.length,
  alertId = "alert-1",
  isAnomaly = false,
}: { hits?: any[]; total?: number; alertId?: string; isAnomaly?: boolean } = {}) {
  vi.mocked(alertsService.getHistory).mockResolvedValue({
    data: { hits, total },
  } as any);
  const wrapper = mount(AlertEvaluationHistory, {
    props: { alertId, isAnomaly },
    global: { plugins: [i18n, store] },
  });
  await flushPromises();
  // OTable holds its loading skeleton a minimum of 50ms; the instant mocks
  // land inside that hold.
  await new Promise((resolve) => setTimeout(resolve, 75));
  await flushPromises();
  return wrapper;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("AlertEvaluationHistory", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
  });

  it("renders one row per evaluation with status and value context", async () => {
    wrapper = await mountComp({
      hits: [
        makeEvaluation(),
        makeEvaluation({
          timestamp: 1700000060000000,
          status: "conditionnotsatisfied",
          actual_value: 12.25,
          level: "ok",
        }),
      ],
    });
    expect(wrapper.find('[data-test="alerts-alertevaluationhistory-table"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="alerts-alertevaluationhistory-status"]')).toHaveLength(2);
    // conditionSummary: "actual operator threshold".
    expect(wrapper.text()).toContain("92.5 >= 80");
    expect(wrapper.text()).toContain("12.25 >= 80");
    // Evaluation and query durations.
    expect(wrapper.text()).toContain("0.412s");
    expect(wrapper.text()).toContain("231ms");
  });

  it("reads a run an ack kept quiet as Acknowledged, the word Alert history uses", async () => {
    wrapper = await mountComp({
      hits: [makeEvaluation({ status: "suppressed", acked_by: "bob@acme.io" })],
    });
    expect(wrapper.find('[data-test="alerts-alertevaluationhistory-status"]').text()).toContain(
      "Acknowledged",
    );
  });

  it("renders the retries count so retried deliveries are distinguishable from separate evaluations", async () => {
    wrapper = await mountComp({
      hits: [
        makeEvaluation({ timestamp: 1700000000000000, status: "notify_failed", retries: 0 }),
        makeEvaluation({ timestamp: 1700000010000000, status: "notify_failed", retries: 1 }),
        makeEvaluation({ timestamp: 1700000020000000, status: "notify_failed", retries: 2 }),
      ],
    });
    const retryCells = wrapper.findAll('[data-test="alerts-alertevaluationhistory-retries"]');
    expect(retryCells).toHaveLength(3);
    // Rows are sorted newest-first by timestamp, so highest retries value comes first.
    expect(retryCells.map((c) => c.text())).toEqual(["2", "1", "0"]);
  });

  it("renders an em dash when retries is absent", async () => {
    wrapper = await mountComp({
      hits: [makeEvaluation({ retries: null })],
    });
    expect(wrapper.find('[data-test="alerts-alertevaluationhistory-retries"]').text()).toBe("—");
  });

  it("queries the history endpoint scoped to this alert", async () => {
    wrapper = await mountComp({ alertId: "alert-42" });
    expect(alertsService.getHistory).toHaveBeenCalledTimes(1);
    const [org, query] = vi.mocked(alertsService.getHistory).mock.calls[0];
    expect(org).toBe("default");
    expect(query.alert_id).toBe("alert-42");
    expect(query.from).toBe(0);
    expect(query.size).toBe(25);
    // Default window is the chart's default: the last hour.
    expect(query.end_time - query.start_time).toBe(60 * 60 * 1000 * 1000);
  });

  it("shows rows written before the value-context fields existed as em dashes", async () => {
    wrapper = await mountComp({
      hits: [
        makeEvaluation({
          actual_value: null,
          threshold_value: null,
          threshold_operator: null,
          level: null,
          evaluation_took_in_secs: null,
          query_took: null,
        }),
      ],
    });
    expect(wrapper.text()).toContain("—");
  });

  it("shows the empty state when no evaluations are in the window", async () => {
    wrapper = await mountComp({ hits: [] });
    expect(wrapper.find('[data-test="alerts-alertevaluationhistory-empty"]').exists()).toBe(true);
  });

  it("shows the empty state when the fetch fails", async () => {
    vi.mocked(alertsService.getHistory).mockRejectedValue(new Error("API Error"));
    wrapper = mount(AlertEvaluationHistory, {
      props: { alertId: "alert-1" },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 75));
    await flushPromises();
    expect(wrapper.find('[data-test="alerts-alertevaluationhistory-empty"]').exists()).toBe(true);
  });

  it("re-fetches with a wider window when the range changes", async () => {
    wrapper = await mountComp();
    await wrapper.setProps({ range: { relative: "6h", start: 0, end: 0 } } as any);
    await flushPromises();
    expect(alertsService.getHistory).toHaveBeenCalledTimes(2);
    const [, query] = vi.mocked(alertsService.getHistory).mock.calls[1];
    expect(query.end_time - query.start_time).toBe(6 * 60 * 60 * 1000 * 1000);
    expect(query.from).toBe(0);
  });

  it("sends the picked custom window and goes back to the first page", async () => {
    wrapper = await mountComp({ total: 60 });
    wrapper.findComponent({ name: "OTable" }).vm.$emit("pagination-change", { page: 2, size: 25 });
    await flushPromises();
    await wrapper.setProps({ range: { relative: null, start: 1000, end: 2000 } } as any);
    await flushPromises();
    const [, query] = vi.mocked(alertsService.getHistory).mock.lastCall!;
    expect(query).toMatchObject({ start_time: 1000, end_time: 2000, from: 0 });
  });

  it("ignores a slower answer for a range the user has already left", async () => {
    let finishOld!: (value: unknown) => void;
    wrapper = await mountComp();
    vi.mocked(alertsService.getHistory)
      .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)) as never)
      .mockResolvedValueOnce({
        data: { hits: [makeEvaluation({ actual_value: 222 })], total: 1 },
      } as any);
    await wrapper.setProps({ range: { relative: null, start: 1, end: 2 } } as any);
    await wrapper.setProps({ range: { relative: null, start: 3, end: 4 } } as any);
    await flushPromises();
    finishOld({ data: { hits: [makeEvaluation({ actual_value: 111 })], total: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 75));
    await flushPromises();
    expect(wrapper.text()).toContain("222 >= 80");
    expect(wrapper.text()).not.toContain("111 >= 80");
  });

  it("re-fetches when the page asks for a refresh", async () => {
    wrapper = await mountComp();
    await (wrapper.vm as any).refresh();
    await flushPromises();
    expect(alertsService.getHistory).toHaveBeenCalledTimes(2);
  });
});

/** Anomaly configs reach the same endpoint by a different parameter: their id
 *  fails the handler's `alert_id` existence check outright
 *  (src/api/management/src/request/alerts/history.rs). */
describe("AlertEvaluationHistory — anomaly detection configs", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper?.unmount());

  it("asks for anomaly history by anomaly_id, never alert_id", async () => {
    wrapper = await mountComp({ alertId: "anomaly-1", isAnomaly: true, hits: [] });

    const query = vi.mocked(alertsService.getHistory).mock.calls[0][1];
    expect(query.anomaly_id).toBe("anomaly-1");
    expect(query.alert_id).toBeUndefined();
  });

  it("still asks by alert_id for an ordinary alert", async () => {
    wrapper = await mountComp({ alertId: "alert-1", hits: [] });

    const query = vi.mocked(alertsService.getHistory).mock.calls[0][1];
    expect(query.alert_id).toBe("alert-1");
    expect(query.anomaly_id).toBeUndefined();
  });

  // Those two generic columns would be permanent em dashes for an anomaly run.
  it("swaps the threshold columns for the anomaly count", async () => {
    wrapper = await mountComp({
      isAnomaly: true,
      hits: [makeEvaluation({ anomaly_count: 4, actual_value: 4, query_took: null })],
    });

    const text = wrapper.text();
    expect(text).toContain(i18n.global.t("alerts.historyTable.anomalies"));
    expect(text).not.toContain(i18n.global.t("alerts.historyTable.condition"));
    expect(text).not.toContain(i18n.global.t("alerts.historyTable.queryTime"));
    // The cell itself, not the row: any timestamp digit would satisfy a
    // whole-table `toContain`.
    expect(wrapper.find('[data-test="o2-table-cell-anomaly_count"]').text().trim()).toBe("4");
  });
});

describe("AlertEvaluationHistory — Security detections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    access.canEnter.value = false;
  });

  it("reads a detection's runs from Security for a reader with Security read", async () => {
    access.canEnter.value = true;
    vi.mocked(alertsService.getHistory).mockResolvedValue({
      data: { hits: [makeEvaluation()], total: 1 },
    } as any);
    const wrapper = mount(AlertEvaluationHistory, {
      props: { alertId: "det-1", isSiem: true },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
    const query = vi.mocked(alertsService.getHistory).mock.calls[0][1];
    expect(query).toMatchObject({ alert_id: "det-1", siem: true });
    wrapper.unmount();
  });

  it("points a viewer without Security read to Security instead of an empty table", async () => {
    const wrapper = mount(AlertEvaluationHistory, {
      props: { alertId: "det-1", isSiem: true },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
    expect(alertsService.getHistory).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="alerts-alertevaluationhistory-table"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-siem-runs-note"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
