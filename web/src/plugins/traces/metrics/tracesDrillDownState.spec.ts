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

import { describe, expect, it } from "vitest";
import {
  actionTerms,
  composeTerms,
  customSelectionFor,
  decodeTracesDrillDown,
  drillDownFields,
  durationBandSql,
  emptyTracesDrillDownState,
  encodeTracesDrillDown,
  selectedSlice,
} from "./tracesDrillDownState";
import { describeRules } from "@/plugins/logs/drilldown/drilldownScoring";

const S = 1_000_000;
const T = Date.UTC(2026, 9, 6, 10, 2, 0) * 1000;

describe("tracesDrillDownState", () => {
  it("ranks the key span attributes first", () => {
    expect(
      drillDownFields([
        { name: "service_name", type: "Utf8" },
        { name: "http_route", type: "Utf8" },
      ]),
    ).toEqual([
      { name: "service_name", type: "Utf8", isInterestingField: true },
      { name: "http_route", type: "Utf8" },
    ]);
  });

  it("drops nested and per-row instant columns from the fields", () => {
    expect(
      drillDownFields([
        { name: "service_name", type: "Utf8" },
        { name: "start_time", type: "Int64" },
        { name: "events", type: "Utf8" },
        { name: "links", type: "Utf8" },
        { name: "end_time", type: "Int64" },
        { name: "duration", type: "Int64" },
      ]).map((field) => field.name),
    ).toEqual(["service_name", "duration"]);
  });

  describe("custom selection", () => {
    it("builds the band in stored µs", () => {
      expect(durationBandSql({ lo: 100_000, hi: 500_000 })).toBe(
        "duration >= 100000 AND duration < 500000",
      );
      expect(durationBandSql({ lo: null, hi: 500_000 })).toBe("duration < 500000");
      expect(durationBandSql({ lo: 0, hi: null })).toBe("");
    });

    it("labels a box with its band only, since the chip already shows the window", () => {
      expect(
        customSelectionFor({
          selection: { start: T, end: T + 40 * S },
          duration: { lo: 100_000, hi: 500_000 },
        }),
      ).toEqual({
        sql: "duration >= 100000 AND duration < 500000",
        label: "100ms–500ms",
      });
    });

    it("names the window once on the shared engine's selection chip", () => {
      const selection = { start: T, end: T + 360 * S };
      const custom = customSelectionFor({ selection, duration: { lo: 100, hi: 20_000_000 } });
      const clock = (us: number) => new Date(us / 1000).toISOString().slice(11, 16);
      const { rule } = describeRules({
        mode: "custom",
        range: { start: T - 60 * S, end: T + 60 * S },
        selection,
        recentMid: T,
        baseFilter: "",
        errorText: null,
        slowField: null,
        slowThreshold: null,
        customLabel: custom?.label ?? null,
        time: clock,
        words: {
          everythingElse: "everything else",
          notMatching: "not matching",
          faster90: "faster 90%",
          restOfRange: "rest of range",
          beforeSelection: (span) => span,
          beforeRange: "before range",
        },
      });
      expect(rule?.selection).toBe("100us–20s · 10:02 → 10:08");
    });

    it("has none without a window or a band", () => {
      const window = { start: T, end: T + S };
      expect(customSelectionFor({ selection: null, duration: { lo: 1, hi: 2 } })).toBeNull();
      expect(customSelectionFor({ selection: window, duration: null })).toBeNull();
      expect(
        customSelectionFor({ selection: window, duration: { lo: null, hi: null } }),
      ).toBeNull();
    });
  });

  describe("URL", () => {
    it("writes only what differs from the default and reads it back", () => {
      const state = {
        ...emptyTracesDrillDownState(),
        selection: { start: T, end: T + 40 * S },
        duration: { lo: null, hi: 500_000 },
        preset: "errors" as const,
        baselineMode: "before" as const,
        pinned: ["http.method", "a,b"],
      };
      const query = encodeTracesDrillDown(state);
      expect(query).toEqual({
        drilldown: "true",
        drilldown_sel: `${T}-${T + 40 * S}`,
        drilldown_dur: "-500000",
        drilldown_baseline: "before",
        drilldown_dims: "http.method,a%2Cb",
      });
      // The window replaces the preset, so only the window goes into the link.
      expect(decodeTracesDrillDown(query)).toEqual({ ...state, preset: null });
      expect(encodeTracesDrillDown(emptyTracesDrillDownState())).toEqual({ drilldown: "true" });
    });

    it("drops the baseline choice once no window is selected", () => {
      const query = encodeTracesDrillDown({
        ...emptyTracesDrillDownState(),
        preset: "recent",
        baselineMode: "before",
      });
      expect(query).toEqual({ drilldown: "true", drilldown_preset: "recent" });
    });

    it("opens nothing without the flag, and drops a band without a window", () => {
      expect(decodeTracesDrillDown({ drilldown_preset: "slow" })).toBeNull();
      expect(
        decodeTracesDrillDown({ drilldown: "true", drilldown_dur: "1-2", drilldown_preset: "x" }),
      ).toEqual(emptyTracesDrillDownState());
    });
  });

  describe("action terms", () => {
    const fields = [
      { name: "duration", type: "Int64" },
      { name: "ratio", type: "Float64" },
    ];

    it("writes value filters the way the Traces editor reads them", () => {
      expect(actionTerms({ type: "include", field: "service_name", raw: "a'b" }, fields)).toEqual([
        "service_name = 'a''b'",
      ]);
      expect(actionTerms({ type: "exclude", field: "service_name", raw: "a" }, fields)).toEqual([
        "(service_name != 'a' or service_name is null)",
      ]);
      expect(actionTerms({ type: "exclude", field: "service_name", raw: null }, fields)).toEqual([
        "service_name is not null",
      ]);
      expect(
        actionTerms(
          {
            type: "includeAll",
            pairs: [
              { field: "a", raw: "1" },
              { field: "b", raw: "2" },
            ],
          },
          fields,
        ),
      ).toEqual(["a = '1'", "b = '2'"]);
    });

    it("rounds a bound for an integer field and trims float noise otherwise", () => {
      expect(
        actionTerms({ type: "lessThan", field: "duration", value: 742_000.6 }, fields),
      ).toEqual(["duration < 742001"]);
      expect(
        actionTerms({ type: "greaterThan", field: "ratio", value: 0.1 + 0.2 }, fields),
      ).toEqual(["ratio > 0.3"]);
      expect(
        actionTerms(
          { type: "showLogsRange", field: "duration", from: 10, to: 20, openStart: true },
          fields,
        ),
      ).toEqual(["duration < 20"]);
      expect(actionTerms({ type: "groupBy", field: "a" }, fields)).toEqual([]);
    });

    it("joins terms onto the editor text as one group", () => {
      expect(composeTerms("a = '1' or b = '2'", ["c = '3'", "", "d = '4'"])).toBe(
        "(a = '1' or b = '2') and c = '3' and d = '4'",
      );
      expect(composeTerms("", ["c = '3'"])).toBe("c = '3'");
      expect(composeTerms("x = 1", [])).toBe("x = 1");
    });
  });

  describe("the selected slice", () => {
    const range = { start: 0, end: 100 * S };

    it("is a box's window and band", () => {
      expect(
        selectedSlice(
          { selection: { start: S, end: 2 * S }, duration: { lo: 1_000, hi: null }, preset: null },
          range,
          null,
        ),
      ).toEqual({ window: { start: S, end: 2 * S }, term: "duration >= '1ms'" });
    });

    it("is the second half of the range for the recent preset", () => {
      expect(
        selectedSlice({ selection: null, duration: null, preset: "recent" }, range, null),
      ).toEqual({ window: { start: 50 * S, end: 100 * S }, term: "" });
    });

    it("is the compared predicate for errors and slow, only once that preset ran", () => {
      const sides = { mode: "slow" as const, common: "", selection: "duration > 9", baseline: "" };
      expect(
        selectedSlice({ selection: null, duration: null, preset: "slow" }, range, sides),
      ).toEqual({ window: null, term: "(duration > 9)" });
      expect(
        selectedSlice({ selection: null, duration: null, preset: "errors" }, range, sides),
      ).toEqual({ window: null, term: "" });
    });
  });
});
