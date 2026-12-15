// Copyright 2026 OpenObserve Inc.

import { afterAll, beforeAll, describe, it, expect } from "vitest";
import type { RouteRecordRaw } from "vue-router";
import config from "@/aws-exports";
import useRoutes from "@/composables/shared/router";
import i18n from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import { groupNavLinks, NAV_GROUPS, NAV_SUBNAV, GATE_PREDICATES } from "./navGroups";
import type { NavGateContext } from "./ONavbar.types";
import type { NavItem, RailEntry } from "./ONavbar.types";
import { visibleNavChildren } from "./navVisibility";

const link = (name: string, extra: Partial<NavItem> = {}): NavItem => ({
  title: name,
  icon: "x",
  link: `/${name}`,
  name,
  ...extra,
});

function keysOf(entries: RailEntry[]): string[] {
  return entries.map((e) => (e.type === "group" ? `group:${e.key}` : `${e.type}:${e.item.name}`));
}

/**
 * On-call is the only `gate`d member of the Reliability group, and it is gated
 * on a backend flag rather than on a rail item. Every assertion about that
 * group therefore has to say which side of the flag it is describing —
 * `oncallOff` is the OSS / feature-disabled shape, `oncallOn` the enterprise one.
 */
const oncallOff = (gate: string) => gate !== "oncall";
const oncallOn = () => true;
// OSS serves none of on-call, alert calibration and AutoResolve, which are enterprise-gated.
const ossGates = (gate: string) => !["oncall", "alertCalibration", "autoresolve"].includes(gate);

/**
 * `keysOf` minus the Infra tile. Infra is `standalone` — it absorbs nothing and
 * so is emitted on EVERY rail, including the deliberately tiny fixtures below
 * that exist to pin one other group's placement. Those assertions are about
 * where Data/Reliability/Experience land relative to each other, and threading
 * a constant "linkGroup:infra" through all of them would obscure that. Infra's
 * own placement is asserted directly in its dedicated tests.
 */
function keysWithoutInfra(entries: RailEntry[]): string[] {
  return keysOf(entries).filter((k) => k !== "linkGroup:infra");
}

// Data now renders as a link+subnav group (clicking navigates to /streams).
const dataGroup = (entries: RailEntry[]) =>
  entries.find(
    (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
      e.type === "linkGroup" && e.item.name === "data",
  );

const settingsGroup = (entries: RailEntry[]) =>
  entries.find(
    (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
      e.type === "linkGroup" && e.item.name === "settings",
  );

// Infra is standalone — it absorbs nothing, so it appears on every rail rather
// than only when one of its members is present.
const infraGroup = (entries: RailEntry[]) =>
  entries.find(
    (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
      e.type === "linkGroup" && e.item.name === "infra",
  );

describe("NAV_GROUPS against the real route table", () => {
  const saved = { isCloud: config.isCloud, isEnterprise: config.isEnterprise };
  const routeFeatures = new Map<unknown, unknown>();

  // vue-router merges a parent's meta into its children, so a tag on the parent locks the child.
  const collect = (routes: RouteRecordRaw[], inherited?: unknown) => {
    for (const route of routes) {
      const feature = route.meta?.licenseFeature ?? inherited;
      routeFeatures.set(route.name, feature);
      collect(route.children ?? [], feature);
    }
  };

  beforeAll(() => {
    // On-call needs an enterprise build and Reports a non-cloud one; these two values register every flyout child.
    Object.assign(config, { isCloud: "false", isEnterprise: "true" });
    const { parentRoutes, homeChildRoutes } = useRoutes();
    collect([...parentRoutes, ...homeChildRoutes]);
  });

  afterAll(() => {
    Object.assign(config, saved);
  });

  it.each(NAV_GROUPS.flatMap((g) => g.children).map((c) => [c.name, c.feature]))(
    "flyout child %s carries the license feature of its route",
    (name, feature) => {
      expect(routeFeatures.has(name)).toBe(true);
      expect(feature).toBe(routeFeatures.get(name));
    },
  );
});

describe("groupNavLinks", () => {
  it("preserves the input (main-branch) order", () => {
    const input = [
      link("home"),
      link("logs"),
      link("metrics"),
      link("traces"),
      link("rum"),
      link("productAnalytics"),
      link("dashboards"),
      link("alertList"),
      link("iam"),
      link("settings"),
    ];
    // Output mirrors the input order exactly (no reordering). rum and
    // productAnalytics fold into the Experience tile in rum's slot, alertList
    // into Reliability in its own, and traces keeps its slot with its NAV_SUBNAV
    // flyout. Infra is the one INSERTION: it absorbs nothing, so it adds a tile
    // rather than replacing one, anchored directly after Reliability.
    expect(keysOf(groupNavLinks(input))).toEqual([
      "link:home",
      "link:logs",
      "link:metrics",
      "linkGroup:traces",
      "linkGroup:experience",
      "link:dashboards",
      "linkGroup:reliability",
      "linkGroup:infra",
      "linkGroup:settings",
    ]);
  });

  it("renders nothing for an empty input, even though Infra is standalone", () => {
    // Regression: MainLayout holds `linksList` at `[]` until `menuReady`
    // (config load settles), specifically so the rail doesn't pop tiles in.
    // Infra's children carry no `requires`, so without an explicit empty-input
    // guard it would still qualify as active and render alone on refresh,
    // ahead of every other tile, until the real list arrived a beat later.
    expect(groupNavLinks([])).toEqual([]);
  });

  it("routes every Traces flyout item through the canonical query tab", () => {
    expect(NAV_SUBNAV.traces).toEqual([
      expect.objectContaining({ name: "traces", tab: "spans", defaultForRoute: true }),
      expect.objectContaining({ name: "traces", tab: "traces" }),
      expect.objectContaining({ name: "traces", tab: "service-graph", gate: "enterprise" }),
      expect.objectContaining({ name: "traces", tab: "services-catalog" }),
    ]);
  });

  it("gates every Traces flyout item on the traces license", () => {
    expect(NAV_SUBNAV.traces.map((c) => c.feature)).toEqual([
      "traces",
      "traces",
      "traces",
      "traces",
    ]);
  });

  it("places the Data group right after the Reliability group it is anchored to", () => {
    const entries = groupNavLinks([
      link("home"),
      link("streams"),
      link("alertList"),
      link("incidentList"),
      link("pipeline"),
    ]);
    // alertList/incidentList collapse into Reliability; streams/pipeline into
    // Data, which follows the Reliability TILE rather than landing at the
    // streams slot it would default to.
    expect(keysWithoutInfra(entries)).toEqual([
      "link:home",
      "linkGroup:reliability",
      "linkGroup:data",
    ]);
  });

  it("falls back to default placement when the anchor group is inactive", () => {
    // No alertList → Reliability never forms, so Data cannot follow it and
    // lands at its own first absorbed item instead.
    const entries = groupNavLinks([link("home"), link("streams"), link("pipeline"), link("iam")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:data", "link:iam"]);
  });

  it("puts Data after Reliability on OSS too (no Incidents)", () => {
    const entries = groupNavLinks([
      link("home"),
      link("streams"),
      link("pipeline"),
      link("alertList"),
      link("sloList"),
    ]);
    // Same order as enterprise: the anchor no longer depends on Incidents.
    expect(keysWithoutInfra(entries)).toEqual([
      "link:home",
      "linkGroup:reliability",
      "linkGroup:data",
    ]);
  });

  it("emits the Data group in place of its first absorbed item (no Incidents)", () => {
    const entries = groupNavLinks([
      link("home"),
      link("pipeline"),
      link("dashboards"),
      link("streams"),
      link("ingestion"),
    ]);
    // Data replaces `pipeline` (first absorbed); streams/ingestion are removed;
    // `dashboards` keeps its place after it.
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:data", "link:dashboards"]);
  });

  it("absorbs streams/pipeline/ingestion into Data", () => {
    const entries = groupNavLinks([
      link("home"),
      link("streams"),
      link("pipeline"),
      link("ingestion"),
    ]);
    expect(keysOf(entries)).not.toContain("link:streams");
    expect(keysOf(entries)).not.toContain("link:pipeline");
    expect(keysOf(entries)).not.toContain("link:ingestion");

    const data = dataGroup(entries);
    expect(data).toBeTruthy();
    // Clicking the Data tile navigates to its first item, Streams.
    expect(data?.item.link).toBe("/streams");
    // Streams + pipeline sub-pages (Stream Pipelines / Functions / Enrichment
    // Tables) + ingestion. `logstreams` is the streams route name.
    expect(data?.children.map((c) => c.name)).toEqual([
      "logstreams",
      "pipelines",
      "functionList",
      "enrichmentTables",
      "ingestion",
      "telemetryAdvisor",
      "fleet",
    ]);
  });

  // Workflows moved off the rail and under Data, next to Pipelines. Its visibility
  // still rides on the top-level entry MainLayout adds/removes from the
  // `workflows_enabled` flag, so the two tests below are the whole contract.
  it("absorbs workflows into Data, next to Pipelines", () => {
    const entries = groupNavLinks([
      link("home"),
      link("streams"),
      link("pipeline"),
      link("workflows"),
      link("ingestion"),
    ]);
    expect(keysOf(entries)).not.toContain("link:workflows");
    expect(dataGroup(entries)?.children.map((c) => c.name)).toEqual([
      "logstreams",
      "pipelines",
      "workflows",
      "functionList",
      "enrichmentTables",
      "ingestion",
      "telemetryAdvisor",
      "fleet",
    ]);
  });

  it("omits Workflows from Data when the feature flag left it off the rail", () => {
    const entries = groupNavLinks([link("home"), link("streams"), link("pipeline")]);
    expect(dataGroup(entries)?.children.map((c) => c.name)).not.toContain("workflows");
  });

  it("collapses Alerts into Reliability; Reports stays a link when Dashboards is absent", () => {
    const entries = groupNavLinks([link("home"), link("alertList"), link("reports")]);
    // Destinations/Templates ride on alertList, so Alerts alone is already a
    // three-child group — it never renders as a bare link.
    expect(keysOf(entries)).toContain("linkGroup:reliability");
    // Dashboards absent → the Dashboards group has only Reports (1 child) so it
    // doesn't collapse; Reports stays a plain link.
    expect(keysOf(entries)).toContain("link:reports");
  });

  it("groups Alerts, SLOs, Incidents, Destinations and Templates under Reliability", () => {
    // MainLayout splices Incidents between Alerts and SLOs; the Reliability tile
    // takes the first absorbed slot (alertList) and the children keep the order
    // declared in NAV_GROUPS, not the rail order. Destinations and Templates
    // have no rail entry of their own — they ride on alertList.
    const entries = groupNavLinks(
      [link("home"), link("alertList"), link("incidentList"), link("sloList")],
      undefined,
      oncallOff,
    );
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:reliability"]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    // Clicking the tile lands on Alerts (always-present route).
    expect(reliability?.item.link).toBe("/alerts");
    expect(reliability?.children.map((c) => c.name)).toEqual([
      "alertList",
      "alertDestinations",
      "alertTemplates",
      "alertLibrary",
      "alertSources",
      "sloList",
      "autoInvestigate",
      "incidentList",
      "incidentMap",
      "autoresolve",
      "alertCalibration",
    ]);
  });

  it("orders the alerting children exactly as their peer tabs, under one header", () => {
    // The four alerting pages carry a tab strip in the same order. The flyout
    // and that strip are the same navigation seen twice, so a different order
    // in each makes the rail feel like a different place from the page.
    const entries = groupNavLinks([link("home"), link("alertList")]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    const alerting = reliability?.children.filter((c) => c.categoryKey === "menu.alerts");
    expect(alerting?.map((c) => c.name)).toEqual([
      "alertList",
      "alertDestinations",
      "alertTemplates",
      "alertLibrary",
    ]);
    // The header is a key, not a literal: the rail ships in 15 locales and a
    // raw English string here would be the only untranslated thing in it.
    expect(alerting?.every((c) => c.categoryKey === "menu.alerts")).toBe(true);
  });

  it("heads SLOs, Incidents and Calibration under Response, not Alerts", () => {
    // They are Reliability's other concerns, not alerting configuration —
    // filing them under an "Alerts" heading would misfile them.
    const entries = groupNavLinks([
      link("home"),
      link("alertList"),
      link("sloList"),
      link("incidentList"),
    ]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    const response = reliability?.children
      .filter((c) => c.categoryKey === "menu.response")
      .map((c) => c.name);
    expect(response).toEqual([
      "sloList",
      "autoInvestigate",
      "incidentList",
      "incidentMap",
      "autoresolve",
      "alertCalibration",
    ]);
    expect(reliability?.children.filter((c) => !c.categoryKey)).toEqual([]);
  });

  it("drops Incidents from Reliability on OSS (no incidents route)", () => {
    const entries = groupNavLinks(
      [link("home"), link("alertList"), link("sloList")],
      undefined,
      ossGates,
    );
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:reliability"]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name)).toEqual([
      "alertList",
      "alertDestinations",
      "alertTemplates",
      "alertLibrary",
      "sloList",
      "autoInvestigate",
    ]);
  });

  it("still groups Alerts with its Destinations/Templates when SLOs and Incidents are hidden", () => {
    const entries = groupNavLinks([link("home"), link("alertList")], undefined, oncallOff);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:reliability"]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name)).toEqual([
      "alertList",
      "alertDestinations",
      "alertTemplates",
      "alertLibrary",
      "autoInvestigate",
      "autoresolve",
      "alertCalibration",
    ]);
  });

  it("takes Destinations/Templates away with Alerts when alertList is hidden, but keeps Alert Sources (requires incidentList)", () => {
    // Destinations/Templates carry `requires: "alertList"`, so hiding Alerts via
    // custom_hide_menus must not leave their plumbing behind in the flyout.
    // Alert Sources requires `incidentList` instead — it rides on Incidents,
    // not Alerts, so it survives here.
    const entries = groupNavLinks(
      [link("home"), link("sloList"), link("incidentList")],
      undefined,
      oncallOff,
    );
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name)).toEqual([
      "alertSources",
      "sloList",
      "incidentList",
      "incidentMap",
    ]);
  });

  it("keeps SLOs a plain link when Alerts and Incidents are hidden", () => {
    expect(
      keysWithoutInfra(groupNavLinks([link("home"), link("sloList")], undefined, oncallOff)),
    ).toEqual(["link:home", "link:sloList"]);
  });

  /// With on-call ON, SLOs is no longer alone: On-Call gives the tile its
  /// other children, so it becomes a flyout. On-Call contributes Pages, Teams,
  /// Routing and My on-call (S9) under one category header — escalation
  /// policies are still edited on the team they belong to, not from the rail.
  it("collapses SLOs into Reliability once on-call supplies the other children", () => {
    const entries = groupNavLinks([link("home"), link("sloList")], undefined, oncallOn);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:reliability"]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name)).toEqual([
      "sloList",
      "onCallResponses",
      "onCallTeams",
      "onCallRouting",
      "onCallMine",
    ]);
  });

  it("groups Incidents with Alert Sources when Incidents is the only other reliability item present", () => {
    // Alert Sources requires incidentList, so Incidents is never really
    // "alone" once Incidents is enabled — it always has Alert Sources riding
    // alongside it, and 2 children is enough to collapse into a group.
    const entries = groupNavLinks([link("home"), link("incidentList")], undefined, oncallOff);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:reliability"]);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name)).toEqual([
      "alertSources",
      "incidentList",
      "incidentMap",
    ]);
  });

  it("moves Reports under the Dashboards group", () => {
    const entries = groupNavLinks(
      [link("home"), link("dashboards"), link("reports"), link("alertList")],
      undefined,
      oncallOff,
    );
    // Reports is absorbed; the Dashboards tile takes the dashboards slot.
    expect(keysWithoutInfra(entries)).toEqual([
      "link:home",
      "linkGroup:dashboards",
      "linkGroup:reliability",
    ]);
    const dash = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "dashboards",
    );
    expect(dash?.item.link).toBe("/dashboards");
    expect(dash?.children.map((c) => c.name)).toEqual(["dashboards", "reports"]);
  });

  it("keeps Dashboards a plain link when Reports is absent", () => {
    const entries = groupNavLinks([link("home"), link("dashboards")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "link:dashboards"]);
  });

  const experienceGroup = (entries: RailEntry[]) =>
    entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "experience",
    );

  it("groups RUM, Synthetics and Product Analytics under the Experience tile, in that order", () => {
    const entries = groupNavLinks([
      link("home"),
      link("rum"),
      link("productAnalytics"),
      link("synthetics"),
      link("alertList"),
    ]);
    // All three are absorbed; the Experience tile takes rum's slot.
    expect(keysWithoutInfra(entries)).toEqual([
      "link:home",
      "linkGroup:experience",
      "linkGroup:reliability",
    ]);
    const experience = experienceGroup(entries);
    // Clicking the tile lands on RUM (always-present route).
    expect(experience?.item.link).toBe("/rum");
    expect(experience?.children.map((c) => c.name)).toEqual([
      "RUM",
      "synthetics",
      "productAnalytics",
    ]);
  });

  it("still forms Experience from RUM and Product Analytics when Synthetics is off", () => {
    const entries = groupNavLinks([
      link("home"),
      link("traces"),
      link("rum"),
      link("productAnalytics"),
      link("dashboards"),
    ]);
    expect(keysWithoutInfra(entries)).toEqual([
      "link:home",
      "linkGroup:traces",
      "linkGroup:experience",
      "link:dashboards",
    ]);
    expect(experienceGroup(entries)?.children.map((c) => c.name)).toEqual([
      "RUM",
      "productAnalytics",
    ]);
  });

  it("never renders a standalone Product Analytics tile or flyout", () => {
    const entries = groupNavLinks([link("rum"), link("productAnalytics"), link("synthetics")]);
    expect(entries.some((e) => e.type !== "group" && e.item.name === "productAnalytics")).toBe(
      false,
    );
    expect(NAV_SUBNAV.productAnalytics).toBeUndefined();
  });

  it("declares Product Analytics like its sibling children, lit on every Product Analytics route", () => {
    const pa = NAV_GROUPS.find((g) => g.key === "experience")?.children.find(
      (c) => c.name === "productAnalytics",
    );
    expect(pa).toMatchObject({
      titleKey: "menu.productAnalytics",
      icon: "insights",
      name: "productAnalytics",
      requires: "productAnalytics",
    });
    expect(pa?.activeOnRoutes).toEqual(
      expect.arrayContaining([
        "productAnalyticsOverview",
        "productAnalyticsFunnels",
        "productAnalyticsFunnelBuilder",
        "productAnalyticsPaths",
        "productAnalyticsRetention",
        "productAnalyticsEvents",
        "productAnalyticsEventNew",
        "productAnalyticsEventEdit",
      ]),
    );
  });

  it("drops only the Product Analytics child when it is hidden by name", () => {
    // custom_hide_menus=productAnalytics removes it from linksList, so `requires` drops the child.
    const entries = groupNavLinks([link("home"), link("rum"), link("synthetics")]);
    expect(experienceGroup(entries)?.children.map((c) => c.name)).toEqual(["RUM", "synthetics"]);
  });

  it("leaves Synthetics a plain tile when RUM (and with it Product Analytics) is hidden", () => {
    const entries = groupNavLinks([link("home"), link("synthetics"), link("dashboards")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "link:synthetics", "link:dashboards"]);
  });

  it("keeps RUM a plain link when Synthetics is absent", () => {
    // Synthetics is feature-gated; with only RUM present the Experience group has
    // a single child, so it doesn't collapse and RUM stays a plain link.
    const entries = groupNavLinks([link("home"), link("rum"), link("dashboards")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "link:rum", "link:dashboards"]);
    // No COLLAPSING group formed. Infra is excluded: it is standalone, so its
    // presence says nothing about whether Experience collapsed.
    expect(entries.some((e) => e.type === "linkGroup" && e.item.name !== "infra")).toBe(false);
  });

  it("only includes Data children whose required top-level item is present", () => {
    const entries = groupNavLinks([link("home"), link("pipeline")]);
    const data = dataGroup(entries);
    // ingestion / reports absent → only the pipeline sub-pages remain.
    expect(data?.children.map((c) => c.name)).toEqual([
      "pipelines",
      "functionList",
      "enrichmentTables",
      "fleet",
    ]);
  });

  it("drops the Data group entirely when no data items are present", () => {
    const entries = groupNavLinks([link("home"), link("logs")]);
    expect(dataGroup(entries)).toBeUndefined();
    // Infra is the only group left standing — it is standalone, so it does not
    // depend on any data item being present.
    expect(entries.every((e) => e.type === "link" || e.item.name === "infra")).toBe(true);
  });

  it("renders AI as a plain link and folds IAM into the Settings tile", () => {
    const entries = groupNavLinks([
      link("home"),
      link("aiObservability"),
      link("iam"),
      link("settings"),
    ]);
    expect(keysWithoutInfra(entries)).toEqual([
      "link:home",
      "link:aiObservability",
      "linkGroup:settings",
    ]);
    const settings = settingsGroup(entries);
    expect(settings?.item.link).toBe("/settings");
    expect(settings?.children.map((c) => c.name)).toEqual(["settings", "iam"]);
    // Traces is still the only top-level LINK with a subnav flyout — Infra's
    // flyout comes from NAV_GROUPS, not from a top-level item.
    expect(Object.keys(NAV_SUBNAV)).toEqual(["traces"]);
  });

  it("keeps Settings the last tile when Cloud inserts Billing between IAM and Settings", () => {
    const entries = groupNavLinks([link("home"), link("iam"), link("billings"), link("settings")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "link:billings", "linkGroup:settings"]);
  });

  it("leaves Settings a plain link when IAM is hidden", () => {
    const entries = groupNavLinks([link("home"), link("settings")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "link:settings"]);
  });

  it("emits Infra as a link+subnav tile with Hosts declared FIRST", () => {
    const entries = groupNavLinks([link("home"), link("traces")]);
    const infra = infraGroup(entries);
    expect(infra).toBeTruthy();
    // Declared child order IS the flyout order (pass-4 finding 4): Hosts leads; parentLink stays Databases.
    expect(infra?.item.link).toBe("/infra/databases");
    expect(infra?.children.map((c) => c.name)).toEqual([
      "infraHosts",
      "dbmDatabases",
      "infraKubernetes",
      "aiFactoryOverview",
    ]);
  });

  it("declares the workload children ungated, with their titleKey/icon/route", () => {
    // Ungated = always present under Infra; detection changes page state, never existence.
    const infra = NAV_GROUPS.find((g) => g.key === "infra");
    const byName = (name: string) => infra?.children.find((c) => c.name === name);
    expect(byName("infraHosts")).toMatchObject({
      titleKey: "menu.hosts",
      icon: "dns",
      name: "infraHosts",
    });
    expect(byName("infraKubernetes")).toMatchObject({
      titleKey: "menu.kubernetes",
      icon: "hub",
      name: "infraKubernetes",
    });
    expect(byName("infraKubernetes2")).toBeUndefined();
    for (const name of ["infraHosts", "infraKubernetes"]) {
      expect(byName(name)?.gate, name).toBeUndefined();
    }
  });

  // An entry whose workload has no registered curated pack renders a dead end,
  // so Infra must not regrow an AWS child while no AWS pack exists.
  it("declares NO aws child under Infra", () => {
    const infra = NAV_GROUPS.find((g) => g.key === "infra");
    expect(infra?.children.find((c) => c.name === "infraAws")).toBeUndefined();
    expect(infra?.children.map((c) => c.titleKey)).not.toContain("menu.awsInfra");
  });

  it("anchors Infra directly after Reliability", () => {
    const entries = groupNavLinks([link("home"), link("traces"), link("alertList"), link("iam")]);
    expect(keysOf(entries)).toEqual([
      "link:home",
      "linkGroup:traces",
      "linkGroup:reliability",
      "linkGroup:infra",
      "link:iam",
    ]);
  });

  it("puts Infra ahead of Data when both are anchored to Reliability", () => {
    // Both groups name `reliability` as their anchor, so the anchor alone does
    // not decide which of the two lands first — NAV_GROUPS declaration order
    // does. Infra is declared before Data precisely so it sits immediately
    // below the Reliability tile, with Data following it.
    const entries = groupNavLinks([
      link("home"),
      link("streams"),
      link("pipeline"),
      link("alertList"),
      link("sloList"),
    ]);
    expect(keysOf(entries)).toEqual([
      "link:home",
      "linkGroup:reliability",
      "linkGroup:infra",
      "linkGroup:data",
    ]);
  });

  it("no longer offers Databases on the Traces flyout", () => {
    // Databases moved to Infra; Traces keeps its own trace-data views.
    //
    // Asserted on `tab`, not `name`: every child of this flyout now routes to
    // the SAME `traces` route and is distinguished by its tab, so a list of
    // names is four copies of "traces" and could not tell the entries apart —
    // nor notice a fifth arriving. The tab list is the identity that matters.
    expect(NAV_SUBNAV.traces.map((c) => c.tab)).toEqual([
      "spans",
      "traces",
      "service-graph",
      "services-catalog",
    ]);
    expect(NAV_SUBNAV.traces.some((c) => c.name === "dbmDatabases")).toBe(false);
  });

  it("gates the AI Factory child on its licence feature, marks it beta and keeps it lit on every tab", () => {
    const child = NAV_GROUPS.find((g) => g.key === "infra")?.children.find(
      (c) => c.name === "aiFactoryOverview",
    );
    expect(child?.feature).toBe("ai_factory");
    expect(child?.beta).toBe(true);
    expect(child?.activeOnRoutes).toEqual([
      "aiFactoryFleet",
      "aiFactoryWorkloads",
      "aiFactoryFacility",
      "aiFactoryGpuFleet",
      "aiFactoryFabric",
      "aiFactoryComputeTrays",
      "aiFactoryTenants",
      "aiFactorySettings",
    ]);
  });

  it("emits Infra even though it absorbs nothing", () => {
    // The ≥2-children / hasAbsorbed rule that collapses the other groups would
    // silently drop Infra; `standalone` is the explicit opt-out. Without it this
    // tile never renders at all.
    const infra = NAV_GROUPS.find((g) => g.key === "infra");
    expect(infra?.standalone).toBe(true);
    expect(infra?.absorbs).toEqual([]);
    expect(infra?.children).toHaveLength(4);
    expect(infraGroup(groupNavLinks([link("home"), link("traces")]))).toBeTruthy();
  });

  it("keeps the ≥2-children rule for every group that is NOT standalone", () => {
    // The opt-out must stay narrow: relaxing the rule globally would let any
    // group degenerate into a one-item flyout once its members are hidden.
    // RUM alone (Synthetics hidden) still leaves Experience uncollapsed.
    const entries = groupNavLinks([link("home"), link("rum")]);
    expect(keysOf(entries)).toContain("link:rum");
    expect(entries.some((e) => e.type === "linkGroup" && e.item.name === "experience")).toBe(false);
    for (const g of NAV_GROUPS) {
      if (!g.standalone) expect(g.absorbs.length).toBeGreaterThan(0);
    }
  });

  it("still emits Infra when Reliability is absent (anchor absent → default placement)", () => {
    // custom_hide_menus can remove Alerts, and with it the Reliability tile.
    // Infra absorbs nothing, so it has no first-absorbed slot to fall back to
    // and lands via the safety net — it must still appear, since Database
    // Monitoring does not depend on Reliability.
    const entries = groupNavLinks([link("home"), link("logs")]);
    expect(infraGroup(entries)).toBeTruthy();
    expect(keysOf(entries)).toEqual(["link:home", "link:logs", "linkGroup:infra"]);
  });

  it("keeps Database Monitoring's gate and every activeOnRoutes entry intact after the move", () => {
    const dbm = NAV_GROUPS.find((g) => g.key === "infra")?.children.find(
      (c) => c.name === "dbmDatabases",
    );
    // The gate is the ONLY thing keeping the link out of a build with the
    // feature off (the routes are always registered), so losing it in the move
    // would expose the section everywhere.
    expect(dbm?.gate).toBe("databaseMonitoring");
    expect(dbm?.icon).toBe("database");
    expect(dbm?.titleKey).toBe("menu.databases");
    // Every DbmSectionTabs destination, so the entry stays lit across all tabs.
    expect(dbm?.activeOnRoutes).toEqual([
      "dbmMetrics",
      "dbmQueries",
      "dbmSamples",
      "dbmQueryDetail",
      "dbmActivity",
      "dbmDeadlocks",
      "dbmBlocking",
      "dbmTableHealth",
    ]);
  });

  // The list above is only correct while it covers every tab DbmSectionTabs can
  // navigate to. Asserting the literal array pins what it IS; this pins what it
  // must CONTAIN, so adding a tab to the strip without adding it here fails
  // rather than silently unlighting Infra the moment a user opens that tab —
  // the bug `dbmSamples` was already causing before it was added.
  it("covers every DbmSectionTabs destination in activeOnRoutes", () => {
    const dbm = NAV_GROUPS.find((g) => g.key === "infra")?.children.find(
      (c) => c.name === "dbmDatabases",
    );
    // `dbmDatabases` is the entry's own `name`, so it is lit without listing.
    const tabRoutes = [
      "dbmQueries",
      "dbmSamples",
      "dbmActivity",
      "dbmDeadlocks",
      "dbmBlocking",
      "dbmTableHealth",
    ];
    for (const name of tabRoutes) {
      expect(dbm?.activeOnRoutes).toContain(name);
    }
  });

  it("keeps unknown/new items as plain links in place", () => {
    const entries = groupNavLinks([link("home"), link("somethingNew")]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "link:somethingNew"]);
  });

  it("does not lose any non-absorbed item", () => {
    // incidentList collapses into linkGroup:reliability here (Alert Sources
    // rides alongside it, requires: incidentList, ≥2 children collapses) — it
    // surfaces as a linkGroup child, not a top-level link, so it's excluded
    // from the top-level "surfaced" set the same way absorbed items are.
    const input = [
      link("home"),
      link("logs"),
      link("rum"),
      link("aiObservability"),
      link("incidentList"),
      link("iam"),
      link("settings"),
    ];
    const entries = groupNavLinks(input);
    const surfaced = entries.flatMap((e) =>
      e.type === "group" || e.type === "linkGroup" ? [] : [e.item.name],
    );
    const collapsed = new Set(["incidentList", "iam", "settings"]);
    const expectedNonCollapsed = input.map((i) => i.name).filter((n) => !collapsed.has(n));
    expect(surfaced.sort()).toEqual(expectedNonCollapsed.sort());

    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name)).toContain("incidentList");
  });

  it("every group's absorbs/members are internally consistent", () => {
    for (const g of NAV_GROUPS) {
      // Each child marked `requires` should require one of the absorbed names.
      for (const c of g.children) {
        if (c.requires) expect(g.absorbs).toContain(c.requires);
      }
    }
  });

  it("every subnav `gate` references a real predicate", () => {
    for (const children of Object.values(NAV_SUBNAV)) {
      for (const c of children) {
        if (c.gate) expect(GATE_PREDICATES[c.gate]).toBeTypeOf("function");
      }
    }
  });
});

describe("ship guards (AC-15, AC-22, D-27)", () => {
  it("puts the investigate page between SLOs and Incidents under Response, behind the AI license and with no BETA", () => {
    const children = NAV_GROUPS.find((g) => g.key === "reliability")!.children;
    const names = children.map((c) => c.name);
    expect(names.indexOf("autoInvestigate")).toBe(names.indexOf("sloList") + 1);
    expect(names.indexOf("incidentList")).toBe(names.indexOf("autoInvestigate") + 1);
    const item = children.find((c) => c.name === "autoInvestigate")!;
    expect(item).toMatchObject({
      titleKey: "menu.autoInvestigate",
      categoryKey: "menu.response",
      feature: "ai_assistant",
    });
    expect(i18n.global.t(item.titleKey!)).toBe(
      `${enUS.brand.autoInvestigate} (${enUS.brand.aiSre})`,
    );
    expect(item.beta).toBeFalsy();
    expect(item.icon).not.toBe(children.find((c) => c.name === "sloList")!.icon);
  });

  it("keeps the Reliability flyout children exactly: My on-call after Routing, no Policies row (AC-15, D-8, S9)", () => {
    const reliability = NAV_GROUPS.find((g) => g.key === "reliability")!;
    expect(reliability.children.map((c) => c.name)).toEqual([
      "alertList",
      "alertDestinations",
      "alertTemplates",
      "alertLibrary",
      "alertSources",
      "sloList",
      "autoInvestigate",
      "incidentList",
      "incidentMap",
      "autoresolve",
      "downtimes",
      "alertCalibration",
      "onCallResponses",
      "onCallTeams",
      "onCallRouting",
      "onCallMine",
    ]);
  });

  it("still lands the Traces tile on the Spans tab (AC-22, #13852)", () => {
    const spans = NAV_SUBNAV.traces.find((c) => c.tab === "spans")!;
    expect(spans.defaultForRoute).toBe(true);
    expect(NAV_SUBNAV.traces.filter((c) => c.defaultForRoute)).toHaveLength(1);
  });

  it("emits the children its requires/gate filter removed as `filtered` (D-27)", () => {
    const entries = groupNavLinks(
      [
        { title: "Home", icon: "home", link: "/home", name: "home" },
        { title: "Alerts", icon: "shield", link: "/alerts", name: "alertList" },
      ],
      undefined,
      () => true,
    );
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.filtered?.map((c) => c.name)).toEqual([
      "alertSources",
      "sloList",
      "incidentList",
      "incidentMap",
      "downtimes",
    ]);
    expect(reliability?.children.some((c) => c.name === "alertSources")).toBe(false);
  });
});

describe("GATE_PREDICATES", () => {
  const ctx = (over: Partial<NavGateContext> = {}): NavGateContext => ({
    isEnterprise: false,
    isCloud: false,
    isMeta: false,
    rbac: false,
    serviceAccount: true,
    orgStorage: false,
    modelPricing: false,
    serviceStreams: true,
    onlineEvals: false,
    oncallEnabled: false,
    databaseMonitoring: false,
    downtimesEnabled: false,
    alertCalibrationEnabled: false,
    fleetEnabled: false,
    autoresolveEnabled: false,
    hiddenMenus: new Set<string>(),
    features: {},
    ...over,
  });

  it("oncall stays open while the license locks it, so the entries can show the lock", () => {
    const ent = { isEnterprise: true };
    expect(GATE_PREDICATES.oncall(ctx({ ...ent, oncallEnabled: true }))).toBe(true);
    expect(GATE_PREDICATES.oncall(ctx({ ...ent, features: { oncall: "locked" } }))).toBe(true);
    expect(GATE_PREDICATES.oncall(ctx({ ...ent, features: { oncall: "hidden" } }))).toBe(false);
    expect(GATE_PREDICATES.oncall(ctx(ent))).toBe(false);
  });

  it("oncall stays closed on an OSS build, whatever the backend flag or license says", () => {
    expect(GATE_PREDICATES.oncall(ctx({ oncallEnabled: true }))).toBe(false);
    expect(GATE_PREDICATES.oncall(ctx({ features: { oncall: "locked" } }))).toBe(false);
  });

  it.each([
    ["downtimes", "alerts"],
    ["alertCalibration", "alerts"],
  ])("%s stays open while the license locks %s, though its flag is off", (gate, feature) => {
    const ent = { isEnterprise: true };
    expect(GATE_PREDICATES[gate](ctx({ ...ent, features: { [feature]: "locked" } }))).toBe(true);
    expect(GATE_PREDICATES[gate](ctx({ ...ent, features: { [feature]: "hidden" } }))).toBe(false);
    expect(GATE_PREDICATES[gate](ctx({ features: { [feature]: "locked" } }))).toBe(false);
  });

  it("fleet needs enterprise AND the runtime flag", () => {
    expect(GATE_PREDICATES.fleet(ctx({ isEnterprise: true, fleetEnabled: true }))).toBe(true);
    expect(GATE_PREDICATES.fleet(ctx({ isEnterprise: true }))).toBe(false);
    expect(GATE_PREDICATES.fleet(ctx({ fleetEnabled: true }))).toBe(false);
  });

  it("databaseMonitoring gates on the runtime flag ALONE — it is an OSS feature", () => {
    expect(GATE_PREDICATES.databaseMonitoring(ctx({ databaseMonitoring: true }))).toBe(true);
    // The point of the test: an OSS build with the flag on must still show it.
    expect(
      GATE_PREDICATES.databaseMonitoring(ctx({ databaseMonitoring: true, isEnterprise: false })),
    ).toBe(true);
    expect(GATE_PREDICATES.databaseMonitoring(ctx({ isEnterprise: true }))).toBe(false);
    expect(GATE_PREDICATES.databaseMonitoring(ctx())).toBe(false);
  });

  it("databaseMonitoring stays open while the license locks db_monitoring, though its flag is off", () => {
    const locked = { features: { db_monitoring: "locked" as const } };
    expect(GATE_PREDICATES.databaseMonitoring(ctx(locked))).toBe(true);
    expect(GATE_PREDICATES.databaseMonitoring(ctx({ features: { db_monitoring: "hidden" } }))).toBe(
      false,
    );
  });

  it.each([
    ["alertList", "alerts"],
    ["alertLibrary", "alerts"],
    ["alertDestinations", "alerts"],
    ["alertTemplates", "alerts"],
    ["sloList", "anomaly_detection"],
    ["infraHosts", "host_monitoring"],
    ["dbmDatabases", "db_monitoring"],
    ["infraKubernetes", "kubernetes_monitoring"],
    ["pipelines", "pipelines"],
    ["dashboards", "dashboards"],
    ["reports", "reports"],
    ["RUM", "rum"],
    ["synthetics", "synthetics"],
    ["productAnalytics", "product_analytics"],
  ])("flyout child %s carries license feature %s", (name, feature) => {
    const child = NAV_GROUPS.flatMap((g) => g.children).find((c) => c.name === name);
    expect(child?.feature).toBe(feature);
  });

  it.each(["functionList", "enrichmentTables"])("flyout child %s stays license-free", (name) => {
    const child = NAV_GROUPS.flatMap((g) => g.children).find((c) => c.name === name);
    expect(child?.feature).toBeUndefined();
  });

  it("downtimes needs enterprise or cloud AND the runtime flag", () => {
    expect(GATE_PREDICATES.downtimes(ctx({ isEnterprise: true, downtimesEnabled: true }))).toBe(
      true,
    );
    expect(GATE_PREDICATES.downtimes(ctx({ isCloud: true, downtimesEnabled: true }))).toBe(true);
    expect(GATE_PREDICATES.downtimes(ctx({ downtimesEnabled: true }))).toBe(false);
    expect(GATE_PREDICATES.downtimes(ctx({ isEnterprise: true }))).toBe(false);
  });

  it("marks Downtimes, Alert Calibration and every On-Call entry as Beta in the Reliability flyout, and nothing else there", () => {
    const reliability = NAV_GROUPS.find((g) => g.children.some((c) => c.name === "downtimes"))!;
    const beta = reliability.children.filter((c) => c.beta).map((c) => c.name);
    expect(beta).toEqual([
      "downtimes",
      "alertCalibration",
      "onCallResponses",
      "onCallTeams",
      "onCallRouting",
      "onCallMine",
    ]);
  });

  it("puts Incident Map right after Incidents, on Incidents' gate, license and rail requirement", () => {
    const children = NAV_GROUPS.flatMap((g) => g.children);
    const at = children.findIndex((c) => c.name === "incidentList");
    const map = children[at + 1];
    expect(map).toMatchObject({
      name: "incidentMap",
      requires: "incidentList",
      gate: "incidentMap",
      feature: "incidents",
    });
    const entries = groupNavLinks([link("home"), link("alertList")], undefined, oncallOff);
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    expect(reliability?.children.map((c) => c.name) ?? []).not.toContain("incidentMap");
  });

  it("puts AutoResolve, then Downtimes, after Incidents when the rail carries a downtimes item", () => {
    const entries = groupNavLinks(
      [link("home"), link("alertList"), link("incidentList"), link("downtimes")],
      undefined,
      oncallOff,
    );
    const reliability = entries.find(
      (e): e is Extract<RailEntry, { type: "linkGroup" }> =>
        e.type === "linkGroup" && e.item.name === "reliability",
    );
    const names = reliability?.children.map((c) => c.name) ?? [];
    const at = names.indexOf("incidentList");
    expect(names.slice(at, at + 4)).toEqual([
      "incidentList",
      "incidentMap",
      "autoresolve",
      "downtimes",
    ]);
    expect(keysWithoutInfra(entries)).toEqual(["link:home", "linkGroup:reliability"]);
  });

  it("enterpriseMeta (e.g. Nodes) needs BOTH enterprise and meta-org", () => {
    expect(GATE_PREDICATES.enterpriseMeta(ctx({ isEnterprise: true, isMeta: true }))).toBe(true);
    expect(GATE_PREDICATES.enterpriseMeta(ctx({ isEnterprise: true }))).toBe(false);
    expect(GATE_PREDICATES.enterpriseMeta(ctx({ isMeta: true }))).toBe(false);
    // OSS non-meta (the reported "I see Nodes but the page doesn't" case) → hidden.
    expect(GATE_PREDICATES.enterpriseMeta(ctx())).toBe(false);
  });

  it("rbac (IAM Groups/Roles) accepts enterprise OR cloud, plus rbac flag", () => {
    expect(GATE_PREDICATES.rbac(ctx({ isCloud: true, rbac: true }))).toBe(true);
    expect(GATE_PREDICATES.rbac(ctx({ isEnterprise: true, rbac: true }))).toBe(true);
    expect(GATE_PREDICATES.rbac(ctx({ rbac: true }))).toBe(false);
    expect(GATE_PREDICATES.rbac(ctx({ isEnterprise: true }))).toBe(false);
  });

  it("storage is enterprise, and on cloud also requires org_storage_enabled", () => {
    expect(GATE_PREDICATES.storage(ctx({ isEnterprise: true }))).toBe(true); // self-hosted
    expect(GATE_PREDICATES.storage(ctx({ isEnterprise: true, isCloud: true }))).toBe(false);
    expect(
      GATE_PREDICATES.storage(ctx({ isEnterprise: true, isCloud: true, orgStorage: true })),
    ).toBe(true);
  });

  it("streamPipelines hides only when custom_hide_menus lists 'pipelines'", () => {
    expect(GATE_PREDICATES.streamPipelines(ctx())).toBe(true);
    expect(GATE_PREDICATES.streamPipelines(ctx({ hiddenMenus: new Set(["pipelines"]) }))).toBe(
      false,
    );
  });
});

describe("flyout children of an OSS build", () => {
  const ossFeature = { isEnterprise: false, isCloud: false, rbac: true };
  const open: NavGateContext = {
    isEnterprise: false,
    isCloud: false,
    isMeta: false,
    rbac: false,
    serviceAccount: true,
    orgStorage: false,
    modelPricing: false,
    serviceStreams: true,
    onlineEvals: false,
    oncallEnabled: true,
    databaseMonitoring: false,
    downtimesEnabled: true,
    alertCalibrationEnabled: true,
    fleetEnabled: false,
    autoresolveEnabled: false,
    hiddenMenus: new Set<string>(),
    features: {},
  };
  const children = (names: string[]) =>
    NAV_GROUPS.flatMap((g) => g.children).filter((c) => names.includes(c.name));
  const surviving = (names: string[], feature = ossFeature) =>
    visibleNavChildren(children(names), open, feature, () => true).map((c) => c.name);
  const gated = [
    "incidentList",
    "incidentMap",
    "downtimes",
    "alertCalibration",
    "onCallResponses",
    "onCallTeams",
    "onCallRouting",
    "onCallMine",
    "workflows",
  ];

  it("leaves no Enterprise-only child, not even a locked one", () => {
    expect(children(gated).map((c) => c.name)).toEqual(expect.arrayContaining(gated));
    expect(surviving(gated)).toEqual([]);
  });

  it("keeps only the named children, none locked, when the OSS backend locks its license features", () => {
    // What a true OSS /config reports for the five license-gated features.
    const ossLicense = {
      ai_assistant: "locked",
      ai_observability: "locked",
      incidents: "locked",
      oncall: "locked",
      workflows: "locked",
    } as const;
    const openOnOss: Record<string, string> = {
      alertList: "alerting ships in OSS",
      alertDestinations: "alerting ships in OSS",
      alertTemplates: "alerting ships in OSS",
      alertLibrary: "alerting ships in OSS",
      sloList: "SLOs ship in OSS",
      logstreams: "streams ship in OSS",
      pipelines: "stream pipelines ship in OSS",
      functionList: "functions ship in OSS",
      enrichmentTables: "enrichment tables ship in OSS",
      ingestion: "ingestion ships in OSS",
      dashboards: "dashboards ship in OSS",
      reports: "reports ship in OSS",
      RUM: "RUM ships in OSS",
      synthetics: "synthetics ships in OSS",
      productAnalytics: "product analytics ships in OSS",
      settings: "settings ship in OSS",
      iam: "IAM ships in OSS",
      dbmDatabases: "database monitoring ships in OSS, its license key is not locked",
      infraHosts: "host monitoring ships in OSS",
      infraKubernetes: "kubernetes monitoring ships in OSS",
      aiFactoryOverview: "route exists only in enterprise builds, hasRoute drops it",
      "traces:spans": "traces ship in OSS",
      "traces:traces": "traces ship in OSS",
      "traces:services-catalog": "service catalog ships in OSS",
    };
    const every = [...NAV_GROUPS.flatMap((g) => g.children), ...Object.values(NAV_SUBNAV).flat()];
    const kept = visibleNavChildren(
      every,
      { ...open, databaseMonitoring: true, features: ossLicense },
      ossFeature,
      // The Incident Map route is registered on Enterprise builds only, so hasRoute drops it here.
      (name) => name !== "incidentMap",
    );
    const keyOf = (c: { name: string; tab?: string }) => (c.tab ? `${c.name}:${c.tab}` : c.name);
    expect(kept.map(keyOf).sort()).toEqual(Object.keys(openOnOss).sort());
    expect(kept.filter((c) => c.locked || c.licenseLocked)).toEqual([]);
  });

  it("drops the Service Graph tab, gated on the enterprise feature", () => {
    const serviceGraph = NAV_SUBNAV.traces.filter((c) => c.tab === "service-graph");
    expect(serviceGraph).toHaveLength(1);
    expect(
      visibleNavChildren(serviceGraph, open, ossFeature, () => true).map((c) => c.name),
    ).toEqual([]);
  });

  describe("Incident Map on an Enterprise build", () => {
    const enterprise = { isEnterprise: true, isCloud: false, rbac: true };
    const names = (features: Record<string, "locked" | "enabled" | "hidden">) =>
      visibleNavChildren(
        children(["incidentList", "incidentMap"]),
        { ...open, isEnterprise: true, features },
        enterprise,
        () => true,
      ).map((c) => c.name);

    it("is listed with the Incidents entry while both licenses are open", () => {
      expect(names({})).toEqual(["incidentList", "incidentMap"]);
    });

    it("is dropped while Traces is locked, since the map reads the service graph", () => {
      expect(names({ traces: "locked" })).toEqual(["incidentList"]);
    });

    it("does not touch the Incidents entry when only Traces is locked", () => {
      expect(names({ traces: "locked", incidents: "enabled" })).toContain("incidentList");
    });

    it("follows the Incidents license: hidden drops it, locked keeps it with a lock", () => {
      expect(names({ incidents: "hidden" })).toEqual([]);
      const locked = visibleNavChildren(
        children(["incidentMap"]),
        { ...open, isEnterprise: true, features: { incidents: "locked" } },
        enterprise,
        () => true,
      );
      expect(locked.map((c) => [c.name, c.licenseLocked])).toEqual([["incidentMap", true]]);
    });

    it.each([
      ["a Cloud build", { isEnterprise: false, isCloud: true, rbac: true }, ["incidentList"]],
      ["an OSS build", { isEnterprise: false, isCloud: false, rbac: true }, []],
    ])("is dropped on %s, which registers no map route", (_label, build, listed) => {
      const kept = visibleNavChildren(
        children(["incidentList", "incidentMap"]),
        { ...open, ...build },
        build,
        () => true,
      ).map((c) => c.name);
      expect(kept).toEqual(listed);
    });
  });

  it("keeps the same children, unlocked, on a Cloud build, but for the Incident Map", () => {
    const cloud = { isEnterprise: false, isCloud: true, rbac: true };
    const kept = visibleNavChildren(children(gated), { ...open, isCloud: true }, cloud, () => true);
    expect(kept.map((c) => c.name)).toEqual(gated.filter((name) => name !== "incidentMap"));
    expect(kept.every((c) => c.locked === false)).toBe(true);
  });
});
