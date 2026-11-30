import { toZonedTime } from "date-fns-tz";
import { describe, expect, it } from "vitest";
import type { ExecutedRecord } from "@/composables/useLogs/useAutoRun";
import { b64EncodeUnicode } from "@/utils/formatters";
import { captureLogs, capturePanel, captureTraces } from "./capture";

const start = 1_760_000_000_000_000;
const end = start + 3_600_000_000;

describe("incident capture", () => {
  it("keeps resolved Logs SQL, VRL and the executed bounds", () => {
    const sql =
      'SELECT status_code FROM "checkout" WHERE status_code >= 500 ORDER BY _timestamp DESC LIMIT 50';
    const vrl = '.service = "checkout"';
    const execution = {
      signature: {
        query: "status_code >= 500",
        sqlMode: false,
        streams: ["checkout"],
        streamType: "logs",
        time: { type: "relative", period: "1h" },
        transform: null,
        quickMode: false,
        quickModeFields: [],
        regions: [],
        clusters: [],
        refreshInterval: 0,
        sortOrder: "desc",
        definedSchemas: "",
      },
      generation: 1,
      complete: true,
      req: {
        encoding: "base64",
        query: {
          sql: b64EncodeUnicode(sql),
          query_fn: b64EncodeUnicode(vrl),
          start_time: start,
          end_time: end,
        },
      },
    } satisfies ExecutedRecord;

    expect(captureLogs(execution, "/logs", 1284)).toMatchObject({
      rows: 1284,
      source: {
        kind: "logs",
        target: {
          sql,
          function: vrl,
          streams: ["checkout"],
          stream_type: "logs",
          start_us: start,
          end_us: end,
        },
      },
    });
    expect(captureLogs(null, "/logs")).toBeUndefined();
  });

  it("retains each executed panel query with substituted variables and the selection", () => {
    const first = "SELECT count(*) FROM checkout WHERE service = 'checkout-api'";
    const second = "SELECT count(*) FROM orders";
    const captures = capturePanel({
      title: "Checkout errors",
      route: "/dashboards/view",
      queryType: "sql",
      queries: [{ fields: { stream: "checkout" } }, { fields: { stream: "orders" } }],
      executed: [
        {
          query: first,
          startTime: start,
          endTime: end,
          panelQueryIndex: 0,
          variables: [{ type: "variable", name: "service", value: "checkout-api" }],
        },
        { query: second, startTime: start, endTime: end, panelQueryIndex: 1 },
        { query: first, startTime: start, endTime: end, timeRangeGap: { seconds: 3600 } },
      ],
      origin: {
        dashboard_id: "dashboard",
        folder_id: "folder",
        tab_id: "tab",
        panel_id: "panel",
        dashboard_hash: "revision",
        selection_start_us: start + 60_000_000,
        selection_end_us: end,
      },
    });

    expect(captures.map(({ source }) => source.target.sql)).toEqual([first, second]);
    expect(captures[0]).toMatchObject({
      service: "checkout-api",
      source: {
        target: { start_us: start, end_us: end, streams: ["checkout"] },
        origin: {
          dashboard_hash: "revision",
          selection_start_us: start + 60_000_000,
          selection_end_us: end,
          variables: { service: "checkout-api" },
        },
      },
    });
  });

  it("converts the chart brush from the chart timezone to absolute microseconds", () => {
    const timezone = "Asia/Kolkata";
    const brushStart = start + 60_000_000;
    const [capture] = capturePanel({
      title: "Errors",
      route: "/dashboards/view",
      executed: [{ query: "SELECT count(*) FROM checkout", startTime: start, endTime: end }],
      brush: {
        start: toZonedTime(brushStart / 1000, timezone).getTime(),
        end: toZonedTime(end / 1000, timezone).getTime(),
        timezone,
      },
      origin: {},
    });

    expect(capture.source.origin).toMatchObject({
      selection_start_us: brushStart,
      selection_end_us: end,
    });
  });

  it.each([
    "NOT (service_name = 'checkout-api')",
    "service_name = 'checkout-api' OR status_code >= 500",
    "message = 'service_name = ''checkout-api'''",
  ])("does not route Traces using a non-required predicate %s", (filter) => {
    const capture = captureTraces(
      { stream: "default", filter, start_us: start, end_us: end },
      "/traces",
      {},
    );
    expect(capture?.service).toBeUndefined();
    expect(capture?.allowServiceDiscovery).toBe(false);
  });

  it("does not take panel scope from projection expressions or unapplied variables", () => {
    const [capture] = capturePanel({
      title: "Errors",
      route: "/dashboards/view",
      executed: [
        {
          query: "SELECT service_name = 'checkout-api' FROM checkout",
          startTime: start,
          endTime: end,
        },
      ],
      variables: [{ name: "service", value: "checkout-api" }],
      origin: {},
    });
    expect(capture.service).toBeUndefined();
    expect(capture.source.origin.variables).toEqual({ service: "checkout-api" });
  });

  it("keeps the executed trace filter and the selected trace and span IDs", () => {
    const filter = "service_name = 'checkout-api' AND status_code >= 500";
    expect(
      captureTraces({ stream: "default", filter, start_us: start, end_us: end }, "/traces", {
        trace_id: "trace",
        span_id: "span",
      }),
    ).toMatchObject({
      service: "checkout-api",
      source: {
        kind: "traces",
        target: { filter, start_us: start, end_us: end, streams: ["default"] },
        origin: { route: "/traces", trace_id: "trace", span_id: "span" },
      },
    });
  });
});
