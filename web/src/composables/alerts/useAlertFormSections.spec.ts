// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach } from "vitest";
import { ref } from "vue";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { useAlertFormSections, type FieldMetaMap } from "./useAlertFormSections";
import {
  AGGREGATION_ENABLED_FIELD,
  sectionOfField,
  type AlertSectionId,
} from "@/components/alerts/alertFormSections";
import config from "@/aws-exports";

const t = i18n.global.t as unknown as TranslateFn;

const scheduled = (over: Record<string, unknown> = {}) => ({
  name: "",
  stream_name: "",
  is_real_time: "false",
  destinations: [],
  workflows: [],
  query_condition: { type: "custom", aggregation: null },
  trigger_condition: { operator: ">=", threshold: 3, frequency: 10, frequency_type: "minutes" },
  ...over,
});

const DESTINATIONS = [
  { name: "O2K8SAlerts", type: "http", destination_type_name: "slack" },
  { name: "StandardAlert", type: "http" },
  { name: "oncall-mail", type: "email" },
];

const setup = (
  formData: Record<string, unknown>,
  meta: FieldMetaMap = {},
  extra: {
    anomaly?: Record<string, unknown>;
    aggregation?: boolean;
    queryFailed?: boolean;
    errors?: Partial<Record<AlertSectionId, number>>;
  } = {},
) =>
  useAlertFormSections({
    fieldMeta: ref(meta),
    formData: ref(formData),
    destinationObjects: ref(DESTINATIONS),
    anomalyConfig: ref(extra.anomaly ?? {}),
    isAggregationEnabled: ref(extra.aggregation ?? false),
    queryFailed: ref(extra.queryFailed ?? false),
    extraErrors: ref(extra.errors ?? {}),
    t,
  });

const every = (minutes: number, over: Record<string, unknown> = {}) => ({
  operator: ">=",
  threshold: 1,
  period: minutes,
  frequency: minutes,
  frequency_type: "minutes",
  silence: 30,
  ...over,
});

describe("useAlertFormSections", () => {
  it("counts a problem the save found outside the form against its section", () => {
    const { errorCounts } = setup(scheduled(), {}, { errors: { notify: 1 } });
    expect(errorCounts.value).toEqual({ watch: 0, condition: 0, notify: 1 });
  });

  it("counts invalid fields per section from the form's field meta, but not the header's name", () => {
    const { errorCounts } = setup(scheduled(), {
      name: { errors: ["Required"] },
      "trigger_condition.period": { errors: ["Required"] },
      "trigger_condition.silence": { errors: ["Required"] },
      destinations: { errors: ["Required"] },
      "trigger_condition.threshold": { errors: [] },
    });
    expect(errorCounts.value).toEqual({ watch: 1, condition: 1, notify: 1 });
  });

  const perService = {
    type: "custom",
    aggregation: { function: "count", group_by: ["svc"], multi_alert: true, having: {} },
  };
  it.each([
    [
      "a grouped count with a destination",
      scheduled({
        destinations: ["O2K8SAlerts"],
        logGroupBy: ["svc"],
        query_condition: perService,
        trigger_condition: every(5),
      }),
      { targets: "O2K8SAlerts (Slack webhook)", every: "5 min", repeat: "30 min", group: "svc" },
    ],
    [
      "waits that are no whole hour or day, with repeats off",
      scheduled({ trigger_condition: every(90), suppress_repeats: true }),
      { targets: null, every: "90 min", repeat: null, group: null },
    ],
    [
      "one alert telling no one",
      scheduled({ trigger_condition: every(10) }),
      { targets: null, every: "10 min", repeat: "30 min", group: null },
    ],
    [
      "a real-time alert repeating on every event",
      {
        ...scheduled({ destinations: ["x"] }),
        is_real_time: "true",
        trigger_condition: every(1, { silence: 0 }),
      },
      { targets: "x", every: null, repeat: null, group: null },
    ],
  ])("states the defaults a starter saves with: %s", (_, form, want) => {
    const { defaults } = setup(form, {}, { aggregation: true });
    expect(defaults.value).toMatchObject(want);
  });

  it("names an anomaly's destinations only while its alerting is on", () => {
    const form = scheduled({ is_real_time: "anomaly" });
    const anomaly = { alert_enabled: true, alert_destination_ids: ["O2K8SAlerts"] };
    expect(setup(form, {}, { anomaly }).defaults.value.targets).toBe("O2K8SAlerts (Slack webhook)");
    const off = { ...anomaly, alert_enabled: false };
    expect(setup(form, {}, { anomaly: off }).defaults.value.targets).toBeNull();
  });

  it("lists three targets by name and counts the rest, workflows included", () => {
    const { defaults } = setup(
      scheduled({
        destinations: ["O2K8SAlerts", "StandardAlert", "oncall-mail", "unknown-hook"],
        workflows: ["triage"],
      }),
    );
    expect(defaults.value.targets).toBe(
      "O2K8SAlerts (Slack webhook), StandardAlert (Webhook), oncall-mail (Email), and 2 more",
    );
  });

  describe("on-call delivery", () => {
    const { isEnterprise, isCloud } = config;
    afterEach(() => {
      config.isEnterprise = isEnterprise;
      config.isCloud = isCloud;
    });

    it.each([
      ["names an on-call team where on-call exists", "true", "team-1 (On-Call Team)"],
      ["ignores an on-call team where on-call does not exist", "false", null],
    ])("%s", (_, enterprise, targets) => {
      config.isEnterprise = enterprise;
      config.isCloud = "false";
      const { defaults } = setup(scheduled({ oncall_team: "team-1" }));
      expect(defaults.value.targets).toBe(targets);
    });
  });

  describe("groupedCondition", () => {
    const overGroups = (aggregation: Record<string, unknown> = {}, over = {}) =>
      scheduled({
        stream_type: "logs",
        logGroupBy: ["service_name"],
        query_condition: {
          type: "custom",
          aggregation: {
            function: "count",
            group_by: [],
            multi_alert: false,
            having: { column: "", operator: ">", value: 50 },
            ...aggregation,
          },
        },
        trigger_condition: every(5),
        ...over,
      });
    const grouped = (form: Record<string, unknown>, extra = {}) =>
      setup(form, {}, { aggregation: true, ...extra }).groupedCondition.value;
    const sentence = (form: Record<string, unknown>) => {
      const line = grouped(form)!;
      const parts = Object.fromEntries(Object.entries(line.parts).map(([k, p]) => [k, p.text]));
      return t(line.keypath, parts, line.plural);
    };

    it("reads one alert over groups of events, with the user's values strong", () => {
      expect(sentence(overGroups())).toBe(
        "Fires when at least 1 service_name group has more than 50 events in the last 5 minutes.",
      );
      const strong = Object.entries(grouped(overGroups())!.parts).filter(([, p]) => p.strong);
      expect(strong.map(([name]) => name).sort()).toEqual(["condition", "count", "groups"]);
    });

    it("reads a default operator as at least, and a count of the group field as events", () => {
      const form = overGroups({ having: { column: "service_name", operator: ">=", value: 50 } });
      expect(sentence(form)).toBe(
        "Fires when at least 1 service_name group has 50 or more events in the last 5 minutes.",
      );
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
      ["one alert per group", overGroups({ multi_alert: true })],
      ["a measure", overGroups({ function: "avg", having: { column: "ms", value: 1 } })],
      ["no group", overGroups({}, { logGroupBy: [] })],
      ["no threshold yet", overGroups({ having: { column: "", operator: ">", value: "" } })],
      ["a real-time alert", overGroups({}, { is_real_time: "true" })],
      ["SQL", overGroups({}, { query_condition: { type: "sql", sql: "SELECT 1" } })],
      ["the measure switched off", overGroups(), { aggregation: false }],
      ["a query that fails", overGroups(), { queryFailed: true }],
    ])("says nothing for %s", (_, form, extra) => {
      expect(grouped(form, extra)).toBeNull();
    });
  });
});

describe("sectionOfField", () => {
  it("maps form paths to the section that shows them", () => {
    expect(sectionOfField("stream_name")).toBe("watch");
    expect(sectionOfField("query_condition.conditions.conditions[0].value")).toBe("watch");
    expect(sectionOfField("is_real_time")).toBe("watch");
    expect(sectionOfField("children")).toBe("watch");
    expect(sectionOfField("query_condition.aggregation.having.value")).toBe("watch");
    expect(sectionOfField("query_condition.promql_warning_value")).toBe("condition");
    expect(sectionOfField("trigger_condition.threshold")).toBe("watch");
    expect(sectionOfField("trigger_condition.period")).toBe("watch");
    expect(sectionOfField("trigger_condition.warning_threshold")).toBe("condition");
    expect(sectionOfField("pending_period_sec")).toBe("condition");
    expect(sectionOfField("destinations")).toBe("notify");
    expect(sectionOfField(AGGREGATION_ENABLED_FIELD)).toBe("watch");
    expect(sectionOfField("trigger_condition.frequency")).toBe("condition");
    expect(sectionOfField("name")).toBe("notify");
    expect(sectionOfField("row_template_type")).toBe("notify");
    expect(sectionOfField("trigger_condition.silence")).toBe("condition");
    expect(sectionOfField("_ui.autoresolve.goal")).toBe("autoresolve");
  });
  it("lists How should we fix it? last, and only where AutoResolve is enabled", () => {
    const input = {
      fieldMeta: ref({}),
      formData: ref(scheduled({ name: "errors", stream_name: "default", destinations: ["d"] })),
      anomalyConfig: ref({}),
      isAnomalyMode: ref(false),
      isAggregationEnabled: ref(false),
      isEditing: ref(false),
      t,
    };
    const off = useAlertFormSections(input);
    const on = useAlertFormSections({
      ...input,
      autoResolve: ref(t("alerts.sections.autoresolve.none")),
    });

    expect(off.items.value.map((item) => item.id)).toEqual(["watch", "condition", "notify"]);
    expect(on.sections.value.map((section) => section.id)).toEqual([
      "watch",
      "condition",
      "notify",
      "autoresolve",
    ]);
    // It is optional, so it never reads as missing, as an error or as done.
    expect(byId(on.items.value, "autoresolve")).toMatchObject({
      title: "How to fix it",
      summary: "No AutoResolve",
      state: "none",
    });
  });
});
