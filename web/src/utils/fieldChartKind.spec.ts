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

import { beforeEach, describe, expect, it } from "vitest";
import { ref } from "vue";
import {
  defaultFieldChartKind,
  fieldChartStorageKey,
  readFieldChartOverrides,
  useFieldChartOverrides,
} from "./fieldChartKind";

describe("defaultFieldChartKind", () => {
  it("shows text and unknown types as values", () => {
    expect(defaultFieldChartKind({ name: "host", type: "Utf8" })).toBe("categorical");
    expect(defaultFieldChartKind({ name: "duration" })).toBe("categorical");
    expect(defaultFieldChartKind({ name: "ok", type: "Boolean" })).toBe("categorical");
  });

  it("shows code-like integers as values", () => {
    for (const name of [
      "code",
      "response_code",
      "status",
      "StatusCode",
      "http_status",
      "log_level",
      "level",
      "loglevel",
      "severity_text",
      "client_port",
      "event_type",
      "method",
      "span_kind",
      "severity_number",
    ]) {
      expect(defaultFieldChartKind({ name, type: "Int64" }), name).toBe("categorical");
    }
  });

  it("charts other numbers as histograms", () => {
    expect(defaultFieldChartKind({ name: "duration", type: "Int64" })).toBe("numeric");
    expect(defaultFieldChartKind({ name: "bytes", type: "UInt64" })).toBe("numeric");
    expect(defaultFieldChartKind({ name: "latency", type: "Float64" })).toBe("numeric");
    expect(defaultFieldChartKind({ name: "ratio", type: "Decimal128(10, 2)" })).toBe("numeric");
    expect(defaultFieldChartKind({ name: "encode", type: "Int32" })).toBe("numeric");
  });

  it("anchors name patterns so look-alike names stay histograms", () => {
    for (const name of [
      "report",
      "import_count",
      "mankind",
      "levels_total",
      "statuses",
      "typed",
      "battery_level",
      "water_level",
      "bytes_transport",
      "line_number",
    ]) {
      expect(defaultFieldChartKind({ name, type: "Int64" }), name).toBe("numeric");
    }
  });

  it("keeps a float named like a code as a histogram", () => {
    expect(defaultFieldChartKind({ name: "status_code", type: "Float64" })).toBe("numeric");
  });
});

describe("useFieldChartOverrides", () => {
  const scope = { org: "o1", streamType: "logs", stream: "app" };

  beforeEach(() => {
    localStorage.clear();
  });

  it("persists a choice per stream and clears it with null", () => {
    const chart = useFieldChartOverrides(() => scope);
    expect(chart.overrides.value.latency).toBeUndefined();
    chart.set("latency", "categorical");
    expect(chart.overrides.value).toEqual({ latency: "categorical" });
    expect(JSON.parse(localStorage.getItem("o2.fieldChartKind.o1.logs.app")!)).toEqual({
      latency: "categorical",
    });
    chart.set("latency", null);
    expect(chart.overrides.value).toEqual({});
    expect(localStorage.getItem(fieldChartStorageKey(scope))).toBeNull();
  });

  it("shares one choice across every user of the stream", () => {
    const a = useFieldChartOverrides(() => scope);
    const b = useFieldChartOverrides(() => scope);
    a.set("bytes", "categorical");
    expect(b.overrides.value).toEqual({ bytes: "categorical" });
    expect(readFieldChartOverrides(scope)).toEqual({ bytes: "categorical" });
  });

  it("follows a scope change and keeps streams apart", () => {
    const stream = ref("app");
    const chart = useFieldChartOverrides(() => ({ ...scope, stream: stream.value }));
    chart.set("bytes", "numeric");
    stream.value = "other";
    expect(chart.overrides.value).toEqual({});
    stream.value = "app";
    expect(chart.overrides.value).toEqual({ bytes: "numeric" });
  });

  it("reads stored choices and drops anything that is not a kind", () => {
    localStorage.setItem(
      fieldChartStorageKey(scope),
      JSON.stringify({ a: "numeric", b: "pie", c: 3 }),
    );
    expect(useFieldChartOverrides(() => scope).overrides.value).toEqual({ a: "numeric" });
    localStorage.setItem(fieldChartStorageKey(scope), "not json");
    expect(readFieldChartOverrides(scope)).toEqual({});
  });
});
