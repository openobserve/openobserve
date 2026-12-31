// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { computed } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import AlertRecentRuns from "./AlertRecentRuns.vue";

const push = vi.fn();
const getHistory = vi.fn();
const access = vi.hoisted(() => ({ loaded: { value: true }, canEnter: { value: false } }));

vi.mock("@/composables/security/useSecurityAccess", () => ({ useSecurityAccess: () => access }));
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "default" } } }),
}));

vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/composables/query", () => ({ useOrgId: () => computed(() => "default") }));
vi.mock("@/composables/downtimes/useViewerTimezone", () => ({
  useViewerTimezone: () => computed(() => "UTC"),
}));
vi.mock("@/services/alerts.queries", () => ({
  alertHistoryQuery: (org: string, query: Record<string, unknown>) => ({
    queryKey: ["recent-runs-test", org, query.alert_id, Math.random()],
    queryFn: () => getHistory(query),
  }),
}));

const at = (h: number, m: number) => Date.UTC(2026, 9, 30, h, m) * 1000;

describe("AlertRecentRuns", () => {
  beforeEach(() => {
    push.mockReset();
    getHistory.mockReset();
    access.canEnter.value = false;
  });

  it("reads a Security detection's runs from Security, so a healthy one is not flagged", async () => {
    access.canEnter.value = true;
    getHistory.mockResolvedValue({ hits: [{ timestamp: at(9, 10), status: "normal" }] });
    const wrapper = mount(AlertRecentRuns, {
      props: { alertId: "d1", expectedEveryMinutes: 1, isSiem: true },
    });
    await flushPromises();
    expect(getHistory.mock.calls[0][0]).toMatchObject({ alert_id: "d1", siem: true });
    expect(wrapper.findAll('[data-test="add-alert-recent-run"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="add-alert-recent-runs-empty"]').exists()).toBe(false);
  });

  it("points a viewer without Security read to Security instead of warning of missed checks", async () => {
    const wrapper = mount(AlertRecentRuns, {
      props: { alertId: "d1", expectedEveryMinutes: 1, isSiem: true },
    });
    await flushPromises();
    expect(getHistory).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="add-alert-recent-runs-empty"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-siem-runs-note"]').text()).toContain(
      "Runs for Security detections are in Security.",
    );
    await wrapper.find('[data-test="alert-siem-runs-note-open"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      path: "/security/detections",
      query: { org_identifier: "default", detection: "d1" },
    });
  });

  it("asks an ordinary alert's runs without the SIEM flag", async () => {
    access.canEnter.value = true;
    getHistory.mockResolvedValue({ hits: [] });
    mount(AlertRecentRuns, { props: { alertId: "a1" } });
    await flushPromises();
    expect(getHistory.mock.calls[0][0].siem).toBeUndefined();
  });

  it("lists the newest runs first with their time and recorded outcome", async () => {
    getHistory.mockResolvedValue({
      hits: [
        { timestamp: at(9, 10), status: "firing" },
        { timestamp: at(14, 50), status: "normal" },
        { timestamp: at(3, 20), status: "error", error: "http 404: channel_not_found" },
      ],
    });
    const wrapper = mount(AlertRecentRuns, { props: { alertId: "a1", folderId: "f1" } });
    await flushPromises();
    const rows = wrapper.findAll('[data-test="add-alert-recent-run"]');
    expect(rows).toHaveLength(3);
    expect(rows[0].text()).toContain("Oct 30, 14:50");
    expect(rows[1].text()).toContain("Firing");
    expect(rows[2].find('[data-test="add-alert-recent-run-error"]').text()).toBe(
      "http 404: channel_not_found",
    );
    // Three lines at most; a longer error shows whole in the tooltip.
    const error = wrapper.findComponent(OTruncatedText);
    expect(error.props("lines")).toBe(3);
    expect(error.props("tooltip")).not.toBe(false);
    expect(rows[0].find('[data-test="add-alert-recent-run-error"]').exists()).toBe(false);
  });

  it("a real-time alert's sent rows read as neutral notifications; a failed send stays red", async () => {
    getHistory.mockResolvedValue({
      hits: [
        { timestamp: at(9, 10), status: "firing" },
        { timestamp: at(8, 10), status: "notify_failed" },
      ],
    });
    const wrapper = mount(AlertRecentRuns, { props: { alertId: "a1", isRealTime: true } });
    await flushPromises();
    const chips = wrapper.findAllComponents({ name: "OTag" });
    expect(chips.map((c) => [c.text(), c.props("variant")])).toEqual([
      ["Notified", "default-soft"],
      [expect.not.stringContaining("Notified"), undefined],
    ]);
    expect(chips[1].props("value")).toBe("notify_failed");
  });

  it("asks for the last day of this alert's runs, five at most", async () => {
    getHistory.mockResolvedValue({ hits: [] });
    mount(AlertRecentRuns, { props: { alertId: "a1" } });
    await flushPromises();
    const query = getHistory.mock.calls[0][0];
    expect(query).toMatchObject({ alert_id: "a1", from: 0, size: 5 });
    expect(query.end_time - query.start_time).toBe(24 * 60 * 60 * 1_000_000);
  });

  // Now is Oct 30, 12:00 UTC; savedAt is in seconds, as the alert GET sends it.
  const savedMinutesAgo = (m: number) => Date.UTC(2026, 9, 30, 12, 0) / 1000 - m * 60;
  it.each([
    [undefined, undefined, "No checks in the last 24 hours."],
    [
      1,
      undefined,
      "No checks in the last 24 hours. It should check every minute: see Alert history.",
    ],
    [5, savedMinutesAgo(1), "No checks yet. The first is due by 12:06."],
    [5, savedMinutesAgo(6), "No checks yet. The first is due by 12:01."],
    [
      5,
      savedMinutesAgo(30),
      "No checks since it was saved at 11:30. It should check every 5 minutes: see Alert history.",
    ],
    [
      5,
      savedMinutesAgo(2 * 24 * 60),
      "No checks in the last 24 hours. It should check every 5 minutes: see Alert history.",
    ],
  ])(
    "says so when there are no checks (every %s min, saved at %s)",
    async (every, savedAt, text) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.UTC(2026, 9, 30, 12, 0));
      getHistory.mockResolvedValue({ hits: [] });
      const wrapper = mount(AlertRecentRuns, {
        props: { alertId: "a1", expectedEveryMinutes: every, savedAt },
      });
      await flushPromises();
      vi.useRealTimers();
      expect(wrapper.find('[data-test="add-alert-recent-runs-empty"]').text()).toBe(text);
    },
  );

  it.each([
    [savedMinutesAgo(30), "No matching events since it was saved at 11:30."],
    [savedMinutesAgo(2 * 24 * 60), "No matching events in the last 24 hours."],
  ])(
    "names a quiet real-time alert's list for what it holds (saved at %s)",
    async (savedAt, text) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.UTC(2026, 9, 30, 12, 0));
      getHistory.mockResolvedValue({ hits: [] });
      const wrapper = mount(AlertRecentRuns, {
        props: { alertId: "a1", expectedEveryMinutes: 5, savedAt, isRealTime: true },
      });
      await flushPromises();
      vi.useRealTimers();
      expect(wrapper.text()).toContain("Recent notifications");
      const empty = wrapper.find('[data-test="add-alert-recent-runs-empty"]');
      expect(empty.text()).toContain(text);
    },
  );

  it("dates a never-updated alert from its id, which encodes when it was created", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 10, 18, 21, 3));
    getHistory.mockResolvedValue({ hits: [] });
    // A KSUID minted at 2026-11-18 21:02:35 UTC.
    const wrapper = mount(AlertRecentRuns, {
      props: { alertId: "3MIQltialXtmoEn6SQTlMrohOvE", expectedEveryMinutes: 60 },
    });
    await flushPromises();
    vi.useRealTimers();
    expect(wrapper.find('[data-test="add-alert-recent-runs-empty"]').text()).toBe(
      "No checks yet. The first is due by 22:04.",
    );
  });

  it("says so when the history cannot be read", async () => {
    getHistory.mockRejectedValue(new Error("boom"));
    const wrapper = mount(AlertRecentRuns, { props: { alertId: "a1" } });
    await flushPromises();
    expect(wrapper.find('[data-test="add-alert-recent-runs-error"]').exists()).toBe(true);
  });

  it("opens the run in the alert's history", async () => {
    getHistory.mockResolvedValue({ hits: [{ timestamp: at(1, 0), status: "normal" }] });
    const wrapper = mount(AlertRecentRuns, { props: { alertId: "a1", folderId: "f1" } });
    await flushPromises();
    await wrapper.find('[data-test="add-alert-recent-run-open"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "alertDetail",
      params: { alert_id: "a1" },
      query: { folder: "f1", org_identifier: "default" },
    });
  });
});
