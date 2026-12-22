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
import type { FindingKind, FindingView } from "@/services/telemetry_advisor";
import type { TranslateFn } from "@/types/i18n";
import {
  canExpand,
  evidenceOf,
  evidenceShortOf,
  findingEvidenceParts,
  groupByStream,
  hitsOf,
  sortRows,
} from "./advisorStreamRows";

const f = (kind: FindingKind, stream_name: string, extra: Partial<FindingView> = {}) =>
  ({
    kind,
    stream_type: "logs",
    stream_name,
    field: "",
    evidence: "",
    est_bytes_per_day: 0,
    ...extra,
  }) as FindingView;

const t = ((key: string, params?: { fields?: string; days?: number }) =>
  `${key.split(".").pop()}:${params?.fields ?? params?.days ?? ""}`) as unknown as TranslateFn;

describe("advisorStreamRows", () => {
  it("groups findings by stream and orders kinds by importance", () => {
    const [row] = groupByStream([
      f("unused_field", "a", { field: "x" }),
      f("unused_stream", "a"),
      f("sensitive_field", "a", { field: "e" }),
      f("sensitive_field", "a", { field: "p" }),
      f("index_remove", "a", { field: "i" }),
      f("field_count", "a"),
    ]);
    expect(row.kinds).toEqual([
      { kind: "sensitive_field", count: 2 },
      { kind: "unused_stream", count: 1 },
      { kind: "field_count", count: 1 },
      { kind: "unused_field", count: 1 },
      { kind: "index_remove", count: 1 },
    ]);
    expect(row.main.kind).toBe("sensitive_field");
  });

  it("counts the volume once: the stream when unused, else the unused fields", () => {
    const [both, fields] = groupByStream([
      f("unused_stream", "a", { est_bytes_per_day: 100 }),
      f("unused_field", "a", { field: "x", est_bytes_per_day: 30 }),
      f("unused_field", "b", { field: "x", est_bytes_per_day: 30 }),
      f("unused_field", "b", { field: "y", est_bytes_per_day: 20 }),
    ]);
    expect([both.volume, fields.volume]).toEqual([100, 50]);
  });

  it("gives one reason per problem, in chip order", () => {
    const [row] = groupByStream([
      f("unused_stream", "a"),
      f("field_count", "a", { evidence: "561 fields, more than 500" }),
      f("sensitive_field", "a", { field: "email" }),
      f("sensitive_field", "a", { field: "phone" }),
    ]);
    expect(evidenceOf(row, t)).toBe(
      "sensitive:email, phone · unusedStream:0 · 561 fields, more than 500",
    );
    const [unused] = groupByStream([f("unused_stream", "b", { window_days: 7 })]);
    expect(evidenceOf(unused, t)).toBe("unusedStream:7");
  });

  it("short evidence follows the two shown chips, then counts the rest", () => {
    const [row] = groupByStream([
      f("sensitive_field", "a", { field: "email" }),
      f("unused_stream", "a", { window_days: 7 }),
      f("field_count", "a", { evidence: "612 fields" }),
      f("index_remove", "a", { field: "status" }),
    ]);
    expect(evidenceShortOf(row, t)).toBe("sensitive:email · unusedStream:7 · andMore:");
    expect(evidenceOf(row, t)).toBe(
      "sensitive:email · unusedStream:7 · 612 fields · indexRemove:status",
    );
  });

  it("sorts by volume or name", () => {
    const rows = groupByStream([
      f("unused_stream", "b", { est_bytes_per_day: 1 }),
      f("unused_stream", "a", { est_bytes_per_day: 2 }),
    ]);
    expect(sortRows(rows, "volume", true).map((r) => r.stream_name)).toEqual(["a", "b"]);
    expect(sortRows(rows, "stream", true).map((r) => r.stream_name)).toEqual(["b", "a"]);
  });

  it("expands a stream with two findings or personal data, findings in chip order", () => {
    const [one] = groupByStream([f("unused_stream", "a")]);
    const [many] = groupByStream([
      f("unused_field", "b", { field: "x", finding_key: "k2" }),
      f("sensitive_field", "b", { field: "e", finding_key: "k1" }),
    ]);
    const [sensitive] = groupByStream([f("sensitive_field", "c", { field: "e" })]);
    expect([one, many, sensitive].map(canExpand)).toEqual([false, true, true]);
    expect(many.findings.map((x) => x.kind)).toEqual(["sensitive_field", "unused_field"]);
  });

  it("matches hits by field and pattern id, then by pattern name", () => {
    const hit = (pattern_id: string, pattern_name: string) =>
      ({ field: "e", pattern_id, pattern_name, hits: 1, sampled: 2 }) as never;
    const finding = f("sensitive_field", "a", {
      field: "e",
      pattern_id: "p1",
      pattern_name: "Email",
    });
    const hits = [hit("p0", "Phone"), hit("p1", "Email")];
    expect(hitsOf(hits, finding)).toBe(hits[1]);
    expect(hitsOf([hit("p9", "Email")], finding)?.hits).toBe(1);
    expect(hitsOf([hit("p9", "Phone")], finding)).toBeUndefined();
    expect(hitsOf(undefined, finding)).toBeUndefined();
  });
});

describe("findingEvidenceParts", () => {
  const size = (b: number) => `${b}B`;
  const tt = ((key: string, p?: { size?: string }) =>
    `${key.split(".").pop()}:${p?.size ?? ""}`) as unknown as TranslateFn;
  const texts = (x: ReturnType<typeof findingEvidenceParts>) => x.map((p) => p.text);

  it("leads a sized finding with its size per day, then the reason", () => {
    const x = f("unused_field", "s", { est_bytes_per_day: 100 });
    expect(texts(findingEvidenceParts(x, tt, size, undefined, "why"))).toEqual([
      "perDay:100B",
      "why",
    ]);
  });

  it("gives a sensitive finding its pattern and the sampled hits", () => {
    const x = f("sensitive_field", "s", { pattern_name: "email", est_bytes_per_day: 5 });
    expect(texts(findingEvidenceParts(x, tt, size, "2 of 9", "ignored"))).toEqual([
      "perDay:5B",
      "email",
      "2 of 9",
    ]);
    expect(texts(findingEvidenceParts(x, tt, size, undefined, ""))).toEqual(["perDay:5B", "email"]);
  });

  it("gives a zero-size finding only the reason", () => {
    const x = f("index_remove", "s");
    expect(texts(findingEvidenceParts(x, tt, size, undefined, "why"))).toEqual(["why"]);
  });
});
