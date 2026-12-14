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

import { buildPrefillFromLibrary, buildPrefillFromSuggestion } from "./fromLibrary";
import suggestionsLogs from "@/test/fixtures/alerts/suggestions-logs.json";
import type { LibrarySuggestion } from "../librarySuggest.types";
import { ALERT_PREFILL_VERSION } from "@/ts/interfaces/alertPrefill";
import type { AlertLibraryEntry, AlertLibraryFile } from "@/types/alertLibrary";

const entry = (over: Partial<AlertLibraryEntry> = {}): AlertLibraryEntry => ({
  id: "k8s/go_gc_pause_high",
  name: "go_gc_pause_high",
  pack: "k8s",
  category: "app-performance",
  title: "Go GC Pause High",
  severity: "warning",
  description: "Go GC average pause time exceeds 100ms.",
  stream: "go_gc_duration_seconds_sum",
  stream_type: "metrics",
  query_type: "promql",
  required_streams: ["go_gc_duration_seconds_sum"],
  path: "packs/k8s/alerts/app-performance/go_gc_pause_high.json",
  content_hash: "1c09e8f6ac33",
  ...over,
});

const promqlFile = (): AlertLibraryFile => ({
  id: "3Dnovc9lnVMx1H6gvcRZbN01FYu",
  name: "go_gc_pause_high",
  stream_type: "metrics",
  stream_name: "go_gc_duration_seconds_sum",
  query_condition: {
    type: "promql",
    sql: null,
    promql: "rate(go_gc_duration_seconds_sum[5m])",
    promql_condition: { column: "value", operator: ">", value: 100, ignore_case: false },
    vrl_function: null,
  },
  trigger_condition: {
    period: 5,
    operator: ">=",
    threshold: 1,
    frequency: 5,
    silence: 30,
    timezone: "UTC",
  },
});

const sqlFile = (): AlertLibraryFile => ({
  name: "azure_maintenance_scheduled_events",
  stream_type: "logs",
  stream_name: "k8s_events",
  query_condition: {
    type: "sql",
    sql: 'SELECT count(*) as event_count FROM "k8s_events" HAVING event_count > 0',
    promql: null,
    promql_condition: null,
  },
  trigger_condition: { period: 5, operator: ">=", threshold: 1, frequency: 5, silence: 120 },
});

describe("buildPrefillFromLibrary", () => {
  it("declares the library as its source, labelled with the alert's title", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: promqlFile() });
    expect(prefill.source).toBe("library");
    expect(prefill.sourceLabel).toBe("Go GC Pause High");
    expect(prefill.version).toBe(ALERT_PREFILL_VERSION);
  });

  it("carries the PromQL query and its structured threshold across intact", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: promqlFile() });
    expect(prefill.queryType).toBe("promql");
    expect(prefill.promql).toBe("rate(go_gc_duration_seconds_sum[5m])");
    expect(prefill.promqlCondition).toEqual({ column: "value", operator: ">", value: 100 });
    expect(prefill.sql).toBeUndefined();
  });

  it.each([
    ['1 - (avg without (cpu) (rate(x{mode="idle"}[5m])))', 1, true],
    ["sum by (host) (rate(x[5m])) > 3", 1, true],
    ["sum(rate(x[5m])) by (host)", 1, true],
    ["rate(x[5m])", 1, true],
    ["avg without (cpu) (x)", 3, undefined],
    ["sum(rate(x[5m])) / sum(rate(y[5m]))", 1, undefined],
    ["histogram_quantile(0.95, sum by (le) (rate(x_bucket[5m])))", 1, undefined],
  ])("%s at %s series: opens one per series %s", (promql, threshold, perSeries) => {
    const file = promqlFile();
    (file.query_condition as any).promql = promql;
    file.trigger_condition = { ...file.trigger_condition, threshold };
    expect(buildPrefillFromLibrary({ entry: entry(), file }).promqlMultiAlert).toBe(perSeries);
  });

  it("carries the SQL query and leaves promqlCondition unset", () => {
    const prefill = buildPrefillFromLibrary({
      entry: entry({ query_type: "sql", stream_type: "logs" }),
      file: sqlFile(),
    });
    expect(prefill.queryType).toBe("sql");
    expect(prefill.sql).toContain("HAVING event_count > 0");
    expect(prefill.promqlCondition).toBeNull();
  });

  // Main's contract: a grouped HAVING opens as written, as one alert; the user picks per group.
  const P95 = `SELECT service_name, approx_percentile_cont(duration, 0.95) / 1000.0 AS p95_ms FROM "default" GROUP BY service_name`;
  it.each([
    ["no GROUP BY", sqlFile().query_condition.sql, 1],
    [
      "grouped HAVING",
      `${P95} HAVING COUNT(*) >= 50 AND approx_percentile_cont(duration, 0.95) > 2000000`,
      1,
    ],
    ["grouped, fires on 3 rows", `${P95} HAVING COUNT(*) >= 50`, 3],
  ])("%s: keeps the query byte-for-byte as one alert", (_, sql, threshold) => {
    const file = { ...sqlFile(), trigger_condition: { operator: ">=", threshold } };
    (file.query_condition as any).sql = sql;
    const prefill = buildPrefillFromLibrary({ entry: entry({ query_type: "sql" }), file });
    expect(prefill.sql).toBe(sql);
    expect(prefill.aggregation).toBeUndefined();
    expect([prefill.triggerOperator, prefill.triggerThreshold]).toEqual([">=", threshold]);
  });

  it("follows a library entry that declares its own aggregation", () => {
    const file = sqlFile();
    const aggregation = {
      function: "count",
      group_by: ["k"],
      having: { column: "n", operator: ">", value: 3 },
    };
    (file.query_condition as any).aggregation = aggregation;
    expect(
      buildPrefillFromLibrary({ entry: entry({ query_type: "sql" }), file }).aggregation,
    ).toEqual(aggregation);
  });

  it("maps the stream from the file, which is what the query actually reads", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: promqlFile() });
    expect(prefill.streamName).toBe("go_gc_duration_seconds_sum");
    expect(prefill.streamType).toBe("metrics");
  });

  it("falls back to the manifest entry when the file omits the stream", () => {
    const file = promqlFile();
    delete file.stream_name;
    delete file.stream_type;
    const prefill = buildPrefillFromLibrary({ entry: entry(), file });
    expect(prefill.streamName).toBe("go_gc_duration_seconds_sum");
    expect(prefill.streamType).toBe("metrics");
  });

  it("carries the tuned period and frequency as minutes", () => {
    const file = promqlFile();
    (file.trigger_condition as any).period = 30;
    (file.trigger_condition as any).frequency = 15;
    const prefill = buildPrefillFromLibrary({ entry: entry(), file });
    expect(prefill.periodMinutes).toBe(30);
    expect(prefill.frequencyMinutes).toBe(15);
    expect(prefill.timezone).toBe("UTC");
  });

  // The drawer's tunables edit trigger_condition and hand the RESULT here as
  // `file`. Anything this adapter drops is tuning the user watched themselves
  // do and then never sees again — which is what made "Customize in editor"
  // open on a threshold of 3 for an alert whose file says 1.
  it("carries the whole trigger across, not just the window", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: promqlFile() });
    expect(prefill.triggerThreshold).toBe(1);
    expect(prefill.triggerOperator).toBe(">=");
    expect(prefill.silenceMinutes).toBe(30);
  });

  it("carries a threshold the drawer tuned, not the form's default", () => {
    const file = promqlFile();
    (file.trigger_condition as any).threshold = 7;
    (file.trigger_condition as any).operator = ">";
    (file.trigger_condition as any).silence = 120;
    const prefill = buildPrefillFromLibrary({ entry: entry(), file });
    expect(prefill.triggerThreshold).toBe(7);
    expect(prefill.triggerOperator).toBe(">");
    expect(prefill.silenceMinutes).toBe(120);
  });

  it("leaves the trigger fields unset when the file has no trigger at all", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: {} });
    expect(prefill.triggerThreshold).toBeUndefined();
    expect(prefill.triggerOperator).toBeUndefined();
    expect(prefill.silenceMinutes).toBeUndefined();
  });

  it("names the alert after the library alert, not after the surface", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: promqlFile() });
    expect(prefill.name).toBe("go_gc_pause_high");
  });

  it("stamps provenance in meta, which the form never reads", () => {
    const prefill = buildPrefillFromLibrary({ entry: entry(), file: promqlFile() });
    expect(prefill.meta).toMatchObject({
      libraryId: "k8s/go_gc_pause_high",
      contentHash: "1c09e8f6ac33",
      pack: "k8s",
    });
  });

  it("never throws on a file that carries nothing at all", () => {
    expect(() =>
      buildPrefillFromLibrary({ entry: entry(), file: {} as AlertLibraryFile }),
    ).not.toThrow();
  });

  it("is pure — the same input yields an equal, independent object", () => {
    const input = { entry: entry(), file: promqlFile() };
    expect(buildPrefillFromLibrary(input)).toEqual(buildPrefillFromLibrary(input));
  });

  it("seeds a suggestion from its server-swapped query, with the entry's provenance", () => {
    const suggestion = suggestionsLogs.suggestions[0] as unknown as LibrarySuggestion;
    const prefill = buildPrefillFromSuggestion(suggestion);
    expect(prefill).toMatchObject({
      source: "library",
      sourceLabel: "OOM killing events",
      name: "oom_killing_events",
      streamName: "app_logs",
      queryType: "sql",
      sql: suggestion.prefill.query_condition?.sql,
      periodMinutes: 5,
      silenceMinutes: 30,
      meta: { libraryId: "k8s/oom_killing_events", contentHash: "3f2a9c1d", pack: "k8s" },
    });
  });
});

describe("Apply to form keeps what bulk add sends", () => {
  it("saves the same description, row template, priority, tags and library ids as an install", async () => {
    const { defaultAlertValue, seedFormFromPrefill } = await import("@/composables/useAlertForm");
    const { getAlertPayload } = await import("@/utils/alerts/alertPayload");
    const { buildInstallPayload } = await import("@/components/alertLibrary/libraryInstall");
    const e = entry({ id: "k8s/go_gc_pause_high", pack: "k8s", severity: "warning" });
    const file = {
      ...promqlFile(),
      description: "GC pauses are long",
      row_template: "{value}s pause",
      row_template_type: "String",
      tags: ["team:sre"],
      context_attributes: { env: "prod" },
    };
    const prefill = buildPrefillFromLibrary({ entry: e, file });
    const data = defaultAlertValue();
    data._ui = { checkEvery: 5, pendingPeriod: 0 };
    seedFormFromPrefill(data, prefill, { sql: "", floorMinutes: 1 });
    const saved = getAlertPayload(data, {
      store: { state: { selectedOrganization: { identifier: "o" }, userInfo: { email: "a@b.c" } } },
      isAggregationEnabled: { value: false },
      getSelectedTab: { value: "promql" },
      beingUpdated: false,
    } as any);
    const installed = buildInstallPayload({
      entry: e,
      file,
      folderId: "f",
      owner: "a@b.c",
      timezone: "UTC",
    }) as any;
    expect(saved.description).toBe("GC pauses are long");
    expect(saved.row_template).toBe("{value}s pause");
    expect(saved.priority).toBe(installed.priority);
    expect(saved.tags).toEqual(installed.tags);
    expect(saved.context_attributes).toEqual({
      ...installed.context_attributes,
    });
  });
});
