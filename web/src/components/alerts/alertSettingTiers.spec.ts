// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import {
  ALERT_SETTING_TIERS,
  alertTierContext,
  isAdvancedHome,
  isTierVisible,
  OPTIONAL_NOTIFY_ITEMS,
  tierApplies,
  tierAvailable,
  tierIsSet,
  type AlertSettingId,
  type AlertTierContext,
  type AlertTierState,
  type AlertTierValues,
} from "./alertSettingTiers";

const ctx = (over: Partial<AlertTierContext> = {}): AlertTierContext => ({
  kind: "scheduled",
  shape: "filters",
  incidentsEnabled: false,
  oncallEnabled: false,
  suppressRepeatsEnabled: false,
  ...over,
});

const state = (c: AlertTierContext, over: Partial<AlertTierState> = {}): AlertTierState => ({
  available: (id) => tierAvailable(id, c),
  isSet: () => false,
  revealed: new Set<AlertSettingId>(),
  expanded: () => false,
  ...over,
});

const ALL_ON = { incidentsEnabled: true, oncallEnabled: true, suppressRepeatsEnabled: true };

describe("tier rules", () => {
  it("composite warning and stale rows live in the condition section, not on the Advanced tab", () => {
    for (const id of ["compositeWarningCounts", "compositeStalePolicy"] as const) {
      const def = ALERT_SETTING_TIERS.find((d) => d.id === id)!;
      expect(def.section).toBe("condition");
      expect(isAdvancedHome(def)).toBe(false);
      const c = ctx({ kind: "composite", shape: "composite" });
      expect(isTierVisible(id, state(c))).toBe(false);
      expect(isTierVisible(id, state(c, { isSet: (x) => x === id }))).toBe(true);
    }
  });

  it("a composite offers no on-call team and no row text, which it cannot store", () => {
    const c = ctx({ kind: "composite", shape: "composite", ...ALL_ON });
    expect(tierAvailable("oncall", c)).toBe(false);
    expect(tierAvailable("rowTemplate", c)).toBe(false);
    expect(tierAvailable("oncall", ctx(ALL_ON))).toBe(true);
    expect(tierAvailable("rowTemplate", ctx(ALL_ON))).toBe(true);
  });

  it("a real-time alert offers no Create incident", () => {
    expect(tierAvailable("createsIncident", ctx({ kind: "realtime", ...ALL_ON }))).toBe(false);
    expect(tierAvailable("createsIncident", ctx(ALL_ON))).toBe(true);
  });

  it("a built-in detection offers no recovery message", () => {
    expect(tierAvailable("recovery", ctx({ builtInDetection: true }))).toBe(false);
    expect(tierAvailable("recovery", ctx())).toBe(true);
  });

  it("a set or revealed setting shows", () => {
    for (const over of [
      { isSet: (id: AlertSettingId) => id === "holdFor" },
      { revealed: new Set<AlertSettingId>(["holdFor", "warning"]) },
    ]) {
      const s = state(ctx(), over);
      expect(isTierVisible("holdFor", s)).toBe(true);
    }
    expect(isTierVisible("holdFor", state(ctx()))).toBe(false);
  });

  it("an expanded section shows its rare settings, not its inline + settings", () => {
    const s = state(ctx(), { expanded: (section) => section === "condition" });
    expect(isTierVisible("holdFor", s)).toBe(true);
    expect(isTierVisible("warning", s)).toBe(false);
  });

  it.each<[AlertSettingId, Partial<AlertTierContext>, AlertTierValues]>([
    [
      "ruleExpression",
      { shape: "promql" },
      { form: { _ui: { forecast: { U: "up" } } }, anomaly: null },
    ],
    [
      "anomalyTemplate",
      { kind: "anomaly", shape: "anomaly" },
      { form: {}, anomaly: { alert_enabled: false } },
    ],
  ])("%s does not apply while the setting that replaces its row is set", (id, over, values) => {
    const c = ctx(over);
    expect(tierApplies(id, c, { form: {}, anomaly: values.anomaly && {} })).toBe(true);
    expect(tierApplies(id, c, values)).toBe(false);
  });
});

describe("alertTierContext", () => {
  it.each<[string, string | undefined, Pick<AlertTierContext, "kind" | "shape">]>([
    ["false", "custom", { kind: "scheduled", shape: "filters" }],
    ["false", "sql", { kind: "scheduled", shape: "sql" }],
    ["false", "promql", { kind: "scheduled", shape: "promql" }],
    ["true", "sql", { kind: "realtime", shape: "filters" }],
    ["anomaly", undefined, { kind: "anomaly", shape: "anomaly" }],
    ["composite", "custom", { kind: "composite", shape: "composite" }],
  ])("is_real_time %s, type %s", (isRealTime, queryType, expected) => {
    expect(alertTierContext({ isRealTime, queryType, ...ALL_ON })).toMatchObject(expected);
  });
});

describe("tierIsSet", () => {
  const v = (form: AlertTierValues["form"], anomaly: AlertTierValues["anomaly"] = null) => ({
    form,
    anomaly,
  });
  it.each<[AlertSettingId, AlertTierValues, boolean]>([
    ["holdFor", v({ pending_period_sec: 600 }), true],
    ["variables", v({ context_attributes: [{ key: "library_id", value: "k8s/oom" }] }), false],
    ["variables", v({ context_attributes: [{ key: "team", value: "infra" }] }), true],
    ["holdFor", v({ pending_period_sec: 0 }), false],
    ["keepFiring", v({ keep_firing_for: 45 }), true],
    ["cooldown", v({ trigger_condition: { silence: 30 } }), true],
    ["cooldown", v({ trigger_condition: { silence: 10 } }), false],
    ["vrl", v({ query_condition: { vrl_function: "LiAuCg==" } }), true],
    ["anomalyRecordOnly", v({}, { alert_enabled: false }), true],
    ["anomalyRecordOnly", v({}, null), false],
    ["anomalyWindow", v({}, { alert_window_buckets: 1, alert_window_fire_pct: 100 }), false],
    ["anomalyWindow", v({}, { alert_window_buckets: 3, alert_window_fire_pct: 100 }), true],
    [
      "compositeStalePolicy",
      v({ composite_condition: { stale_child_policy: "treat_as_false" } }),
      true,
    ],
    [
      "compositeStalePolicy",
      v({ composite_condition: { stale_child_policy: "use_last_state" } }),
      false,
    ],
  ])("%s %#", (id, values, expected) => {
    expect(tierIsSet(id, values)).toBe(expected);
  });
});

describe("warningDestinations: per-level routing in Who to tell's Optional Settings", () => {
  const values = (warning_destinations: unknown[]): AlertTierValues => ({
    form: { warning_destinations },
    anomaly: null,
  });

  it("applies to scheduled alerts only, the kind that fires at warning level", () => {
    expect(tierAvailable("warningDestinations", ctx())).toBe(true);
    for (const kind of ["realtime", "composite", "anomaly"] as const) {
      expect(tierAvailable("warningDestinations", ctx({ kind })), kind).toBe(false);
    }
    expect(OPTIONAL_NOTIFY_ITEMS).toContain("warningDestinations");
  });

  it("is set once a warning destination is picked, so an edited alert shows the row", () => {
    expect(tierIsSet("warningDestinations", values([]))).toBe(false);
    expect(tierIsSet("warningDestinations", values(["team-slack"]))).toBe(true);
    const c = ctx();
    const isSet = (id: AlertSettingId) => tierIsSet(id, values(["team-slack"]));
    expect(isTierVisible("warningDestinations", state(c, { isSet }))).toBe(true);
    expect(isTierVisible("warningDestinations", state(c))).toBe(false);
  });
});
