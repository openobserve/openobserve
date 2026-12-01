// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it, beforeEach } from "vitest";
import en from "@/locales/languages/en-US.json";
import type { TranslateFn } from "@/types/i18n";
import {
  alertCountsByStream,
  freshnessText,
  streamFreshness,
  streamOptions,
  streamRowSize,
  suggestedStreams,
  HOUR_US,
  type DiscoveryStream,
} from "./useStreamDiscovery";
import { prunePicks, restoreAlertStreamPicks, saveAlertStreamPick } from "@/utils/streamPersist";

function translate(key: string, params: Record<string, unknown> | number = {}, plural?: number) {
  const named = typeof params === "number" ? {} : params;
  const n = typeof params === "number" ? params : plural;
  const text = String(key.split(".").reduce<unknown>((node, part) => (node as never)?.[part], en));
  const forms = text.split(" | ");
  const chosen = n === undefined || forms.length === 1 ? forms[0] : forms[n === 1 ? 0 : 1];
  return chosen.replace(/\{(\w+)\}/g, (_, name) => String(named[name]));
}
const t = translate as unknown as TranslateFn;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-20T12:00:00Z");
const all = new Set(["a", "b", "c", "d", "e"]);

describe("suggestedStreams", () => {
  it("puts the stream the form came from first, with its page as the reason", () => {
    const out = suggestedStreams(
      all,
      {
        context: { stream: "c", source: "logs" },
        picks: { a: [NOW - DAY_MS] },
        alertCounts: new Map([["b", { folder: 3, org: 3 }]]),
        nowMs: NOW,
      },
      t,
    );
    expect(out.map((s) => s.value)).toEqual(["c", "a", "b"]);
    expect(out[0].reason).toBe("From your Logs search");
  });

  it("reads an unknown source as the page the user came from", () => {
    const out = suggestedStreams(all, { context: { stream: "a", source: "ai" }, nowMs: NOW }, t);
    expect(out[0].reason).toBe("From the page you came from");
  });

  it("ranks past picks by this week's count and words the reason by when", () => {
    const out = suggestedStreams(
      all,
      {
        picks: {
          a: [NOW - 10 * DAY_MS],
          b: [NOW - DAY_MS, NOW - 2 * DAY_MS, NOW - 3 * DAY_MS],
          c: [NOW - DAY_MS],
        },
        nowMs: NOW,
      },
      t,
    );
    expect(out).toEqual([
      { value: "b", reason: "You picked this 3 times this week" },
      { value: "c", reason: "You picked this once this week" },
      { value: "a", reason: "You picked this last week" },
    ]);
  });

  it("says the folder count when alerts in the folder use the stream, else the org count", () => {
    const counts = alertCountsByStream(
      [
        { stream_name: "a", stream_type: "logs", folder_id: "f1" },
        { stream_name: "a", stream_type: "logs", folder_id: "f2" },
        { stream_name: "b", stream_type: "logs", folder_id: "f2" },
        { stream_name: "b", stream_type: "logs", folder_id: "f2" },
        { stream_name: "b", stream_type: "logs", folder_id: "f2" },
        { stream_name: "c", stream_type: "metrics", folder_id: "f1" },
        { stream_name: null, stream_type: "logs", folder_id: "f1" },
      ],
      "logs",
      "f1",
    );
    expect(counts.get("c")).toBeUndefined();
    const out = suggestedStreams(all, { alertCounts: counts, nowMs: NOW }, t);
    expect(out).toEqual([
      { value: "a", reason: "Used by 1 alert in this folder" },
      { value: "b", reason: "Used by 3 alerts" },
    ]);
  });

  it("offers at most 3 streams, each once, and only streams in the list", () => {
    const out = suggestedStreams(
      all,
      {
        context: { stream: "a", source: "panel" },
        picks: { a: [NOW], b: [NOW], gone: [NOW, NOW] },
        alertCounts: new Map([
          ["a", { folder: 5, org: 5 }],
          ["c", { folder: 1, org: 1 }],
          ["d", { folder: 1, org: 1 }],
        ]),
        nowMs: NOW,
      },
      t,
    );
    expect(out.map((s) => s.value)).toEqual(["a", "b", "c"]);
  });

  it("ranks the last search on its page after past picks and before alert counts", () => {
    const out = suggestedStreams(
      all,
      {
        context: { stream: "a", source: "logs" },
        picks: { b: [NOW - DAY_MS] },
        searched: { streams: ["a", "c", "d"], streamType: "logs" },
        alertCounts: new Map([["e", { folder: 4, org: 4 }]]),
        nowMs: NOW,
      },
      t,
    );
    expect(out.map((s) => s.value)).toEqual(["a", "b", "c"]);
    expect(out[2]).toEqual({
      value: "c",
      reason: "You searched this in Logs",
    });
    const traces = suggestedStreams(
      all,
      { searched: { streams: ["d"], streamType: "traces" }, nowMs: NOW },
      t,
    );
    expect(traces[0].reason).toBe("You searched this in Traces");
  });

  it("suggests nothing when no signal applies", () => {
    expect(suggestedStreams(all, { picks: {}, alertCounts: new Map(), nowMs: NOW }, t)).toEqual([]);
  });
});

describe("stream picks in localStorage", () => {
  beforeEach(() => localStorage.clear());

  it("drops picks older than 30 days", () => {
    expect(
      prunePicks({ a: [NOW - 31 * DAY_MS, NOW - DAY_MS], b: [NOW - 40 * DAY_MS], c: "x" }, NOW),
    ).toEqual({ a: [NOW - DAY_MS] });
  });

  it("counts picks per org and stream type and prunes on save", () => {
    localStorage.setItem(
      "oo_alert_stream_picks_logs_org1",
      JSON.stringify({ old: [NOW - 31 * DAY_MS] }),
    );
    saveAlertStreamPick("org1", "logs", "a", NOW - DAY_MS);
    saveAlertStreamPick("org1", "logs", "a", NOW);
    saveAlertStreamPick("org1", "metrics", "m", NOW);
    expect(restoreAlertStreamPicks("org1", "logs", NOW)).toEqual({ a: [NOW - DAY_MS, NOW] });
    expect(JSON.parse(localStorage.getItem("oo_alert_stream_picks_logs_org1")!)).not.toHaveProperty(
      "old",
    );
    expect(restoreAlertStreamPicks("org2", "logs", NOW)).toEqual({});
  });
});

describe("streamOptions with suggestions", () => {
  const nowUs = NOW * 1000;
  const live = (name: string): DiscoveryStream => ({
    name,
    stats: { doc_num: 100, doc_time_min: nowUs - 10 * HOUR_US, doc_time_max: nowUs - 60e6 },
  });
  const quiet = (name: string): DiscoveryStream => ({ name, stats: {} });
  const streams = [live("a"), live("b"), quiet("c")];

  it("lists a suggested stream once, under Suggested with its reason", () => {
    const rows = streamOptions(streams, {
      t,
      nowUs,
      suggested: [{ value: "a", reason: t("alerts.discovery.pickedLastWeek") }],
    });
    expect(rows.map((r) => (r.header ? `# ${r.label}` : r.value))).toEqual([
      "# Suggested",
      "a",
      "# Receiving Data",
      "b",
      "# No Recent Data",
      "c",
    ]);
    expect(rows[1].detail).toBe("You picked this last week");
  });

  it("keeps internal streams out of Suggested and Receiving Data, in their own last group", () => {
    const rows = streamOptions(
      [
        { ...live("triggers"), is_internal: true },
        { ...live("_o2_alert_calibration_digests"), is_internal: true },
        live("_myapp"),
        ...streams,
      ],
      {
        t,
        nowUs,
        suggested: [
          { value: "triggers", reason: t("alerts.discovery.pickedLastWeek") },
          { value: "a", reason: t("alerts.discovery.pickedLastWeek") },
        ],
      },
    );
    expect(rows.map((r) => (r.header ? `# ${r.label}` : r.value))).toEqual([
      "# Suggested",
      "a",
      "# Receiving Data",
      "_myapp",
      "b",
      "# No Recent Data",
      "c",
      "# Internal Streams",
      "triggers",
      "_o2_alert_calibration_digests",
    ]);
  });

  it("has no Suggested group without suggestions", () => {
    const rows = streamOptions(streams, { t, nowUs, suggested: [] });
    expect(rows.some((r) => r.label === "Suggested")).toBe(false);
  });
});

describe("activity label", () => {
  it("calls the rate an average over the data span", () => {
    const nowUs = NOW * 1000;
    // 2,400 docs over 2 hours of data: avg 1.2K/h, said as an average.
    const fresh = streamFreshness(
      { doc_num: 2400, doc_time_min: nowUs - 2 * HOUR_US - 60e6, doc_time_max: nowUs - 60e6 },
      nowUs,
    );
    expect(freshnessText(fresh, t)).toBe("Active in the last hour · avg 1.2K/h");
    const older = streamFreshness(
      { doc_num: 2400, doc_time_min: nowUs - 5 * HOUR_US, doc_time_max: nowUs - 3 * HOUR_US },
      nowUs,
    );
    expect(freshnessText(older, t)).toBe("Last event 3 h ago · avg 1.2K/h");
  });
});

describe("streamRowSize", () => {
  it("gives two-line rows 48px and group headings a 28px band", () => {
    expect(streamRowSize({ label: "default", value: "default" } as never)).toBe(48);
    expect(streamRowSize({ label: "Suggested", header: true } as never)).toBe(28);
  });
});
