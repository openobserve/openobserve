// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import {
  ALERT_SETTING_TIERS,
  advancedGroupOf,
  alertTierContext,
  isAdvancedHome,
  isTierVisible,
  OPTIONAL_NOTIFY_ITEMS,
  sectionTierView,
  tierApplies,
  tierAvailable,
  tierIsSet,
  type AlertSettingId,
  type AlertTierContext,
  type AlertTierState,
  type AlertTierValues,
} from "./alertSettingTiers";
import type { AlertSectionId } from "./alertFormSections";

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

describe("sectionTierView: the More options line per mockup screen", () => {
  it.each<[string, AlertSectionId, Partial<AlertTierContext>, AlertSettingId[]]>([
    [
      "A2 filters, total events too",
      "condition",
      {},
      ["holdFor", "groupBy", "cooldown", "keepFiring"],
    ],
    ["B0/B1 SQL", "condition", { shape: "sql" }, ["holdFor", "cooldown", "keepFiring"]],
    ["DRY-C2 PromQL", "condition", { shape: "promql" }, ["holdFor", "cooldown", "keepFiring"]],
    [
      "A3 notify: recovery after the toggles, so its inserted destination row moves none of them",
      "notify",
      ALL_ON,
      ["recovery", "warningDestinations", "createsIncident"],
    ],
    ["E1 anomaly", "condition", { kind: "anomaly", shape: "anomaly" }, []],
    [
      "E1b anomaly notify",
      "notify",
      { kind: "anomaly", shape: "anomaly", ...ALL_ON },
      ["anomalyRecordOnly"],
    ],
    [
      "E2 composite",
      "condition",
      { kind: "composite", shape: "composite" },
      ["cooldown", "compositeWarningCounts", "compositeStalePolicy", "holdFor"],
    ],
    ["real-time condition", "condition", { kind: "realtime" }, ["cooldown"]],
  ])("%s", (_name, section, over, expected) => {
    expect(sectionTierView(section, state(ctx(over))).more.map((d) => d.id)).toEqual(expected);
  });

  it("composite warning and stale rows live in the condition section, not on the Advanced tab", () => {
    for (const id of ["compositeWarningCounts", "compositeStalePolicy"] as const) {
      const def = ALERT_SETTING_TIERS.find((d) => d.id === id)!;
      expect(def.section).toBe("condition");
      expect(isAdvancedHome(def)).toBe(false);
      expect(advancedGroupOf(id)).toBeUndefined();
      const c = ctx({ kind: "composite", shape: "composite" });
      expect(isTierVisible(id, state(c))).toBe(false);
      expect(isTierVisible(id, state(c, { isSet: (x) => x === id }))).toBe(true);
    }
  });

  it("lists every unset setting on the line, never cutting it (Review Focus 4)", () => {
    expect(sectionTierView("notify", state(ctx(ALL_ON))).more).toHaveLength(3);
  });
});

describe("tier rules", () => {
  it("a set or revealed setting shows and leaves its link and the line", () => {
    for (const over of [
      { isSet: (id: AlertSettingId) => id === "holdFor" },
      { revealed: new Set<AlertSettingId>(["holdFor", "warning"]) },
    ]) {
      const s = state(ctx(), over);
      const view = sectionTierView("condition", s);
      expect(view.more.map((d) => d.id)).not.toContain("holdFor");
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
  ])("%s leaves the line while the setting that replaces its row is set", (id, over, values) => {
    const c = ctx(over);
    expect(tierApplies(id, c, { form: {}, anomaly: values.anomaly && {} })).toBe(true);
    expect(tierApplies(id, c, values)).toBe(false);
  });

  it("lists groupBy only once a stream gives the builder a query", () => {
    expect(tierAvailable("groupBy", ctx({ generatedSql: false }))).toBe(false);
  });

  it("every smart setting has a name for the More options line", () => {
    for (const d of ALERT_SETTING_TIERS.filter((x) => x.tier === "smart")) {
      expect(d.nameKey).toMatch(/^alerts\.tiers\.names\./);
    }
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
