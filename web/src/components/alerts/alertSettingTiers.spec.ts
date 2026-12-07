// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import {
  ALERT_SETTING_TIERS,
  alertTierContext,
  isTierVisible,
  OPTIONAL_NOTIFY_ITEMS,
  sectionPlacementOrder,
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
  showAll: false,
  expanded: () => false,
  ...over,
});

const ALL_ON = { incidentsEnabled: true, oncallEnabled: true, suppressRepeatsEnabled: true };
const SECTIONS: AlertSectionId[] = ["watch", "condition", "notify"];

describe("sectionTierView: the More options line per mockup screen", () => {
  it.each<[string, AlertSectionId, Partial<AlertTierContext>, AlertSettingId[]]>([
    ["A2 filters, total events too", "condition", {}, ["holdFor", "generatedSql"]],
    ["B0/B1 SQL", "condition", { shape: "sql" }, ["holdFor", "compareWithPast", "vrl"]],
    ["DRY-C2 PromQL", "condition", { shape: "promql" }, ["holdFor", "ruleExpression"]],
    [
      "A3 notify: recovery after the toggles, so its inserted destination row moves none of them",
      "notify",
      ALL_ON,
      ["keepFiring", "suppressRepeats", "recovery", "oncall", "tags", "priority"],
    ],
    [
      "E1 anomaly",
      "condition",
      { kind: "anomaly", shape: "anomaly" },
      ["anomalyWindow", "anomalySqlPreview"],
    ],
    [
      "E1b anomaly notify",
      "notify",
      { kind: "anomaly", shape: "anomaly", ...ALL_ON },
      ["anomalyRecordOnly", "anomalyTags", "anomalyPriority"],
    ],
    [
      "E2 composite",
      "condition",
      { kind: "composite", shape: "composite" },
      ["compositeWarningCounts", "compositeStalePolicy", "holdFor"],
    ],
    ["real-time condition", "condition", { kind: "realtime" }, ["generatedSql"]],
  ])("%s", (_name, section, over, expected) => {
    expect(sectionTierView(section, state(ctx(over))).more.map((d) => d.id)).toEqual(expected);
  });

  it("lists every unset setting on the line, never cutting it (Review Focus 4)", () => {
    expect(sectionTierView("notify", state(ctx(ALL_ON))).more).toHaveLength(6);
  });
});

describe("tier rules", () => {
  it("offers Show generated SQL only for Filters", () => {
    for (const shape of ["sql", "promql", "anomaly", "composite"] as const) {
      expect(tierAvailable("generatedSql", ctx({ shape }))).toBe(false);
    }
    expect(tierAvailable("generatedSql", ctx())).toBe(true);
  });

  it("with Show all, no section has links and every available setting shows", () => {
    for (const over of [
      {},
      { shape: "sql" as const },
      { kind: "anomaly" as const, shape: "anomaly" as const },
    ]) {
      const c = ctx({ ...over, ...ALL_ON });
      const s = state(c, { showAll: true });
      for (const section of SECTIONS) {
        expect(sectionTierView(section, s)).toEqual({ addLinks: [], more: [], expanded: true });
      }
      for (const d of ALERT_SETTING_TIERS.filter((x) => tierAvailable(x.id, c))) {
        expect(isTierVisible(d.id, s)).toBe(true);
      }
    }
  });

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

  it("an expanded section shows its rare settings but keeps its + links", () => {
    const s = state(ctx(), { expanded: (section) => section === "condition" });
    expect(isTierVisible("holdFor", s)).toBe(true);
    expect(isTierVisible("warning", s)).toBe(false);
    expect(sectionTierView("condition", s).addLinks.map((d) => d.id)).toContain("warning");
  });

  it.each<[AlertSettingId, Partial<AlertTierContext>, AlertTierValues]>([
    [
      "ruleExpression",
      { shape: "promql" },
      { form: { _ui: { forecast: { U: "up" } } }, anomaly: null },
    ],
    [
      "anomalySqlPreview",
      { kind: "anomaly", shape: "anomaly" },
      { form: {}, anomaly: { query_mode: "custom_sql" } },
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

  it.each<AlertSettingId>(["generatedSql", "groupBy"])(
    "lists %s only once a stream gives the builder a query",
    (id) => {
      expect(tierAvailable(id, ctx({ generatedSql: false }))).toBe(false);
    },
  );

  it.each<[string, Partial<AlertTierContext>, AlertSectionId]>([
    ["filters", {}, "condition"],
    ["composite", { kind: "composite", shape: "composite" }, "condition"],
    ["notify", ALL_ON, "notify"],
  ])(
    "rows brought below the %s line take the More options order, then the + rows",
    (_n, over, section) => {
      const s = state(ctx({ ...over, ...ALL_ON }));
      const more = sectionTierView(section, s).more.map((d) => d.id);
      const order = sectionPlacementOrder(section, s);
      expect(order.slice(0, more.length)).toEqual(more);
      expect(
        order
          .slice(more.length)
          .every((id) => ALERT_SETTING_TIERS.find((d) => d.id === id)?.tier === "add"),
      ).toBe(true);
    },
  );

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
    ["cron", v({ trigger_condition: { frequency_type: "cron" } }), true],
    ["cron", v({ trigger_condition: { frequency_type: "minutes" } }), false],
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
