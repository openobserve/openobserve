import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { respondMessage } from "@/utils/incidents/respondRules";
import type { IncidentWithAlerts } from "@/services/incidents";
import { startedHereSource, type StartedHereSource } from "@/utils/incidents/respondAdapter";
import StartedHerePanel from "./StartedHerePanel.vue";

const { stream, cancel, metrics } = vi.hoisted(() => ({
  stream: vi.fn(),
  cancel: vi.fn(),
  metrics: vi.fn(),
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: stream,
    cancelStreamQueryBasedOnRequestId: cancel,
  }),
}));
vi.mock("@/services/search", () => ({ default: { metrics_query_range: metrics } }));

const start = Date.parse("2026-11-30T13:57:00Z") * 1000;
const source: StartedHereSource = {
  kind: "logs",
  rows: 5,
  buckets: [[0, 5]],
  summary: respondMessage("started.kind.logs"),
  target: { signal: "logs", streams: ["orders"], sql: 'SELECT * FROM "orders"' },
};
const props = { source, org: "org", timezone: "UTC", impactStart: start, runNow: false };

afterEach(() => vi.restoreAllMocks());

describe("StartedHerePanel", () => {
  it("shows the local window and groups the row count", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T18:31:00Z"));
    const detectedAt = Date.parse("2026-12-01T00:27:00+05:30") * 1000;
    const original = {
      ...source,
      start: detectedAt - 55 * 60_000_000,
      end: detectedAt + 5 * 60_000_000,
      detectedAt,
      rows: 1_284,
    };
    const wrapper = mount(StartedHerePanel, {
      props: { ...props, source: original, timezone: "Asia/Kolkata" },
    });
    expect(wrapper.text()).toContain("2026-11-30 23:32 – 00:32 · detected 00:27");
    expect(wrapper.text()).toContain("1,284 rows");
    expect(wrapper.get("strong").text()).toBe("1,284");
    await wrapper.setProps({ source: { ...original, start: detectedAt - 60_000_000 } });
    expect(wrapper.text()).toContain("00:26 – 00:32 · detected 00:27");
    expect(wrapper.text()).not.toContain("2026-12-01");
    wrapper.unmount();
  });

  it("runs the stored SQL over the new window without storing or replacing the original", async () => {
    const now = start / 1000 + 10 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const storageWrite = vi.spyOn(Storage.prototype, "setItem");
    stream.mockImplementation((_request, handlers) => {
      handlers.data({}, { type: "search_response_metadata", content: { results: { total: 12 } } });
      handlers.complete();
    });
    const wrapper = mount(StartedHerePanel, { props });
    expect(wrapper.text()).toContain("5 rows");
    await wrapper.setProps({ runNow: true });
    await flushPromises();
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "search",
        org_id: "org",
        pageType: "logs",
        use_cache: false,
        queryReq: {
          encoding: "base64",
          query: expect.objectContaining({
            start_time: start - 3_600_000_000,
            end_time: now * 1000,
          }),
        },
      }),
      expect.any(Object),
    );
    expect(wrapper.text()).toContain("12 rows");
    await wrapper.setProps({ runNow: false });
    expect(wrapper.text()).toContain("5 rows");
    expect(source.rows).toBe(5);
    expect(storageWrite).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("labels a paged trace stream count as a lower bound", async () => {
    stream.mockImplementation((_request, handlers) => {
      handlers.data({}, { type: "search_response_metadata", content: { results: { total: 1 } } });
      handlers.data({}, { type: "search_response_hits", content: { results: { hits: [{}] } } });
      handlers.complete();
    });
    const target = { signal: "traces" as const, streams: ["app"], filter: "" };
    const wrapper = mount(StartedHerePanel, {
      props: { ...props, source: { ...source, target }, runNow: true },
    });
    await flushPromises();
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({ type: "traces" }),
      expect.any(Object),
    );
    expect(wrapper.text()).toContain("1+ rows");
    expect(wrapper.text()).not.toContain("1 row");
    wrapper.unmount();
  });

  it("keeps the opening firing without borrowing another alert's definition", () => {
    const incident: IncidentWithAlerts = {
      id: "incident",
      org_id: "org",
      status: "open",
      phase: "open",
      severity: "P2",
      first_alert_at: start,
      last_alert_at: start + 1,
      alert_count: 2,
      created_at: start,
      updated_at: start,
      rca: null,
      alerts: [
        {
          id: "other",
          name: "Other alert",
          stream_name: "other",
          query_condition: { type: "sql", sql: "SELECT * FROM other" },
        },
      ],
      triggers: [
        {
          incident_id: "incident",
          alert_id: "opening",
          alert_name: "Opening alert",
          alert_fired_at: start,
          correlation_reason: "alert_id",
          created_at: start,
        },
      ],
    };
    const startSource = startedHereSource(incident, undefined, false);
    expect(startSource).toMatchObject({ title: "Opening alert", end: start });
    expect(startSource?.target).toBeUndefined();
    const wrapper = mount(StartedHerePanel, { props: { ...props, source: startSource } });
    expect(wrapper.text()).toContain("Opening alert");
    expect(wrapper.text()).toContain("13:57");
    expect(wrapper.find("pre").exists()).toBe(false);
    wrapper.unmount();
  });

  it("names the stream on a permission failure", async () => {
    stream.mockImplementation((_request, handlers) =>
      handlers.error({}, { content: { status: 403 } }),
    );
    const wrapper = mount(StartedHerePanel, { props: { ...props, runNow: true } });
    await flushPromises();
    expect(wrapper.text()).toContain("You cannot read stream orders");
    wrapper.unmount();
  });

  it("requests metrics in seconds through the range API", async () => {
    metrics.mockResolvedValue({ data: { data: { result: [{ values: [[1, "2"]] }] } } });
    const target = { signal: "metrics" as const, streams: ["http"], promql: "sum(http)" };
    const wrapper = mount(StartedHerePanel, {
      props: { ...props, source: { ...source, target }, runNow: true },
    });
    await flushPromises();
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "sum(http)",
        start_time: (start - 3_600_000_000) / 1_000_000,
        step: "60",
      }),
    );
    expect(wrapper.text()).toContain("1 row");
    wrapper.unmount();
  });
});
