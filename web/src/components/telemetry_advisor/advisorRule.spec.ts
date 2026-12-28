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
import type { StoredFigures } from "@/services/telemetry_advisor";
import {
  bytesPerUnit,
  countSummary,
  dailyQuantities,
  dropTargetOf,
  effectOf,
  fromCondition,
  isComplete,
  lastHour,
  regexErrorOf,
  toCondition,
  valueTarget,
  type Measured,
} from "./advisorRule";

const DAY = 86_400_000_000;
const HOUR = 3_600_000_000;
const week = (total: number, quantity: number): Measured => ({
  total,
  quantity,
  startTime: 0,
  endTime: 7 * DAY,
});
const day = (total: number, quantity: number): Measured => ({
  total,
  quantity,
  startTime: 10 * DAY,
  endTime: 11 * DAY,
});

describe("rule conditions", () => {
  it("writes terms in the pipeline condition format, lists split on commas", () => {
    const group = toCondition([
      { column: " level ", operator: "in", value: "debug, trace,," },
      { column: "code", operator: "is_null", value: "ignored" },
    ]);
    expect(group).toEqual({
      filterType: "group",
      logicalOperator: "AND",
      conditions: [
        {
          filterType: "condition",
          column: "level",
          operator: "in",
          value: ["debug", "trace"],
          logicalOperator: "AND",
        },
        {
          filterType: "condition",
          column: "code",
          operator: "is_null",
          value: "",
          logicalOperator: "AND",
        },
      ],
    });
    expect(fromCondition(group)).toEqual([
      { column: "level", operator: "in", value: "debug, trace" },
      { column: "code", operator: "is_null", value: "" },
    ]);
  });

  it("needs a field, and a value unless the operator takes none", () => {
    expect(isComplete({ column: "level", operator: "=", value: "" })).toBe(false);
    expect(isComplete({ column: "level", operator: "is_null", value: "" })).toBe(true);
    expect(isComplete({ column: " ", operator: "is_null", value: "" })).toBe(false);
  });

  it("needs at least one value in a list", () => {
    expect(isComplete({ column: "level", operator: "in", value: " , ," })).toBe(false);
    expect(isComplete({ column: "level", operator: "in", value: "debug," })).toBe(true);
  });

  it("finds the term a regex refusal is about, with the engine's last line", () => {
    const message =
      "Condition on 'message': invalid regex: regex parse error:\n    ([\n     ^\nerror: unclosed character class";
    const bad = { column: "message", operator: "re_match" as const, value: "([" };
    const good = { ...bad, value: "ok.*" };
    const detail = "unclosed character class";
    expect(regexErrorOf(message, [good, bad])).toEqual({ index: 1, detail });
    expect(regexErrorOf(message, [{ ...bad, column: "other" }])).toBeNull();
    expect(regexErrorOf("no such stream", [bad])).toBeNull();
    expect(regexErrorOf(undefined, [bad])).toBeNull();
  });

  it("drops a value, or the rows without the field for the empty value", () => {
    expect(valueTarget("app", "level", "debug").condition?.conditions[0]).toMatchObject({
      operator: "=",
      value: "debug",
    });
    expect(valueTarget("app", "level", null).condition?.conditions[0]).toMatchObject({
      operator: "is_null",
    });
  });
});

describe("drop from a judgment", () => {
  const finding = { stream_name: "s", field: "", ignore: null };
  it("offers a stream rule for an unused metric and a field rule for an unused log field", () => {
    expect(dropTargetOf({ ...finding, kind: "unused_stream", stream_type: "metrics" })).toEqual({
      kind: "stream",
      stream_type: "metrics",
      stream_name: "s",
    });
    expect(
      dropTargetOf({ ...finding, kind: "unused_field", stream_type: "logs", field: "f" }),
    ).toMatchObject({ kind: "field", field: "f" });
  });
  it("offers nothing a sender cannot stop, nor for an ignored judgment", () => {
    expect(dropTargetOf({ ...finding, kind: "unused_stream", stream_type: "logs" })).toBeNull();
    expect(dropTargetOf({ ...finding, kind: "index_add", stream_type: "logs" })).toBeNull();
    const ignore = { id: "i", reason: null, created_by: "u", created_at: 1 };
    expect(
      dropTargetOf({ ...finding, kind: "unused_stream", stream_type: "metrics", ignore }),
    ).toBeNull();
  });
});

describe("preview count", () => {
  it("sums rows a partition split and averages over the span", () => {
    const summary = countSummary(
      [
        { day: 2 * DAY, total: 100, matched: 10 },
        { day: DAY, total: 50, matched: 5 },
        { day: 2 * DAY, total: 50, matched: 5 },
      ],
      7,
    );
    expect(summary.perDay).toEqual([
      { day: DAY, total: 50, matched: 5 },
      { day: 2 * DAY, total: 150, matched: 15 },
    ]);
    expect(summary.share).toBe(0.1);
    expect(summary.matchedPerDay).toBeCloseTo(20 / 7);
  });

  it("fills every day of the effect chart, summing a day the partitions split", () => {
    expect(
      dailyQuantities(
        [
          { day: "1970-01-03T00:00:00", total: 9, quantity: 4 },
          { day: DAY, total: 9, quantity: 2 },
          { day: 2 * DAY, total: 9, quantity: 1 },
        ],
        DAY + 5,
        4 * DAY + 5,
      ),
    ).toEqual([
      { day: DAY, quantity: 2 },
      { day: 2 * DAY, quantity: 5 },
      { day: 3 * DAY, quantity: 0 },
      { day: 4 * DAY, quantity: 0 },
    ]);
  });
});

describe("effect state", () => {
  const unit = 100;

  it("is in effect when the quantity is gone and the stream still flows", () => {
    const effect = effectOf("rows", week(7000, 700), day(900, 0), unit);
    expect(effect.state).toBe("in_effect");
    expect(effect.savedBytesPerDay).toBe(100 * unit);
    expect(effect.others).toEqual({ before: 900, after: 900, dropped: false });
  });

  it("flags other rows that fell with the rule", () => {
    const effect = effectOf("rows", week(7000, 700), day(300, 0), unit);
    expect(effect.others?.dropped).toBe(true);
  });

  it("does not claim a working rule when the whole stream went quiet", () => {
    expect(effectOf("field", week(7000, 7000), day(0, 0), unit).state).toBe("unknown");
  });

  it("judges a silent metric stream only when Fleet rolled the change out", () => {
    const silent = effectOf("stream", week(7000, 7000), day(0, 0), unit);
    expect(silent.state).toBe("unknown");
    expect(silent.savedBytesPerDay).toBeNull();
    const rolledOut = { rolledOut: true };
    expect(effectOf("stream", week(7000, 7000), day(0, 0), unit, rolledOut).state).toBe(
      "in_effect",
    );
  });

  it("does not judge a rule from a count that was cut short", () => {
    const effect = effectOf("rows", week(7000, 700), day(900, 0), unit, { partial: true });
    expect(effect.state).toBe("incomplete");
    expect(effect.savedBytesPerDay).toBeNull();
  });

  it("is not in effect while the quantity is still there", () => {
    const effect = effectOf("rows", week(7000, 700), day(1000, 90), unit);
    expect(effect.state).toBe("not_in_effect");
    expect(effect.savedBytesPerDay).toBeNull();
  });

  it("judges a merge by the merged labels and saves the fall of all rows", () => {
    const effect = effectOf("aggregation", week(7000, 7000), day(100, 0), unit);
    expect(effect.state).toBe("in_effect");
    expect(effect.beforePerDay).toBe(1000);
    expect(effect.afterPerDay).toBe(100);
    expect(effect.savedBytesPerDay).toBe(900 * unit);
    expect(effect.others).toBeNull();
  });

  it("does not call a merge in effect while the merged labels still arrive", () => {
    const effect = effectOf("aggregation", week(7000, 7000), day(500, 400), unit);
    expect(effect.state).toBe("not_in_effect");
    expect(effect.savedBytesPerDay).toBeNull();
  });

  it("tells a merge that leaves very few rows from a metric that stopped", () => {
    const deep = effectOf("aggregation", week(700000, 700000), day(100, 0), unit);
    expect(deep.state).toBe("in_effect");
    expect(deep.savedBytesPerDay).toBe(99900 * unit);
    expect(effectOf("aggregation", week(7000, 7000), day(0, 0), unit).state).toBe("unknown");
  });

  it("does not take a traffic drop for a merge while every row still has the labels", () => {
    const effect = effectOf("aggregation", week(700000, 700000), day(100, 100), unit);
    expect(effect.state).toBe("not_in_effect");
    expect(effect.savedBytesPerDay).toBeNull();
  });

  const recent = (total: number, quantity: number): Measured => ({
    total,
    quantity,
    startTime: 11 * DAY - HOUR,
    endTime: 11 * DAY,
  });

  it("does not hold rows from before the Collector restarted against a merge", () => {
    const evidence = { recent: recent(400, 0) };
    const effect = effectOf("aggregation", week(70000, 70000), day(436, 24), unit, evidence);
    expect(effect.state).toBe("in_effect");
    expect(effect.afterPerDay).toBe(436);
    expect(effect.savedBytesPerDay).toBe((10000 - 436) * unit);
  });

  it("reports a merge that one of two Collectors does not run", () => {
    const evidence = { recent: recent(220, 200) };
    const effect = effectOf("aggregation", week(70000, 70000), day(5300, 4800), unit, evidence);
    expect(effect.state).toBe("not_in_effect");
  });

  it("does not call a merge in effect once the metric went silent", () => {
    const evidence = { recent: recent(0, 0) };
    const effect = effectOf("aggregation", week(7000, 7000), day(100, 0), unit, evidence);
    expect(effect.state).toBe("unknown");
    expect(effect.savedBytesPerDay).toBeNull();
  });

  it("does not take an hour without a rare row for a working drop rule", () => {
    const evidence = { recent: recent(40, 0) };
    const effect = effectOf("rows", week(7000, 70), day(1000, 10), unit, evidence);
    expect(effect.state).toBe("not_in_effect");
  });

  it("starts the last hour no earlier than the change", () => {
    const query = { sql: "s", start_time: 0, end_time: 3 * HOUR };
    expect(lastHour(query)).toEqual({ ...query, start_time: 2 * HOUR });
    expect(lastHour({ ...query, end_time: HOUR / 2 }).start_time).toBe(0);
  });

  it("claims no saving for a merge that left as many rows", () => {
    const effect = effectOf("aggregation", week(7000, 7000), day(1000, 0), unit);
    expect(effect.state).toBe("in_effect");
    expect(effect.savedBytesPerDay).toBeNull();
  });

  it("needs a week before with something to drop, and an hour after", () => {
    expect(effectOf("rows", week(7000, 0), day(1000, 0), unit).state).toBe("no_baseline");
    const soon: Measured = { total: 1, quantity: 0, startTime: 0, endTime: HOUR / 2 };
    expect(effectOf("rows", week(7000, 700), soon, unit).state).toBe("too_early");
  });

  it("sizes a row by the stream average and a field by its average value", () => {
    const stored = {
      bytes_per_day: 1000,
      rows_per_day: 10,
      field_avg_value_bytes: 7,
    } as StoredFigures;
    expect(bytesPerUnit("rows", stored)).toBe(100);
    expect(bytesPerUnit("field", stored)).toBe(7);
    expect(bytesPerUnit("stream", { ...stored, rows_per_day: 0 })).toBeNull();
  });
});
