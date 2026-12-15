import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import config from "@/aws-exports";
import i18n from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { NavGateContext, NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { iconRegistry } from "@/lib/core/Icon/OIcon.icons";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { AI_OBSERVABILITY_SECTIONS } from "@/composables/shared/useAIObservabilityRoutes";
import { palettePages, pageId, type PalettePage } from "./palettePages";
import { MATCHED_ROW_CAP, rankMatches } from "./pageRanking";
import { PAGE_TABLE, createPaletteEnv } from "./pageTable";

const t = i18n.global.t as unknown as TranslateFn;
const view = { render: () => null };
// The license tag each destination route carries in the app, which the table reads to lock a row.
const LICENSED: Record<string, string> = { reports: "reports", alertList: "alerts" };
const original = { cloud: config.isCloud, enterprise: config.isEnterprise };

const allNames = new Set<string>(
  [
    ...PAGE_TABLE.map((spec) => spec.route.name),
    "home",
    "logs",
    "traces",
    "alertList",
    "alertDestinations",
    "alertTemplates",
    "alertLibrary",
    "sloList",
    "settings",
    "iam",
    "ingestion",
    "dashboards",
    "reports",
    "rum",
    "synthetics",
    "productAnalytics",
    "billings",
  ].filter(Boolean),
);

function routerWith(names: Iterable<string>): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [...names].map((name) => ({
      name,
      path: name === "correlationSettings" ? "/correlation/:tab?" : `/${name}`,
      component: view,
      meta: LICENSED[name] ? { licenseFeature: LICENSED[name] } : {},
    })),
  });
}

const link = (name: string, extra: Partial<NavItem> = {}): NavItem => ({
  name,
  title: raw(name),
  icon: "home",
  link: `/${name}`,
  ...extra,
});

const RAIL = [
  "home",
  "logs",
  "traces",
  "alertList",
  "sloList",
  "dashboards",
  "reports",
  "rum",
  "synthetics",
  "productAnalytics",
  "ingestion",
  "iam",
  "settings",
  "billings",
];

function gateContext(over: Partial<NavGateContext> = {}): NavGateContext {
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
  context?: Partial<NavGateContext>;
  zoConfig?: Record<string, any>;
  links?: NavItem[];
  names?: Iterable<string>;
  homeAi?: { visible: boolean; locked: boolean };
  integrations?: { name: string; label: I18nText; keywords: string[] }[];
  flat?: boolean;
}

function pagesFor(setup: Setup = {}): PalettePage[] {
  const context = gateContext(setup.context);
  config.isEnterprise = context.isEnterprise ? "true" : "false";
  config.isCloud = context.isCloud ? "true" : "false";
  const zoConfig = { meta_org: "acme", ...setup.zoConfig };
  context.features = zoConfig.features ?? {};
  const featureContext = buildFeatureGateContext(zoConfig);
  const env = createPaletteEnv(
    context,
    featureContext,
    zoConfig,
    setup.homeAi ?? { visible: true, locked: false },
  );
  return palettePages(
    setup.links ?? RAIL.map((name) => link(name)),
    !!setup.flat,
    context,
    featureContext,
    routerWith(setup.names ?? allNames),
    "acme",
    t,
    { env, integrations: setup.integrations },
  );
}

const byId = (pages: PalettePage[], id: string) => pages.find((page) => page.id === id);

beforeEach(() => {
  config.isCloud = "false";
  config.isEnterprise = "true";
});
afterEach(() => {
  config.isCloud = original.cloud;
  config.isEnterprise = original.enterprise;
});

describe("page table rows", () => {
  it("labels a row Parent › Child and keeps top-level links plain", () => {
    const pages = pagesFor({ zoConfig: { cipher_keys_enabled: true } });
    expect(byId(pages, "cipherKeys:")?.name).toBe("Settings › Cipher Keys");
    expect(byId(pages, "home:")?.name).toBe("home");
    expect(byId(pages, "serviceAccounts:")?.name).toBe("IAM › Service Accounts");
  });

  it("puts a nav child under its rail group title, not under its own name", () => {
    const pages = pagesFor({
      links: ["alertList", "sloList", "home"].map((name) => link(name)),
    });
    expect(byId(pages, "sloList:")?.name).toBe("Reliability › SLOs");
    expect(byId(pages, "alertList:")?.name).toBe("Reliability › All Alerts");
  });

  it("opens a tab through its query and Correlation settings through a route param", () => {
    const pages = pagesFor();
    expect(byId(pages, "alertList:scheduled")?.route).toMatchObject({
      name: "alertList",
      query: { org_identifier: "acme", tab: "scheduled" },
    });
    expect(byId(pages, "infraHosts:view=dependencies")?.route).toMatchObject({
      query: { view: "dependencies" },
    });
    expect(byId(pages, "synthetics:section=variables")?.route).toMatchObject({
      query: { section: "variables" },
    });
    expect(byId(pages, "correlationSettings::tab=service-discovery")?.route).toMatchObject({
      name: "correlationSettings",
      params: { tab: "service-discovery" },
    });
  });

  it("gives every row its own id", () => {
    const pages = pagesFor({
      zoConfig: {
        cipher_keys_enabled: true,
        online_evals_enabled: true,
        synthetics_private_locations_enabled: true,
      },
      context: { isMeta: true },
    });
    const ids = pages.map((page) => page.id);
    expect(ids).toEqual(
      expect.arrayContaining(["alertList:scheduled", "cipherKeys:", "dbmDeadlocks:", "about:"]),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(pageId({ name: "a", query: { tab: "x" } })).toBe("a:x");
    expect(pageId({ name: "a", query: { view: "x" } })).not.toBe(
      pageId({ name: "a", query: { tab: "x" } }),
    );
    expect(pageId({ name: "a", params: { tab: "x" } })).not.toBe(
      pageId({ name: "a", query: { tab: "x" } }),
    );
  });

  it("lists one row for the Traces page and keeps the default tab's name as a keyword", () => {
    const pages = pagesFor({
      links: ["home", "traces"].map((name) =>
        link(name, name === "traces" ? { title: raw("Traces") } : {}),
      ),
    });
    const ids = pages.map((page) => page.id);
    expect(ids).toContain("traces:");
    expect(ids).not.toContain("traces:spans");
    expect(ids).toContain("traces:traces");
    expect(byId(pages, "traces:")?.keywords).toEqual([t("traces.spansTab")]);
  });

  it("folds a landing page into its parent's row instead of listing it twice", () => {
    const pages = pagesFor();
    expect(byId(pages, "general:")).toBeUndefined();
    expect(byId(pages, "users:")).toBeUndefined();
    expect(byId(pages, "recommended:")).toBeUndefined();
    expect(byId(pages, "settings:")?.keywords).toContain(t("settings.generalLabel"));
    expect(byId(pages, "iam:")?.keywords).toContain(t("iam.basicUsers"));
  });

  it("lists nothing from the table in Security mode or before the rail is ready", () => {
    expect(pagesFor({ flat: true }).map((page) => page.id)).toEqual(RAIL.map((name) => `${name}:`));
    expect(pagesFor({ links: [] })).toEqual([]);
  });

  it("lists only the destinations whose route is registered", () => {
    const pages = pagesFor({
      names: ["home", "settings", "cipherKeys"],
      zoConfig: { cipher_keys_enabled: true },
    });
    expect(pages.map((page) => page.id)).toEqual(
      expect.arrayContaining(["cipherKeys:", "home:", "settings:"]),
    );
    expect(pages.some((page) => page.id.startsWith("roles:"))).toBe(false);
  });

  it("uses a real label and a registered icon for every table row", () => {
    const labels = (key: string) => key.split(".").reduce<any>((node, part) => node?.[part], enUS);
    for (const spec of PAGE_TABLE) {
      if (spec.titleKey) expect(typeof labels(spec.titleKey), spec.titleKey).toBe("string");
      expect(spec.icon in iconRegistry, `${spec.route.name} icon ${spec.icon}`).toBe(true);
    }
  });
});

describe("page table gates", () => {
  it("hides every row under a parent whose rail link an admin hid", () => {
    const links = RAIL.filter((name) => name !== "settings").map((name) => link(name));
    expect(
      pagesFor({ links, zoConfig: { cipher_keys_enabled: true } }).some(
        (p) => p.id === "cipherKeys:",
      ),
    ).toBe(false);
    const hidden = pagesFor({
      context: { hiddenMenus: new Set(["iam"]) },
      links: RAIL.map((name) => link(name)),
    });
    expect(hidden.filter((page) => page.id.startsWith("serviceAccounts:"))).toEqual([]);
  });

  it("hides a row whose own route name an admin hid", () => {
    const pages = pagesFor({
      context: { hiddenMenus: new Set(["cipherKeys"]) },
      zoConfig: { cipher_keys_enabled: true },
    });
    expect(byId(pages, "cipherKeys:")).toBeUndefined();
    expect(byId(pages, "secrets:")?.id).toBe("secrets:");
  });

  it("drops rows under a parent link the user may not see, such as IAM for a non-admin", () => {
    const links = RAIL.map((name) => link(name, name === "iam" ? { display: false } : {}));
    const ids = pagesFor({ links }).map((page) => page.id);
    expect(ids.filter((id) => id.startsWith("roles:") || id.startsWith("groups:"))).toEqual([]);
    expect(ids).not.toContain("iam:");
  });

  it("marks a row the license locks and drops one the license hides", () => {
    const locked = pagesFor({ zoConfig: { features: { rbac: "locked" } } });
    expect(byId(locked, "roles:")?.licenseLocked).toBe(true);
    expect(byId(locked, "groups:")?.licenseLocked).toBe(true);
    const hidden = pagesFor({ zoConfig: { features: { rbac: "hidden", mcp: "hidden" } } });
    expect(byId(hidden, "roles:")).toBeUndefined();
    expect(byId(hidden, "mcpServer:")).toBeUndefined();
    const tabsLocked = pagesFor({ zoConfig: { features: { reports: "locked" } } });
    expect(byId(tabsLocked, "reports:cached")?.licenseLocked).toBe(true);
  });

  it("carries the parent rail link's lock onto its table rows", () => {
    const links = RAIL.map((name) =>
      link(name, name === "logs" ? { locked: true, licenseLocked: true } : {}),
    );
    const pages = pagesFor({ links });
    expect(byId(pages, "searchHistory:")?.locked).toBe(true);
    expect(byId(pages, "searchHistory:")?.licenseLocked).toBe(true);
    expect(byId(pagesFor(), "searchHistory:")?.locked).toBeUndefined();
    expect(byId(pagesFor(), "searchHistory:")?.licenseLocked).toBeUndefined();
  });

  it("locks an edition-gated row instead of hiding it where the build merely lacks the feature", () => {
    const pages = pagesFor({
      context: { isEnterprise: false, isCloud: true },
      zoConfig: { rbac_enabled: false },
    });
    expect(byId(pages, "roles:")?.locked).toBe(true);
    const oss = pagesFor({ context: { isEnterprise: false, isCloud: false } });
    expect(byId(oss, "roles:")).toBeUndefined();
    expect(byId(oss, "regexPatterns:")).toBeUndefined();
  });

  it("hides service accounts when the server turns them off", () => {
    expect(byId(pagesFor(), "serviceAccounts:")?.id).toBe("serviceAccounts:");
    expect(
      byId(pagesFor({ zoConfig: { service_account_enabled: false } }), "serviceAccounts:"),
    ).toBeUndefined();
  });

  it("lists the meta-org pages only for the meta org, as Settings and IAM do", () => {
    const meta = ["quota:", "nodes:", "license:", "queryManagement:", "passwordPolicy:"];
    const other = pagesFor({ context: { isMeta: false } }).map((page) => page.id);
    for (const id of ["quota:", "nodes:", "license:"]) expect(other).not.toContain(id);
    const inMeta = pagesFor({ context: { isMeta: true } }).map((page) => page.id);
    for (const id of meta.slice(0, 3)) expect(inMeta).toContain(id);
    const noMetaConfigured = pagesFor({
      context: { isMeta: true },
      zoConfig: { meta_org: "" },
    }).map((page) => page.id);
    expect(noMetaConfigured).not.toContain("quota:");
  });

  it("lists cloud-only pages only on cloud", () => {
    expect(byId(pagesFor(), "orgDomainMapping:")).toBeUndefined();
    expect(byId(pagesFor(), "invitations:")).toBeUndefined();
    const cloud = pagesFor({ context: { isCloud: true, isEnterprise: false } });
    expect(byId(cloud, "orgDomainMapping:")?.id).toBe("orgDomainMapping:");
    expect(byId(cloud, "invitations:")?.id).toBe("invitations:");
    expect(byId(cloud, "billing_group:")?.id).toBe("billing_group:");
  });

  it("needs the server's flag for cipher keys and the private locations tab", () => {
    expect(byId(pagesFor(), "cipherKeys:")).toBeUndefined();
    expect(byId(pagesFor({ zoConfig: { cipher_keys_enabled: true } }), "cipherKeys:")?.id).toBe(
      "cipherKeys:",
    );
    expect(byId(pagesFor(), "synthetics:section=private")).toBeUndefined();
    expect(
      byId(
        pagesFor({ zoConfig: { synthetics_private_locations_enabled: true } }),
        "synthetics:section=private",
      )?.id,
    ).toBe("synthetics:section=private");
  });

  it("hides the Anomaly tab on a build that has the feature off, and shows it locked", () => {
    expect(
      byId(pagesFor({ zoConfig: { build_type: "enterprise" } }), "alertList:anomalyDetection"),
    ).toBeUndefined();
    expect(
      byId(
        pagesFor({ zoConfig: { build_type: "enterprise", anomaly_detection_enabled: true } }),
        "alertList:anomalyDetection",
      )?.id,
    ).toBe("alertList:anomalyDetection");
    const locked = pagesFor({
      zoConfig: { build_type: "enterprise", features: { anomaly_detection: "locked" } },
    });
    expect(byId(locked, "alertList:anomalyDetection")?.licenseLocked).toBe(true);
  });

  it("locks the Anomaly tab on an OSS backend behind an enterprise UI, and unlocks it once enabled", () => {
    const oss = byId(
      pagesFor({ zoConfig: { build_type: "opensource" } }),
      "alertList:anomalyDetection",
    );
    expect(oss?.locked).toBe(true);
    const enabled = byId(
      pagesFor({ zoConfig: { build_type: "opensource", anomaly_detection_enabled: true } }),
      "alertList:anomalyDetection",
    );
    expect(enabled?.id).toBe("alertList:anomalyDetection");
    expect(enabled?.locked).toBeUndefined();
  });

  it("shows the enterprise-only database tabs only where the build has them", () => {
    const enterprise = pagesFor({ zoConfig: { database_monitoring_enabled: true } });
    expect(byId(enterprise, "dbmDeadlocks:")?.id).toBe("dbmDeadlocks:");
    expect(byId(enterprise, "dbmMetrics:")?.id).toBe("dbmMetrics:");
    const oss = pagesFor({ context: { isEnterprise: false } });
    expect(byId(oss, "dbmDeadlocks:")).toBeUndefined();
    expect(byId(oss, "dbmMetrics:")?.id).toBe("dbmMetrics:");
    const off = pagesFor({ context: { databaseMonitoring: false } });
    expect(byId(off, "dbmMetrics:")).toBeUndefined();
  });

  it("follows the Fleet rule of its page", () => {
    expect(byId(pagesFor(), "fleet:tab=fleets")).toBeUndefined();
    expect(byId(pagesFor(), "fleet:fleets")?.id).toBe("fleet:fleets");
    expect(byId(pagesFor({ context: { fleetEnabled: false } }), "fleet:fleets")).toBeUndefined();
  });

  it("lists the Home agent tab as the Home page does, locked when the license locks it", () => {
    const shown = { visible: true, locked: false };
    expect(byId(pagesFor({ homeAi: shown }), "home:ai")?.licenseLocked).toBeUndefined();
    expect(
      byId(pagesFor({ homeAi: { visible: false, locked: false } }), "home:ai"),
    ).toBeUndefined();
    expect(
      byId(pagesFor({ homeAi: { visible: true, locked: true } }), "home:ai")?.licenseLocked,
    ).toBe(true);
  });

  it("builds the AI Observability rows from the section list the page itself uses", () => {
    const pages = pagesFor({
      links: [...RAIL, "aiObservability"].map((name) => link(name)),
      names: [...allNames, "aiObservability"],
      zoConfig: { online_evals_enabled: true, model_pricing_enabled: true },
    });
    for (const section of AI_OBSERVABILITY_SECTIONS.filter((s) => s.key !== "llmInsights"))
      expect(
        pages.some((page) => page.route && (page.route as any).name === section.routeName),
        section.key,
      ).toBe(true);
    const off = pagesFor({
      links: [...RAIL, "aiObservability"].map((name) => link(name)),
      names: [...allNames, "aiObservability"],
      zoConfig: { online_evals_enabled: false },
    }).map((page) => page.id);
    expect(off).not.toContain("llmProviders:");
    expect(off).not.toContain("aiQueues:");
    expect(off).not.toContain("modelPricing:");
    expect(off).toContain("aiSessions:");
  });

  it("lists ingestion integrations from the search index under Data sources", () => {
    const pages = pagesFor({
      names: [...allNames, "ingestFromKubernetes"],
      integrations: [
        { name: "ingestFromKubernetes", label: raw("Kubernetes"), keywords: ["k8s"] },
        { name: "ingestNotRegistered", label: raw("Nope"), keywords: [] },
      ],
    });
    const row = byId(pages, "ingestFromKubernetes:");
    expect(row?.name).toBe("Data sources › Kubernetes");
    expect(row?.keywords).toEqual(["k8s"]);
    expect(byId(pages, "ingestNotRegistered:")).toBeUndefined();
  });

  it("lists nothing under a parent whose link is absent, whatever the gates say", () => {
    const ids = pagesFor({ links: ["home", "logs"].map((name) => link(name)) }).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(["home:overview", "searchHistory:"]));
    for (const id of ["cipherKeys:", "roles:", "alertList:scheduled", "reports:cached"])
      expect(ids).not.toContain(id);
    expect(ids.filter((id) => id.startsWith("synthetics:"))).toEqual([]);
  });

  it("hides a parent-less group's rows when an admin hides the page that opens it", () => {
    const ids = pagesFor({
      context: {
        hiddenMenus: new Set(["dbmDatabases", "fleet", "infraHosts", "aiFactoryOverview"]),
      },
    }).map((p) => p.id);
    for (const id of [
      "dbmMetrics:",
      "fleet:fleets",
      "infraHosts:view=dependencies",
      "aiFactoryFleet:",
    ])
      expect(ids).not.toContain(id);
  });

  it.each(["onCallResponses", "onCallTeams", "onCallRouting", "onCallMine"])(
    "hides the On-Call rows when an admin hides %s",
    (hidden) => {
      const shown = pagesFor().map((p) => p.id);
      expect(shown).toEqual(expect.arrayContaining(["onCallPolicies:", "onCallRouting:signals"]));
      const ids = pagesFor({ context: { hiddenMenus: new Set([hidden]) } }).map((p) => p.id);
      expect(ids).not.toContain("onCallPolicies:");
      expect(ids).not.toContain("onCallRouting:signals");
    },
  );

  it("hides the About rows when an admin hides About", () => {
    expect(pagesFor().map((p) => p.id)).toEqual(
      expect.arrayContaining(["about:", "connectedApps:"]),
    );
    const ids = pagesFor({ context: { hiddenMenus: new Set(["about"]) } }).map((p) => p.id);
    expect(ids).not.toContain("about:");
    expect(ids).not.toContain("connectedApps:");
  });

  it("lists no two rows that land on the same destination", () => {
    const pages = pagesFor({
      zoConfig: {
        cipher_keys_enabled: true,
        online_evals_enabled: true,
        synthetics_private_locations_enabled: true,
      },
      context: { isMeta: true },
    });
    // The Correlation settings page opens its Discovered services tab when no tab is named.
    const destination = (page: PalettePage) => {
      const route = page.route as { name: string; params?: object; query?: Record<string, string> };
      const { org_identifier: _org, ...query } = route.query ?? {};
      const params =
        route.name === "correlationSettings" && !("tab" in (route.params ?? {}))
          ? { tab: "services" }
          : (route.params ?? {});
      return JSON.stringify([route.name, params, query]);
    };
    const keys = pages.filter((page) => page.route).map(destination);
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
    expect(byId(pages, "correlationSettings::tab=services")).toBeUndefined();
    expect(byId(pages, "correlationSettings:")?.id).toBe("correlationSettings:");
  });
});

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const REAL_RAIL: [string, string][] = [
  ["home", "menu.home"],
  ["logs", "menu.search"],
  ["traces", "menu.traces"],
  ["alertList", "menu.alerts"],
  ["sloList", "menu.slos"],
  ["streams", "menu.streams"],
  ["pipeline", "menu.pipeline"],
  ["ingestion", "menu.ingestion"],
  ["dashboards", "menu.dashboard"],
  ["reports", "menu.report"],
  ["rum", "menu.rum"],
  ["synthetics", "menu.synthetic"],
  ["productAnalytics", "menu.productAnalytics"],
  ["iam", "menu.iam"],
  ["settings", "menu.settings"],
];
const REAL_HOSTS = ["onCallResponses", "onCallTeams", "onCallMine", "alertCalibration", "fleet"];

describe("typed query ranking over the real page table", () => {
  const typed = (query: string) => {
    const pages = pagesFor({
      links: REAL_RAIL.map(([name, key]) =>
        link(name, { title: raw(t(key as never) as unknown as string) }),
      ),
      names: [...allNames, ...REAL_HOSTS],
      zoConfig: { cipher_keys_enabled: true },
      context: { isMeta: true },
    });
    return rankMatches(pages, query, fold).slice(0, MATCHED_ROW_CAP);
  };

  it("opens the Settings landing row first for settings, not a tab that shares the word", () => {
    expect(typed("settings")[0].id).toBe("settings:");
  });

  it("opens the alerts list first for alerts, not a tab of it", () => {
    expect(typed("alerts")[0].id).toBe("alertList:");
  });

  it.each([
    ["quota", ["quota:"]],
    ["token", ["ingestionTokens:", "syntheticsTokens:"]],
    ["template", ["alertTemplates:"]],
    ["history", ["reports:history", "searchHistory:", "alertHistory:"]],
    ["destination", ["alertTemplates:", "alertDestinations:", "pipelineDestinations:"]],
    ["cipher", ["cipherKeys:"]],
    ["roles", ["roles:"]],
  ])("keeps the intuitive rows first for %s", (query, first) => {
    expect(
      typed(query)
        .map((page) => page.id)
        .slice(0, 3),
    ).toEqual(first);
  });

  it("keeps the section's own rail row ahead of its table rows and of another section's leaf", () => {
    const ids = typed("settings").map((page) => page.id);
    expect(ids.slice(0, 2)).toEqual(["settings:", "iam:"]);
    expect(ids).not.toContain("alertCalibrationSettings:");
    expect(typed("alerts").map((page) => page.id)).toEqual(
      expect.arrayContaining(["alertList:scheduled"]),
    );
  });
});
