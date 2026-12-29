import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import config from "@/aws-exports";
import i18n from "@/locales";
import { raw, type TranslateFn } from "@/types/i18n";
import type { NavGateContext, NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { palettePages, type PalettePage } from "./palettePages";
import { foldText as fold, rankMatches } from "./pageRanking";
import { createPaletteEnv } from "./pageTable";
import { STAT_KEYS } from "@/utils/downtimes/listOrder";
import { HISTORY_ROWS } from "./historyRows";
import { OPTION_ROWS } from "./optionRows";

const t = i18n.global.t as unknown as TranslateFn;
const view = { render: () => null };
const original = { cloud: config.isCloud, enterprise: config.isEnterprise };

const NAMES = ["home", "logs", "traces", "metrics", "alertList", "incidentList", "downtimes"];

const TITLES: Record<string, string> = {
  logs: "Logs",
  traces: "Traces",
  metrics: "Metrics",
  incidentList: "Incidents",
  downtimes: "Downtimes",
};

const link = (name: string): NavItem => ({
  name,
  title: raw(TITLES[name] ?? name),
  icon: "home",
  link: `/${name}`,
});

function context(over: Partial<NavGateContext> = {}): NavGateContext {
  return {
    isEnterprise: true,
    isCloud: false,
    isMeta: false,
    rbac: true,
    serviceAccount: true,
    orgStorage: false,
    modelPricing: false,
    serviceStreams: true,
    onlineEvals: true,
    oncallEnabled: true,
    databaseMonitoring: true,
    downtimesEnabled: true,
    alertCalibrationEnabled: true,
    fleetEnabled: true,
    telemetryAdvisorEnabled: true,
    autoresolveEnabled: true,
    hiddenMenus: new Set<string>(),
    features: {},
    ...over,
  };
}

interface Setup {
  links?: string[];
  zoConfig?: Record<string, any>;
  context?: Partial<NavGateContext>;
}

function pagesFor(setup: Setup = {}): PalettePage[] {
  const ctx = context(setup.context);
  config.isEnterprise = ctx.isEnterprise ? "true" : "false";
  config.isCloud = ctx.isCloud ? "true" : "false";
  const zoConfig = { meta_org: "acme", ...setup.zoConfig };
  const featureContext = buildFeatureGateContext(zoConfig);
  const env = createPaletteEnv(ctx, featureContext, zoConfig, { visible: true, locked: false });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: NAMES.map((name) => ({ name, path: `/${name}`, component: view })),
  });
  const links = (setup.links ?? NAMES).map((name) => link(name));
  return palettePages(links, false, ctx, featureContext, router, "acme", t, { env });
}

const byName = (pages: PalettePage[], name: string) =>
  pages.find((page) => String(page.name) === name);
const names = (pages: PalettePage[]) => pages.map((page) => String(page.name));

describe("recent searches rows", () => {
  const on = { query_history_enabled: true };

  it("lists one Parent › Child row per signal and opens the drawer through an intent", () => {
    const pages = pagesFor({ zoConfig: on });
    for (const [label, name] of [
      ["Logs › Recent searches", "logs"],
      ["Traces › Recent searches", "traces"],
      ["Metrics › Recent searches", "metrics"],
    ] as const) {
      const row = byName(pages, label);
      expect(row, label).toBeDefined();
      const route = row!.route as { name: string; query: Record<string, string> };
      expect(route.name).toBe(name);
      expect(route.query.action).toBe("recent_searches");
      expect(typeof route.query.palette_intent).toBe("string");
    }
  });

  it("opens Metrics on its Visualize mode, the only one that has the drawer", () => {
    const row = byName(pagesFor({ zoConfig: on }), "Metrics › Recent searches");
    expect((row!.route as { query: Record<string, string> }).query.mode).toBe("visualize");
  });

  it("lists none while query history is off or unreported", () => {
    for (const zoConfig of [
      { query_history_enabled: false },
      {},
      { query_history_enabled: "yes" },
    ]) {
      const listed = names(pagesFor({ zoConfig })).filter((n) => n.endsWith("Recent searches"));
      expect(listed).toEqual([]);
    }
  });

  it("lists a signal only while its own page is listed", () => {
    const pages = pagesFor({ zoConfig: on, links: ["home", "logs", "metrics"] });
    expect(names(pages)).toContain("Logs › Recent searches");
    expect(names(pages)).toContain("Metrics › Recent searches");
    expect(names(pages)).not.toContain("Traces › Recent searches");
    const noneListed = pagesFor({ zoConfig: on, links: ["home"] });
    expect(names(noneListed).filter((n) => n.endsWith("Recent searches"))).toEqual([]);
  });

  it.each(["recent searches", "query history", "past queries", "search history", "history"])(
    "is found by `%s`",
    (query) => {
      const found = rankMatches(pagesFor({ zoConfig: on }), query, fold).map((p) => String(p.name));
      expect(found).toEqual(
        expect.arrayContaining([
          "Logs › Recent searches",
          "Traces › Recent searches",
          "Metrics › Recent searches",
        ]),
      );
    },
  );
});

describe("logs view rows", () => {
  const rows = (pages: PalettePage[]) =>
    pages.filter((page) => "logs_visualize_toggle" in ((page.route as any).query ?? {}));
  const toggles = (pages: PalettePage[]) =>
    rows(pages).map((page) => (page.route as any).query.logs_visualize_toggle);

  it("opens Timechart, Visualize and Patterns through the toggle param, with an intent", () => {
    const pages = pagesFor({ zoConfig: { timechart_enabled: true } });
    expect(toggles(pages).sort()).toEqual(["build", "patterns", "visualize"]);
    expect(byName(pages, "Logs › Timechart")).toBeDefined();
    expect(byName(pages, "Logs › Visualize")).toBeDefined();
    expect(byName(pages, "Logs › Patterns")).toBeDefined();
    for (const page of rows(pages)) {
      expect(typeof (page.route as any).query.palette_intent).toBe("string");
    }
  });

  it("drops Timechart while the server has timechart off", () => {
    expect(toggles(pagesFor({ zoConfig: { timechart_enabled: false } })).sort()).toEqual([
      "build",
      "patterns",
    ]);
  });

  it("hides Patterns where the edition does not offer it", () => {
    const oss = pagesFor({
      zoConfig: { timechart_enabled: true },
      context: { isEnterprise: false },
    });
    expect(toggles(oss)).not.toContain("patterns");
    expect(toggles(oss)).toContain("build");
  });

  it("finds each view by what the user types", () => {
    const pages = pagesFor({ zoConfig: { timechart_enabled: true } });
    const first = (query: string) => String(rankMatches(pages, query, fold)[0]?.name);
    expect(first("timechart")).toBe("Logs › Timechart");
    expect(first("build query")).toBe("Logs › Visualize");
    expect(first("patterns")).toBe("Logs › Patterns");
  });

  it("lists no view while Logs itself is not listed", () => {
    expect(rows(pagesFor({ zoConfig: { timechart_enabled: true }, links: ["home"] }))).toEqual([]);
  });
});

describe("incident and downtime status rows", () => {
  const rowsOf = (pages: PalettePage[], routeName: string) =>
    pages.filter(
      (page) =>
        (page.route as any).name === routeName && (page.route as any).query?.status !== undefined,
    );

  it("opens each incident status filter through ?status=, with an intent for a repeat pick", () => {
    const rows = rowsOf(pagesFor(), "incidentList");
    expect(rows.map((row) => String(row.name))).toEqual([
      "Incidents › Active",
      "Incidents › Open",
      "Incidents › Resolved",
      "Incidents › All",
    ]);
    expect(rows.map((row) => (row.route as any).query.status)).toEqual([
      "active",
      "open",
      "resolved",
      "all",
    ]);
    for (const row of rows) expect(typeof (row.route as any).query.palette_intent).toBe("string");
  });

  it("opens exactly the status filters the downtime list reads from ?status=", () => {
    const rows = rowsOf(pagesFor(), "downtimes");
    expect(rows.map((row) => (row.route as any).query.status)).toEqual([...STAT_KEYS]);
    expect(rows.map((row) => String(row.name))).toContain("Downtimes › Ended early");
  });

  it("lists them only while their host page is listed", () => {
    const pages = pagesFor({ links: ["home", "logs"] });
    expect(rowsOf(pages, "incidentList")).toEqual([]);
    expect(rowsOf(pages, "downtimes")).toEqual([]);
  });

  it("finds a status by what the user types", () => {
    const pages = pagesFor();
    const found = rankMatches(pages, "resolved incidents", fold).map((p) => String(p.name));
    expect(found[0]).toBe("Incidents › Resolved");
  });
});

describe("ownership", () => {
  it("is mounted in OPTION_ROWS exactly once", () => {
    for (const row of HISTORY_ROWS) expect(OPTION_ROWS.filter((o) => o === row)).toHaveLength(1);
  });
});

beforeEach(() => {
  config.isCloud = "false";
  config.isEnterprise = "true";
});
afterEach(() => {
  config.isCloud = original.cloud;
  config.isEnterprise = original.enterprise;
});
