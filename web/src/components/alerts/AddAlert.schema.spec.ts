// Copyright 2026 OpenObserve Inc.
//
// Unit tests for the composed AddAlert orchestrator schema. These exercise the
// schema in isolation (no component mount) to prove the topbar rules + the
// reused QueryConfig / AlertSettings rules fire at the right nested paths and in
// the right is_real_time branch (Rule ④ validation parity).

import { describe, it, expect } from "vitest";
import i18n from "@/locales";
import {
  makeAddAlertSchema,
  defaultAddAlertMeta,
  runbookUrlError,
  trimRunbookUrl,
} from "./AddAlert.schema";

// Messages are i18n-driven now — resolve through the real locale so assertions
// verify the exact English (parity) AND that the keys exist.
const t = (key: string, named?: Record<string, unknown>): string =>
  (i18n.global.t as any)(key, named);
const addAlertSchema = makeAddAlertSchema(t);
const ALERT_NAME_REQUIRED_MESSAGE = t("alerts.nameRequired");
const ALERT_NAME_SPECIAL_CHARS_MESSAGE = t("alerts.nameNoSpecialChars");
const STREAM_TYPE_REQUIRED_MESSAGE = t("alerts.validation.streamTypeRequired");
const STREAM_NAME_REQUIRED_MESSAGE = t("alerts.validation.streamNameRequired");

const validScheduled = (over: Record<string, any> = {}) => ({
  name: "my_alert",
  stream_type: "logs",
  stream_name: "default",
  is_real_time: "false",
  destinations: ["dest1"],
  creates_incident: false,
  trigger_condition: {
    period: 10,
    operator: ">=",
    frequency: 10,
    cron: "",
    threshold: 3,
    silence: 10,
    frequency_type: "minutes",
    timezone: "UTC",
  },
  query_condition: {
    conditions: {
      filterType: "group",
      logicalOperator: "AND",
      groupId: "",
      conditions: [],
    },
    sql: "",
    promql: "",
    type: "custom",
    aggregation: null,
    promql_condition: null,
    vrl_function: null,
    multi_time_range: [],
  },
  logGroupBy: [],
  // DISPLAY value for the "Check every" input (minutes mode → same number as
  // the stored trigger_condition.frequency minutes). The frequency rules key off
  // this path — it is the one bound to the visible input.
  _ui: { checkEvery: 10 },
  _meta: defaultAddAlertMeta(),
  ...over,
});

/** Collect issue messages keyed by dot-path for easy assertions. */
const issuesByPath = (value: any): Record<string, string[]> => {
  const res = addAlertSchema.safeParse(value);
  const map: Record<string, string[]> = {};
  if (!res.success) {
    for (const issue of res.error.issues) {
      const key = issue.path.join(".");
      (map[key] ||= []).push(issue.message);
    }
  }
  return map;
};

describe("addAlertSchema (composed orchestrator schema)", () => {
  it("accepts explicit rule mode without stream or numeric thresholds", () => {
    const base = validScheduled({
      stream_name: "",
      stream_type: "metrics",
      _meta: defaultAddAlertMeta({ tab: "promql" }),
      query_condition: {
        ...validScheduled().query_condition,
        type: "promql",
        promql: "up",
        promql_rule_mode: true,
        promql_multi_alert: true,
        promql_condition: null,
      },
    });
    expect(addAlertSchema.safeParse(base).success).toBe(true);
    const conflicting = {
      ...base,
      query_condition: { ...base.query_condition, promql_condition: { operator: ">", value: 5 } },
    };
    expect(issuesByPath(conflicting)["query_condition.promql_rule_mode"]).toBeTruthy();
    const single = {
      ...base,
      query_condition: { ...base.query_condition, promql_multi_alert: false },
    };
    expect(addAlertSchema.safeParse(single).success).toBe(true);
    const pendingSingle = { ...single, pending_period_sec: 4 };
    expect(issuesByPath(pendingSingle)["query_condition.promql_rule_mode"]).toBeTruthy();
  });

  it("passes a complete valid scheduled alert", () => {
    expect(addAlertSchema.safeParse(validScheduled()).success).toBe(true);
  });

  // ── Topbar (name §4 restore + stream required) ──────────────────────────────
  it("blocks an empty name", () => {
    const m = issuesByPath(validScheduled({ name: "" }));
    expect(m["name"]).toContain(ALERT_NAME_REQUIRED_MESSAGE);
  });

  it("blocks a name with unsupported characters (§4 restore)", () => {
    const m = issuesByPath(validScheduled({ name: "bad name" }));
    expect(m["name"]).toContain(ALERT_NAME_SPECIAL_CHARS_MESSAGE);
    // colon / hash / quotes / % / & are all rejected
    expect(issuesByPath(validScheduled({ name: "a:b" }))["name"]).toBeTruthy();
    expect(issuesByPath(validScheduled({ name: "a#b" }))["name"]).toBeTruthy();
    expect(issuesByPath(validScheduled({ name: "a%b" }))["name"]).toBeTruthy();
  });

  it("blocks a name another alert in the folder already has", () => {
    const taken = makeAddAlertSchema(t, {
      nameTakenIn: (name) => (name === "cpu_high" ? "default" : null),
    });
    const issues = (name: string, mode = "false") =>
      taken.safeParse(validScheduled({ name, is_real_time: mode })).error?.issues ?? [];
    expect(issues("cpu_high").map((i) => i.message)).toEqual([
      t("alerts.validation.nameTakenHere"),
    ]);
    expect(issues("cpu_high", "composite").some((i) => i.path[0] === "name")).toBe(true);
    expect(issues("cpu_other")).toEqual([]);
  });

  it("blocks an empty stream_type and stream_name", () => {
    const m = issuesByPath(validScheduled({ stream_type: "", stream_name: "" }));
    expect(m["stream_type"]).toContain(STREAM_TYPE_REQUIRED_MESSAGE);
    expect(m["stream_name"]).toContain(STREAM_NAME_REQUIRED_MESSAGE);
  });

  // ── Feature 5: SLO alerts have no stream (§6b.6) ──────────────────────────
  //
  // An SLO alert runs no query, so there is no stream to name. The backend
  // skips its schema lookup for this family; requiring a stream here would
  // make every SLO alert unsavable from the form.
  // INVERTED, not deleted: SLO alerts are authored on the SLO page now, so
  // this form's exemption is gone. Keeping the test in its inverted form is
  // what stops the exemption being quietly reintroduced, which would re-open
  // generic-form SLO authoring.
  it("gives a slo query_condition no stream exemption", () => {
    const m = issuesByPath(
      validScheduled({
        stream_name: "",
        query_condition: {
          type: "slo",
          conditions: { groupId: "g", label: "and", items: [] },
          sql: "",
          promql: "",
          slo_condition: {
            slo_id: "slo1",
            kind: "burn_rate",
            operator: ">",
            critical: 14.4,
            long_window_secs: 3600,
            short_window_secs: 300,
          },
        },
      }),
    );
    expect(m["stream_name"]).toContain(STREAM_NAME_REQUIRED_MESSAGE);
  });

  it("still requires a stream for every other query type", () => {
    const m = issuesByPath(validScheduled({ stream_name: "" }));
    expect(m["stream_name"]).toContain(STREAM_NAME_REQUIRED_MESSAGE);
  });

  // ── AlertSettings (reused) ──────────────────────────────────────────────────
  it("accepts an alert with no destination", () => {
    const m = issuesByPath(validScheduled({ destinations: [] }));
    expect(m["destinations"]).toBeUndefined();
  });

  it("requires period ≥ 1 for scheduled alerts", () => {
    const base = validScheduled();
    base.trigger_condition.period = 0;
    const m = issuesByPath(base);
    expect(m["trigger_condition.period"]?.length).toBeGreaterThan(0);
  });

  it("does NOT enforce period ≥ 1 for realtime alerts", () => {
    const base = validScheduled({
      is_real_time: "true",
      _meta: defaultAddAlertMeta({ isRealTime: "true" }),
    });
    base.trigger_condition.period = 0;
    const m = issuesByPath(base);
    expect(m["trigger_condition.period"]).toBeUndefined();
  });

  // ── QueryConfig (reused) ────────────────────────────────────────────────────
  it("requires a whole-number threshold for scheduled alerts, 0 included", () => {
    const base = validScheduled();
    base.trigger_condition.threshold = 0;
    expect(issuesByPath(base)["trigger_condition.threshold"]).toBeUndefined();
    base.trigger_condition.threshold = "";
    expect(issuesByPath(base)["trigger_condition.threshold"]?.length).toBeGreaterThan(0);
  });

  it("restores promql operator + value requiredness in promql mode (§4)", () => {
    const base = validScheduled({
      _meta: defaultAddAlertMeta({ tab: "promql" }),
    });
    base.query_condition.type = "promql";
    base.query_condition.promql_condition = { operator: "", value: "" };
    const m = issuesByPath(base);
    expect(m["query_condition.promql_condition.operator"]?.length).toBeGreaterThan(0);
    expect(m["query_condition.promql_condition.value"]?.length).toBeGreaterThan(0);
  });

  it("promql value is zero-safe (0 passes)", () => {
    const base = validScheduled({
      _meta: defaultAddAlertMeta({ tab: "promql" }),
    });
    base.query_condition.type = "promql";
    base.query_condition.promql_condition = { operator: ">=", value: 0 };
    const m = issuesByPath(base);
    expect(m["query_condition.promql_condition.value"]).toBeUndefined();
  });

  it("blocks a partially-filled condition row (custom mode)", () => {
    const base = validScheduled();
    base.query_condition.conditions = {
      filterType: "group",
      logicalOperator: "AND",
      groupId: "",
      conditions: [
        {
          filterType: "condition",
          column: "",
          operator: "=",
          value: "",
          logicalOperator: "AND",
        },
      ],
    };
    const m = issuesByPath(base);
    expect(m["query_condition.conditions.conditions.0.column"]?.length).toBeGreaterThan(0);
  });

  // ── Anomaly branch: near-pass-through — `name` ONLY ─────────────────────────
  // The detection-config fields live on AnomalyDetectionConfig's own form, so
  // this schema still ignores stream/query/settings in anomaly mode. `name` is
  // the exception: it is the one topbar field this form holds, and its blank
  // rule is re-homed here from saveAnomalyDetection's toast so the field can
  // actually highlight.
  it("does NOT validate stream/query/settings in anomaly mode", () => {
    const base = validScheduled({
      name: "my_anomaly",
      stream_type: "",
      stream_name: "",
      destinations: [],
      is_real_time: "anomaly",
    });
    expect(addAlertSchema.safeParse(base).success).toBe(true);
  });

  it("requires name in anomaly mode", () => {
    const base = validScheduled({
      name: "",
      stream_type: "",
      stream_name: "",
      destinations: [],
      is_real_time: "anomaly",
    });
    const m = issuesByPath(base);
    expect(m["name"]).toEqual(["Anomaly name is required."]);
    // Still the ONLY issue — nothing else tightened alongside it.
    expect(Object.keys(m)).toEqual(["name"]);
  });

  it("does NOT apply the alert special-chars rule to an anomaly name", () => {
    const base = validScheduled({
      name: "has space:and#chars",
      is_real_time: "anomaly",
    });
    expect(addAlertSchema.safeParse(base).success).toBe(true);
  });
});

// Mirrors `normalize_runbook_url` in src/config/src/meta/alerts/alert.rs, case for case.
describe("runbook URL", () => {
  it.each([
    ["", null],
    ["   ", null],
    [null, null],
    ["https://wiki.example.com/runbooks/checkout", null],
    ["http://wiki.example.com/runbooks/checkout", null],
    ["HTTPS://wiki.example.com/x", null],
    ["  https://wiki.example.com/x  ", null],
    ["https://wiki.example.com/x?step=2#rollback", null],
    ["wiki/runbooks/checkout", "alerts.validation.runbookUrlScheme"],
    ["file:///etc/passwd", "alerts.validation.runbookUrlScheme"],
    ["javascript://alert(1)", "alerts.validation.runbookUrlScheme"],
    ["ftp://files.example.com/rb", "alerts.validation.runbookUrlScheme"],
    ["https://", "alerts.validation.runbookUrlHost"],
    ["https:///runbooks", "alerts.validation.runbookUrlHost"],
    ["https://wiki.example.com/run book", "alerts.validation.runbookUrlWhitespace"],
    ["https://wiki.example.com/run\u00a0book", "alerts.validation.runbookUrlWhitespace"],
    [`https://x/${"a".repeat(3000)}`, "alerts.validation.runbookUrlTooLong"],
  ])("%j", (value, key) => {
    expect(runbookUrlError(value, t)).toBe(key ? t(key) : null);
  });

  it("trims the way the server does, including a no-break space", () => {
    expect(trimRunbookUrl("\u00a0 https://wiki.example.com/x \u2003")).toBe(
      "https://wiki.example.com/x",
    );
  });

  it("refuses the save at the field, and accepts a blank one", () => {
    expect(issuesByPath(validScheduled({ runbook_url: "wiki/runbooks" })).runbook_url).toEqual([
      t("alerts.validation.runbookUrlScheme"),
    ]);
    expect(issuesByPath(validScheduled({ runbook_url: "" })).runbook_url).toBeUndefined();
  });
});
