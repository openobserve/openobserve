import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import config from "@/aws-exports";
import i18n, { loadSecurityMessages } from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import enSecurity from "@/locales/languages/security/en-US.json";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { NavGateContext, NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { iconRegistry } from "@/lib/core/Icon/OIcon.icons";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import {
  AI_OBSERVABILITY_SECTIONS,
  AI_OBSERVABILITY_TABBED_ITEMS,
} from "@/composables/shared/useAIObservabilityRoutes";
import { PUBLIC_LINKS_FOLDER_ID } from "@/utils/dashboard/pseudoFolders";
import { ingestionSearchIndex } from "@/utils/ingestionSearchIndex";
import { extraIngestionPages } from "./ingestionPages";
import { palettePages, pageId, type PalettePage } from "./palettePages";
import { MATCHED_ROW_CAP, foldText as fold, rankMatches } from "./pageRanking";
import { PAGE_TABLE, createPaletteEnv, type PaletteEnvOptions } from "./pageTable";
import { OPTION_ROWS } from "./optionRows";
import { CREATION_ACTIONS } from "./creationActions";
import { gt } from "@/types/i18n";
import type { RichCardContent } from "@/components/ingestion/setupCard/types";
import postgresCard from "@/components/ingestion/setupCard/content/postgres";
import mysqlCard from "@/components/ingestion/setupCard/content/mysql";
import mariadbCard from "@/components/ingestion/setupCard/content/mariadb";
import sqlServerCard from "@/components/ingestion/setupCard/content/sqlServer";
import mongodbCard from "@/components/ingestion/setupCard/content/mongodb";
import clickhouseCard from "@/components/ingestion/setupCard/content/clickhouse";
import oracleCard from "@/components/ingestion/setupCard/content/oracle";
import { awsIntegrations } from "@/utils/awsIntegrations";
import { PROVIDER_TYPES } from "@/enterprise/components/onlineEvals/forms/ProviderFormPage.schema";
import { JOB_PRESETS } from "@/components/iam/roles/jobPresets";
import { isStartFrom } from "@/components/iam/roles/AddRole.schema";
import { CREATE_INTENT, PAGE_INTENT } from "./searchIntent";
import { securityNavLinks } from "@/utils/security/nav";

const t = i18n.global.t as unknown as TranslateFn;
const view = { render: () => null };
// The license tag each destination route carries in the app, which the table reads to lock a row.
const LICENSED: Record<string, string> = { reports: "reports", alertList: "alerts" };
const original = { cloud: config.isCloud, enterprise: config.isEnterprise };

const allNames = new Set<string>(
  [
    ...PAGE_TABLE.map((spec) => spec.route.name),
    ...OPTION_ROWS.map((option) => option.route ?? option.host.split(":")[0]),
    "logstreams",
    "infraKubernetes",
    "metrics",
    "addSlo",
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
  options?: PaletteEnvOptions;
  isPaywalled?: (_to: unknown) => boolean;
  homeDashboard?: { folderId: string; dashboardId: string; label: I18nText } | null;
}

function pagesFor(setup: Setup = {}): PalettePage[] {
  const context = gateContext(setup.context);
  config.isEnterprise = context.isEnterprise ? "true" : "false";
  config.isCloud = context.isCloud ? "true" : "false";
  const zoConfig = { meta_org: "acme", usage_enabled: true, ...setup.zoConfig };
  context.features = zoConfig.features ?? {};
  const featureContext = buildFeatureGateContext(zoConfig);
  const env = createPaletteEnv(
    context,
    featureContext,
    zoConfig,
    setup.homeAi ?? { visible: true, locked: false },
    setup.options,
  );
  return palettePages(
    setup.links ?? RAIL.map((name) => link(name)),
    !!setup.flat,
    context,
    featureContext,
    routerWith(setup.names ?? allNames),
    "acme",
    t,
    {
      env,
      integrations: setup.integrations,
      isPaywalled: setup.isPaywalled,
      homeDashboard: setup.homeDashboard,
    },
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
    expect(byId(pages, "traces:")?.keywords).toContain(t("traces.spansTab"));
    // Traces opens the default Spans mode and Traces › Traces the Traces mode, so both stay.
    expect(byId(pages, "traces:")?.route).toMatchObject({ name: "traces" });
    expect((byId(pages, "traces:")?.route as { query: object }).query).not.toHaveProperty("tab");
    expect(byId(pages, "traces:traces")?.route).toMatchObject({ query: { tab: "traces" } });
  });

  it("folds a landing page into its parent's row instead of listing it twice", () => {
    const pages = pagesFor();
    expect(byId(pages, "recommended:")).toBeUndefined();
    expect(byId(pages, "ingestion:")?.keywords).toContain(t("ingestion.recommendedLabel"));
    expect(byId(pages, "correlationSettings::tab=services")).toBeUndefined();
    expect(byId(pages, "correlationSettings:")?.keywords).toContain(
      t("settings.correlation.discoveredServicesTab"),
    );
  });

  it("lists nothing before the rail is ready", () => {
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
    const labels = (key: string) =>
      key.split(".").reduce<any>((node, part) => node?.[part], { ...enUS, ...enSecurity });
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

  it("gives every locked or license-locked row a reason, naming the feature where it is known", () => {
    const setups: Setup[] = [
      { zoConfig: { features: { rbac: "locked" } } },
      { zoConfig: { features: { reports: "locked" } } },
      {
        zoConfig: {
          build_type: "enterprise",
          features: { anomaly_detection: "locked" },
          feature_names: { anomaly_detection: "Anomaly detection" },
        },
      },
      { context: { isEnterprise: false, isCloud: true }, zoConfig: { rbac_enabled: false } },
      { links: RAIL.map((name) => link(name, name === "logs" ? { licenseLocked: true } : {})) },
    ];
    for (const setup of setups) {
      const pages = pagesFor(setup);
      const locked = pages.filter((page) => page.locked || page.licenseLocked);
      expect(locked.length).toBeGreaterThan(0);
      expect(locked.filter((page) => !page.lockedMessage).map((page) => page.id)).toEqual([]);
    }
    const anomaly = byId(pagesFor(setups[2]), "alertList:anomalyDetection");
    expect(String(anomaly?.lockedMessage)).toBe("Locked: needs Anomaly detection");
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

  it("lists Public dashboards under Dashboards only while the server has public links on", () => {
    const id = `dashboards:folder=${PUBLIC_LINKS_FOLDER_ID}`;
    expect(byId(pagesFor(), id)).toBeUndefined();
    const page = byId(pagesFor({ zoConfig: { public_dashboards_enabled: true } }), id);
    expect(page?.route).toMatchObject({
      name: "dashboards",
      query: { folder: PUBLIC_LINKS_FOLDER_ID },
    });
    expect(page?.name).toContain(enUS.dashboard.publicLinks.pageTitle);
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

  it("shows the row that opens the Alerts list among the first three for alert", () => {
    expect(
      typed("alert")
        .map((page) => page.id)
        .slice(0, 3),
    ).toContain("alertList:");
  });

  it("opens the alerts list first for alerts, not a tab of it", () => {
    expect(typed("alerts")[0].id).toBe("alertList:");
  });

  it.each([
    // The page's field rows follow it, as loose matches on the page's own name.
    ["quota", ["quota:", "quota:field=quota_org", "quota:field=quota_tabs&quota_tab=api-limits"]],
    [
      "token",
      ["ingestionTokens:", "syntheticsTokens:", "ingestionTokens:action=add&field=splunk_token"],
    ],
    ["template", ["alertTemplates:"]],
    ["history", ["reports:history", "searchHistory:", "alertHistory:"]],
    ["destination", ["alertDestinations:", "alertTemplates:", "pipelineDestinations:"]],
    ["cipher", ["cipherKeys:"]],
    // The role preset rows follow, as loose matches that rank below the page itself.
    ["roles", ["roles:", "roles:startFrom=readonly", "roles:startFrom=dbm"]],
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

describe("pages that only the meta org shows", () => {
  const settingsIds = [
    "query_management:",
    "nodes:",
    "license:",
    "passwordPolicy:",
    "announcementBanners:",
    "domainManagement:",
    "syntheticsLocations:",
    "quota:",
  ];
  const away = { context: { isMeta: false }, options: { metaOrg: "_meta" } };

  it("lists each one in another org with the meta org as its target", () => {
    const pages = pagesFor(away);
    for (const id of settingsIds) {
      const page = byId(pages, id);
      expect(page, id).toBeDefined();
      expect(page?.metaOrg).toBe("_meta");
      expect(page?.route).toMatchObject({ query: { org_identifier: "_meta" } });
    }
    expect(byId(pages, "cipherKeys:")?.metaOrg).toBeUndefined();
  });

  it("lists the cloud-only org and user management the same way", () => {
    const pages = pagesFor({ ...away, context: { isMeta: false, isCloud: true } });
    for (const id of ["orgnizationManagement:", "userManagement:"])
      expect(byId(pages, id)?.metaOrg, id).toBe("_meta");
  });

  it("keeps them hidden for a user who is not in the meta org", () => {
    const ids = pagesFor({ context: { isMeta: false } }).map((page) => page.id);
    for (const id of settingsIds) expect(ids).not.toContain(id);
  });

  it("lists them as plain rows inside the meta org", () => {
    const pages = pagesFor({ context: { isMeta: true }, options: { metaOrg: "_meta" } });
    for (const id of ["nodes:", "license:", "quota:"]) {
      expect(byId(pages, id)).toBeDefined();
      expect(byId(pages, id)?.metaOrg).toBeUndefined();
      expect(byId(pages, id)?.route).toMatchObject({ query: { org_identifier: "acme" } });
    }
  });

  it("keeps them hidden when no meta org is configured", () => {
    const ids = pagesFor({
      context: { isMeta: false },
      zoConfig: { meta_org: "" },
    }).map((page) => page.id);
    for (const id of settingsIds) expect(ids).not.toContain(id);
  });

  it("does not list a page the meta org hides either", () => {
    const ids = pagesFor({
      ...away,
      context: { isEnterprise: false, isMeta: false },
    }).map((page) => page.id);
    expect(ids).not.toContain("license:");
  });

  it("applies the meta org's own admin role to the IAM page it opens", () => {
    const denied = pagesFor({ ...away, options: { metaOrg: "_meta", metaOrgAdmin: false } });
    expect(byId(denied, "quota:")).toBeUndefined();
    expect(byId(denied, "license:")?.metaOrg).toBe("_meta");
  });
});

describe("Settings rows main gates by role or flag", () => {
  const enabled = { support_sessions_enabled: true };

  it("lists Support sessions only in the meta org of an enterprise build with the flag on", () => {
    const row = (over: Partial<Setup>) => byId(pagesFor(over), "supportSessions:");
    expect(row({ context: { isMeta: true }, zoConfig: enabled })?.name).toBe(
      "Settings › Support sessions",
    );
    expect(row({ context: { isMeta: true } })).toBeUndefined();
    expect(row({ context: { isMeta: false }, zoConfig: enabled })).toBeUndefined();
    expect(
      row({ context: { isMeta: true, isEnterprise: false }, zoConfig: enabled }),
    ).toBeUndefined();
  });

  it("opens Support sessions in the meta org from another org, as the other meta pages do", () => {
    const page = byId(
      pagesFor({ context: { isMeta: false }, zoConfig: enabled, options: { metaOrg: "_meta" } }),
      "supportSessions:",
    );
    expect(page?.metaOrg).toBe("_meta");
  });

  it("lists Secrets in the meta org only for a known org admin", () => {
    const secrets = (options?: PaletteEnvOptions) =>
      byId(pagesFor({ context: { isMeta: true }, options }), "secrets:");
    expect(secrets({ adminKnown: true })).toBeDefined();
    expect(secrets({ orgAdmin: true })).toBeUndefined();
    expect(secrets()).toBeUndefined();
  });

  it("lists Secrets in an ordinary org whatever the role", () => {
    expect(byId(pagesFor({ context: { isMeta: false } }), "secrets:")).toBeDefined();
  });

  it("does not offer a non-admin Secrets in the meta org from another org", () => {
    const options = { metaOrg: "_meta", adminKnown: true, metaAdminKnown: false };
    const page = byId(pagesFor({ context: { isMeta: false }, options }), "secrets:");
    expect(page?.metaOrg).toBeUndefined();
  });
});

describe("page table additions", () => {
  const withMore = (...names: string[]) => [...RAIL, ...names].map((name) => link(name));

  it("lists the URL-addressable tabs under the page that reads them", () => {
    const ids = pagesFor({ links: withMore("streams") }).map((page) => page.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "alertInsights:frequency",
        "alertInsights:correlation",
        "alertInsights:quality",
        "autoresolve:saved",
        "autoresolve:runs",
        "telemetryAdvisor:logs",
        "telemetryAdvisor:ignored",
        "telemetryAdvisorSettings:",
        "mcpServer:connected",
        "mcpServer:policy",
        "dashboardTvPlaylist:",
      ]),
    );
    expect(byId(pagesFor(), "alertInsights:")?.keywords).toContain(
      t("alerts.insights.tabs.overview"),
    );
    expect(byId(pagesFor(), "alertInsights:overview")).toBeUndefined();
  });

  it("heads the Insights tab rows with Alert Insights, which a typed Alert Insights opens first", () => {
    const pages = pagesFor({ links: withMore("streams") });
    expect(byId(pages, "alertInsights:")?.name).toBe("Alerts › Alert Insights");
    expect(byId(pages, "alertInsights:frequency")?.name).toBe("Alert Insights › Frequency & Dedup");
    expect(byId(pages, "alertInsights:correlation")?.name).toBe(
      "Alert Insights › Errors & Storms Detection",
    );
    expect(byId(pages, "alertInsights:quality")?.name).toBe("Alert Insights › Alert Quality");
    expect(rankMatches(pages, "alert insights", fold)[0].id).toBe("alertInsights:");
    expect(byId(pages, "alertList:")?.sections).not.toContain("Alert Insights");
  });

  it("lists the AutoObserve tabs only while its rail link is present", () => {
    expect(pagesFor().map((p) => p.id)).not.toContain("autoobserve:coverage");
    const links = [...RAIL, "autoobserve"].map((name) => link(name));
    const ids = pagesFor({ links, names: [...allNames, "autoobserve"] }).map((p) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "autoobserve:coverage",
        "autoobserve:activity",
        "autoobserve:policy",
      ]),
    );
  });

  it("follows the flags of the pages that host the tabs", () => {
    const off = pagesFor({
      links: withMore("streams"),
      context: { autoresolveEnabled: false, telemetryAdvisorEnabled: false },
    }).map((p) => p.id);
    expect(off).not.toContain("autoresolve:saved");
    expect(off).not.toContain("telemetryAdvisor:logs");
    expect(off).not.toContain("telemetryAdvisorSettings:");
    const oss = pagesFor({ context: { isEnterprise: false, isCloud: false } }).map((p) => p.id);
    expect(oss).not.toContain("mcpServer:connected");
    expect(
      pagesFor({ context: { isEnterprise: false, isCloud: true } }).map((p) => p.id),
    ).toContain("mcpServer:policy");
  });

  it("hides the Alert calibration rows when an admin hides Alert calibration", () => {
    const shown = pagesFor().map((p) => p.id);
    expect(shown).toEqual(
      expect.arrayContaining(["alertCalibrationRuns:", "alertCalibrationSettings:"]),
    );
    const ids = pagesFor({ context: { hiddenMenus: new Set(["alertCalibration"]) } }).map(
      (p) => p.id,
    );
    expect(ids).not.toContain("alertCalibrationRuns:");
    expect(ids).not.toContain("alertCalibrationSettings:");
  });

  it("hides Pipelines › History and Backfill together when an admin hides pipelines", () => {
    const links = withMore("pipeline");
    const shown = pagesFor({ links }).map((p) => p.id);
    expect(shown).toEqual(expect.arrayContaining(["pipelineHistory:", "pipelineBackfill:"]));
    const ids = pagesFor({ links, context: { hiddenMenus: new Set(["pipelines"]) } }).map(
      (p) => p.id,
    );
    expect(ids).not.toContain("pipelineHistory:");
    expect(ids).not.toContain("pipelineBackfill:");
  });
});

describe("page table roles", () => {
  const iamIds = [
    "serviceAccounts:",
    "ingestionTokens:",
    "roles:",
    "groups:",
    "mcpServer:connected",
  ];

  it("lists the IAM rows only unless the org role is known not to be admin", () => {
    for (const id of iamIds) expect(byId(pagesFor(), id), id).toBeDefined();
    const ids = pagesFor({ options: { orgAdmin: false } }).map((p) => p.id);
    for (const id of iamIds) expect(ids).not.toContain(id);
    expect(ids).toContain("cipherKeys:".replace("cipherKeys", "organizationSettings"));
  });
});

describe("where a locked row opens", () => {
  const dest = (page: PalettePage | undefined) => (page?.route as { name: string }).name;

  it("sends an edition-locked row to the enterprise features page, as the rail does", () => {
    const pages = pagesFor({
      context: { isEnterprise: false, isCloud: true },
      zoConfig: { rbac_enabled: false },
    });
    const roles = byId(pages, "roles:");
    expect(roles?.locked).toBe(true);
    expect(dest(roles)).toBe("enterpriseFeatures");
    expect((roles?.route as { query: Record<string, string> }).query.org_identifier).toBe("acme");
    const links = RAIL.map((name) =>
      link(name, name === "logs" ? { locked: true, lockedMessage: raw("Needs enterprise") } : {}),
    );
    expect(dest(byId(pagesFor({ links }), "logs:"))).toBe("enterpriseFeatures");
  });

  it("keeps a license-locked row on its own page, which shows the lock itself", () => {
    const pages = pagesFor({ zoConfig: { features: { rbac: "locked" } } });
    expect(byId(pages, "roles:")?.licenseLocked).toBe(true);
    expect(dest(byId(pages, "roles:"))).toBe("roles");
    const links = RAIL.map((name) => link(name, name === "logs" ? { licenseLocked: true } : {}));
    expect(dest(byId(pagesFor({ links }), "logs:"))).toBe("logs");
  });

  it("sends a row that is both edition- and license-locked to the upgrade page, as the rail does", () => {
    const links = RAIL.map((name) =>
      link(name, name === "logs" ? { locked: true, licenseLocked: true } : {}),
    );
    expect(dest(byId(pagesFor({ links }), "logs:"))).toBe("enterpriseFeatures");
  });

  it("sends an edition-locked meta-org row to the upgrade page in the selected org, with no switch", () => {
    const links = RAIL.map((name) => link(name, name === "settings" ? { locked: true } : {}));
    const page = byId(
      pagesFor({ links, context: { isMeta: false }, options: { metaOrg: "_meta" } }),
      "license:",
    );
    expect(page?.locked).toBe(true);
    expect(page?.metaOrg).toBeUndefined();
    expect(page?.route).toMatchObject({
      name: "enterpriseFeatures",
      query: { org_identifier: "acme" },
    });
  });

  it("keeps a trial-paywalled row on its own page, which the route guard sends to the plans", () => {
    const pages = pagesFor({
      isPaywalled: (to) => (to as { name: string }).name === "reports",
    });
    expect(byId(pages, "reports:")?.locked).toBe(true);
    expect(dest(byId(pages, "reports:"))).toBe("reports");
  });

  it("keeps the row's own page where the build has no enterprise features page", () => {
    const pages = pagesFor({
      names: [...allNames].filter((name) => name !== "enterpriseFeatures"),
      context: { isEnterprise: false, isCloud: true },
      zoConfig: { rbac_enabled: false },
    });
    expect(dest(byId(pages, "roles:"))).toBe("roles");
  });
});

describe("trial paywall", () => {
  it("locks every row, rail or table, that the expired trial redirects", () => {
    const blocked = new Set(["reports", "cipherKeys", "alertHistory"]);
    const pages = pagesFor({
      zoConfig: { cipher_keys_enabled: true },
      isPaywalled: (to) => blocked.has((to as { name: string }).name),
    });
    for (const id of ["reports:", "cipherKeys:", "alertHistory:"]) {
      expect(byId(pages, id)?.locked, id).toBe(true);
      expect(byId(pages, id)?.lockedMessage, id).toBe(
        t("menu.trialPageNeedsPlan", { page: byId(pages, id)?.name }),
      );
    }
    expect(byId(pages, "logs:")?.locked).toBeUndefined();
  });

  it("does not lock a meta-org row for the selected org's trial", () => {
    const pages = pagesFor({
      context: { isMeta: false },
      options: { metaOrg: "_meta" },
      isPaywalled: () => true,
    });
    expect(byId(pages, "license:")?.locked).toBeUndefined();
  });
});

describe("Security mode", () => {
  const security = ["securityEvents", "securityAlerts"];
  const flatPages = (over: Partial<Setup> = {}) =>
    pagesFor({
      flat: true,
      links: security.map((name) => link(name)),
      names: [...allNames, ...security],
      zoConfig: { cipher_keys_enabled: true },
      options: { adminKnown: true },
      ...over,
    });

  it("adds the shared Home, Settings and IAM rows, and none of the observability ones", () => {
    const ids = flatPages().map((p) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "securityEvents:",
        "home:",
        "home:overview",
        "settings:",
        "cipherKeys:",
        "iam:",
        "roles:",
      ]),
    );
    for (const id of [
      "logs:",
      "searchHistory:",
      "alertList:scheduled",
      "dbmMetrics:",
      "reports:cached",
    ])
      expect(ids).not.toContain(id);
  });

  it("gates them as in the observability mode", () => {
    const hidden = flatPages({
      context: { hiddenMenus: new Set(["settings"]) },
    }).map((p) => p.id);
    expect(hidden).not.toContain("settings:");
    expect(hidden).not.toContain("cipherKeys:");
    const oss = flatPages({ context: { isEnterprise: false } }).map((p) => p.id);
    expect(oss).not.toContain("roles:");
    expect(flatPages({ options: { orgAdmin: false } }).map((p) => p.id)).not.toContain("roles:");
  });

  it("lists no IAM row unless the role is known to be admin, as the rail has no link to hide it", () => {
    for (const options of [{}, { adminKnown: false }, { orgAdmin: true, adminKnown: false }]) {
      const ids = flatPages({ options }).map((p) => p.id);
      expect(ids).not.toContain("iam:");
      expect(ids).not.toContain("roles:");
      expect(ids).not.toContain("quota:");
    }
    expect(flatPages().map((p) => p.id)).toContain("iam:");
  });

  it("names the shared pages like the observability rail does", () => {
    expect(byId(flatPages(), "settings:")?.name).toBe(t("menu.settings"));
    expect(byId(flatPages(), "iam:")?.name).toBe(t("menu.iam"));
  });
});

describe("locked messages", () => {
  it("carries the lock reason of a rail row and a table row", () => {
    const links = RAIL.map((name) =>
      name === "logs"
        ? link(name, { locked: true, lockedMessage: raw("Needs enterprise") })
        : link(name),
    );
    const pages = pagesFor({ links });
    expect(byId(pages, "logs:")?.lockedMessage).toBe("Needs enterprise");
  });
});

describe("ingestion rows built from the route table", () => {
  const extra = extraIngestionPages(t);
  const integrations = [...ingestionSearchIndex, ...extra];
  const names = [...allNames, ...integrations.map((item) => item.name)];

  it("lists the pages the search index lacks, labelled under Data sources", () => {
    const pages = pagesFor({ names, integrations });
    expect(byId(pages, "filebeat:")?.name).toBe("Data sources › Filebeat");
    expect(byId(pages, "prometheus:")?.name).toBe("Data sources › Prometheus");
    expect(byId(pages, "ingestLogsFromOtel:")?.name).toBe("Data sources › OTEL Collector (Logs)");
    expect(byId(pages, "ingestTracesFromOtel:")?.name).toBe(
      "Data sources › OTEL Collector (Traces)",
    );
    expect(byId(pages, "datadogAgentMetrics:")?.keywords).toEqual(["datadog", "metrics"]);
    for (const item of extra) expect(byId(pages, `${item.name}:`), item.name).toBeDefined();
  });

  it("repeats no row and no label a page already has", () => {
    const pages = pagesFor({ names, integrations });
    const ids = pages.map((page) => page.id);
    expect(new Set(ids).size).toBe(ids.length);
    const labels = pages.map((page) => page.name);
    expect(labels.filter((label, at) => labels.indexOf(label) !== at)).toEqual([]);
  });

  it("gives the profiles page the same license gate the route carries", () => {
    const pages = pagesFor({
      names,
      integrations,
      links: RAIL.filter((n) => n !== "ingestion").map((n) => link(n)),
    });
    expect(byId(pages, "filebeat:")).toBeUndefined();
  });
});

describe("option rows", () => {
  const integrations = [{ name: "frontendMonitoring", label: raw("RUM"), keywords: [] }];
  const optionPages = (over: Partial<Setup> = {}) =>
    pagesFor({
      links: [
        ...RAIL.map((name) => link(name)),
        link("streams"),
        link("metrics", { title: raw("Metrics") }),
      ],
      integrations,
      names: [...allNames, "frontendMonitoring"],
      ...over,
    });
  const rows = (pages: PalettePage[], host: string) =>
    pages.filter((page) => page.id.startsWith(host) && page.id !== host);
  const query = (page: PalettePage | undefined) =>
    (page?.route as { query: Record<string, string> }).query;

  it("names, for every option row, a host page the table lists", () => {
    const real = [
      ...ingestionSearchIndex,
      ...extraIngestionPages(t).filter(
        (item) => !ingestionSearchIndex.some((known) => known.name === item.name),
      ),
    ];
    const pages = optionPages({
      integrations: real,
      links: [
        ...RAIL,
        "streams",
        "metrics",
        "profiles",
        "aiObservability",
        "incidentList",
        "downtimes",
      ].map((name) => link(name)),
      names: [
        ...allNames,
        ...REAL_HOSTS,
        ...real.map((item) => item.name),
        "profiles",
        "aiObservability",
      ],
      context: { isMeta: true, isCloud: true, orgStorage: true },
      options: { adminKnown: true },
      zoConfig: {
        profiling_enabled: true,
        slack_enabled: true,
        cipher_keys_enabled: true,
        online_evals_enabled: true,
        support_sessions_enabled: true,
      },
    });
    const listed = new Set(pages.map((page) => page.id));
    const missing = [...new Set(OPTION_ROWS.map((option) => option.host))].filter(
      (host) => !listed.has(host),
    );
    expect(missing).toEqual([]);
  });

  it("lists every MCP client as 'MCP Server › Client' with the host's parent as sub text", () => {
    const pages = optionPages();
    const row = byId(pages, "mcpServer:client=antigravity");
    expect(row?.name).toBe("MCP Server › Antigravity");
    expect(row?.leaf).toBe("Antigravity");
    expect(row?.sub).toBe("IAM");
    expect(row?.table).toBe(true);
    expect(query(row)).toEqual({
      org_identifier: "acme",
      client: "antigravity",
      palette_intent: expect.any(String),
    });
    expect(row?.keywords).toContain("mcp");
    expect(rows(pages, "mcpServer:client=").map((p) => p.leaf)).toEqual([
      "Claude Code",
      "Codex",
      "Cursor",
      "VS Code",
      "Claude Desktop",
      "Windsurf",
      "ChatGPT",
      "Antigravity",
      "opencode",
      "OpenClaw",
      "Hermes",
    ]);
  });

  it("tags the rows whose host reads its param again with a nonce that is no part of the id", () => {
    const first = optionPages();
    const second = optionPages();
    const tagged = [
      "mcpServer:client=cursor",
      "frontendMonitoring:platform=ios",
      "addSlo:sli_type=alert",
      "logstreams:type=traces",
      "alertDestinations:action=add&type=jira",
      "alertInsights:frequency",
    ];
    for (const id of tagged) {
      const intent = query(byId(first, id)).palette_intent;
      expect(intent, id).toEqual(expect.any(String));
      expect(query(byId(second, id)).palette_intent, id).not.toBe(intent);
    }
    expect(query(byId(first, "infraKubernetes:view=pods")).palette_intent).toBeUndefined();
    expect(
      query(byId(first, "aiToolsets:action=add&preset=github")).palette_intent,
    ).toBeUndefined();
  });

  it("labels the rows that open a create form by the create command, keeping the host's parent as sub", () => {
    const pages = optionPages();
    expect(byId(pages, "addSlo:sli_type=count")?.sub).toBe("Reliability");
    expect(byId(pages, "aiToolsets:action=add&preset=github")?.sub).toBe("Settings");
    for (const [query, id] of [
      ["pagerduty", "alertDestinations:action=add&type=pagerduty"],
      ["slo time slice", "addSlo:sli_type=time_slice"],
      ["github toolset", "aiToolsets:action=add&preset=github"],
      ["github", "aiToolsets:action=add&preset=github"],
    ])
      expect(
        rankMatches(pages, query, fold).map((page) => page.id),
        query,
      ).toContain(id);
  });

  it("lists the toolset presets and the custom kinds under New toolset", () => {
    const pages = optionPages();
    const github = byId(pages, "aiToolsets:action=add&preset=github");
    expect(github?.name).toBe("New toolset › GitHub");
    expect(github?.sub).toBe("Settings");
    expect(query(github)).toEqual({ org_identifier: "acme", action: "add", preset: "github" });
    expect(byId(pages, "aiToolsets:action=add&kind=mcp")?.name).toBe("New toolset › Custom MCP");
    expect(byId(pages, "aiToolsets:action=add&kind=skill")?.name).toBe(
      "New toolset › Custom Skill",
    );
  });

  it("names exactly the presets config/prebuilt-ai-toolsets.json ships", () => {
    const shipped = JSON.parse(
      readFileSync(resolve(process.cwd(), "../config/prebuilt-ai-toolsets.json"), "utf8"),
    ).presets as { id: string; label: string }[];
    const listed = optionPages()
      .filter((page) => page.id.startsWith("aiToolsets:action=add&preset="))
      .map((page) => [query(page).preset, page.leaf]);
    expect(listed).toEqual(shipped.map((preset) => [preset.id, preset.label]));
  });

  it("lists the Kubernetes views under the Kubernetes page and opens them through ?view=", () => {
    const pages = optionPages();
    const pods = byId(pages, "infraKubernetes:view=pods");
    expect(pods?.name).toBe("Kubernetes › Pods");
    expect(pods?.sub).toBe("Infra");
    expect(query(pods)).toEqual({ org_identifier: "acme", view: "pods" });
    expect(rows(pages, "infraKubernetes:view=")).toHaveLength(14);
    expect(byId(pages, "infraKubernetes:view=dependencies")?.leaf).toBe("eBPF flows");
  });

  it("lists the RUM setup platforms under the RUM ingestion page", () => {
    const pages = optionPages();
    expect(byId(pages, "frontendMonitoring:platform=ios")?.name).toBe("RUM › iOS");
    expect(byId(pages, "frontendMonitoring:platform=ios")?.sub).toBe("Data sources");
    expect(rows(pages, "frontendMonitoring:platform=").map((p) => p.leaf)).toEqual([
      "Browser",
      "React Native",
      "Android",
      "iOS",
    ]);
  });

  it("lists the destination types, and the Slack app only where the server offers it", () => {
    const off = optionPages();
    const row = byId(off, "alertDestinations:action=add&type=pagerduty");
    expect(row?.name).toBe("New alert destination › PagerDuty");
    expect(row?.sub).toBe("Reliability");
    expect(row?.needsTemplate).toBe(true);
    expect(query(row)).toEqual({
      org_identifier: "acme",
      action: "add",
      type: "pagerduty",
      palette_intent: expect.any(String),
    });
    expect(byId(off, "alertDestinations:action=add&type=slack_app")).toBeUndefined();
    expect(rows(off, "alertDestinations:action=add&type=").map((p) => query(p).type)).toEqual([
      "slack",
      "pagerduty",
      "opsgenie",
      "servicenow",
      "jira",
      "msteams",
      "discord",
      "email",
      "custom",
    ]);
    const on = optionPages({ zoConfig: { slack_enabled: true } });
    expect(byId(on, "alertDestinations:action=add&type=slack_app")?.name).toBe(
      "New alert destination › Slack app",
    );
    expect(byId(on, "alertDestinations:action=add&type=slack")?.leaf).toBe("Slack webhook");
    const oss = optionPages({
      zoConfig: { slack_enabled: true },
      context: { isEnterprise: false, isCloud: false },
    });
    expect(byId(oss, "alertDestinations:action=add&type=slack_app")).toBeUndefined();
  });

  it("lists the SLO types, opening the create form with ?sli_type=", () => {
    const row = byId(optionPages(), "addSlo:sli_type=time_slice");
    expect(row?.name).toBe("New SLO › Time slice");
    expect(row?.sub).toBe("Reliability");
    expect(row?.route).toMatchObject({ name: "addSlo", query: { sli_type: "time_slice" } });
    expect(rows(optionPages(), "addSlo:sli_type=")).toHaveLength(3);
  });

  it("lists every role preset the Add role form offers under New role", () => {
    const pages = optionPages();
    const listed = rows(pages, "roles:startFrom=").map((page) => query(page).startFrom);
    expect(listed).toEqual([
      "readonly",
      "dbm",
      "k8s",
      "rum_viewer",
      "rum_editor",
      ...JOB_PRESETS.map((preset) => preset.id),
    ]);
    for (const id of listed) expect(isStartFrom(id), id).toBe(true);
    expect(byId(pages, "roles:startFrom=soc_analyst")?.name).toBe("New role › SOC Analyst");
    expect(byId(pages, "roles:startFrom=readonly")?.sub).toBe("IAM");
    expect(query(byId(pages, "roles:startFrom=dbm"))).toEqual({
      org_identifier: "acme",
      startFrom: "dbm",
    });
  });

  it("lists each AWS service tile under AWS and filters the page to that tile alone through ?search=", () => {
    const pages = optionPages({
      names: [...allNames, "frontendMonitoring", "AWSConfig"],
      integrations: [{ name: "AWSConfig", label: raw("AWS"), keywords: [] }],
    });
    const listed = awsIntegrations.filter((tile) => !tile.comingSoon);
    expect(rows(pages, "AWSConfig:search=").map((page) => query(page).search)).toEqual(
      listed.map((tile) => tile.displayName),
    );
    for (const page of rows(pages, "AWSConfig:search="))
      expect(query(page).palette_intent, page.id).toEqual(expect.any(String));
    // The same filter the AWS page applies to its tiles.
    const shown = (term: string) =>
      awsIntegrations.filter((tile) =>
        [tile.displayName, t(tile.descriptionKey), tile.name].some((text) =>
          String(text).toLowerCase().includes(term.toLowerCase()),
        ),
      );
    for (const tile of listed)
      expect(
        shown(tile.displayName).map((x) => x.id),
        tile.id,
      ).toEqual([tile.id]);
  });

  it("lists each managed hosting under its database and names only tabs the setup cards really have", () => {
    const hosts = ["postgres", "mysql", "mariadb", "sqlserver", "mongodb", "clickhouse", "oracle"];
    const pages = optionPages({
      names: [...allNames, "frontendMonitoring", ...hosts],
      integrations: hosts.map((name) => ({ name, label: raw(name), keywords: [] })),
    });
    const subs = { url: "u", org: "o", token: "k" };
    const cards: Record<string, RichCardContent> = {
      postgres: postgresCard(subs, gt),
      mysql: mysqlCard(subs, gt),
      mariadb: mariadbCard(subs, gt),
      sqlserver: sqlServerCard(subs, gt),
      mongodb: mongodbCard(subs, gt),
      clickhouse: clickhouseCard(subs, gt),
      oracle: oracleCard(subs, gt),
    };
    const listed = pages.filter((page) =>
      hosts.some((name) => page.id.startsWith(`${name}:hosting=`)),
    );
    expect(listed.length).toBeGreaterThanOrEqual(18);
    for (const page of listed) {
      const route = page.route as { name: string; query: Record<string, string> };
      const tab = cards[route.name].hostings?.find((hosting) => hosting.id === route.query.hosting);
      expect(tab, page.id).toBeDefined();
      expect(String(page.leaf), page.id).toBe(String(tab!.label ?? gt(tab!.labelKey!)));
    }
    for (const page of listed)
      expect(query(page).palette_intent, page.id).toEqual(expect.any(String));
    expect(byId(pages, "postgres:hosting=rds")?.name).toContain("Amazon RDS");
    expect(byId(pages, "postgres:hosting=self-hosted")).toBeUndefined();
  });

  it("lists the Profiles views under Profiles, each with a fresh nonce for the page to read", () => {
    const withProfiles = {
      links: [...RAIL.map((name) => link(name)), link("profiles")],
      zoConfig: { profiling_enabled: true },
    };
    const first = optionPages(withProfiles);
    const views = rows(first, "profiles:view=");
    expect(views.map((page) => query(page).view)).toEqual([
      "top",
      "flame",
      "tree",
      "sandwich",
      "compare",
    ]);
    const second = optionPages(withProfiles);
    expect(query(byId(first, "profiles:view=flame")).palette_intent).toEqual(expect.any(String));
    expect(query(byId(second, "profiles:view=flame")).palette_intent).not.toBe(
      query(byId(first, "profiles:view=flame")).palette_intent,
    );
  });

  it("lists each LLM provider type under New LLM provider, in the order the form offers them", () => {
    const pages = optionPages({
      links: [...RAIL, "aiObservability"].map((name) => link(name)),
      zoConfig: { online_evals_enabled: true },
    });
    const listed = rows(pages, "llmProviders:action=add&provider_type=");
    expect(listed.map((page) => query(page).provider_type)).toEqual(
      PROVIDER_TYPES.map((type) => type.value),
    );
    const claude = byId(pages, "llmProviders:action=add&provider_type=anthropic");
    expect(claude?.name).toBe("New LLM provider › Anthropic");
    expect(query(claude).palette_intent).toEqual(expect.any(String));
  });

  it("lists External vaults under Secrets, and each vault provider under New external vault", () => {
    const pages = optionPages();
    const tab = byId(pages, "secrets:backends");
    expect(tab?.route).toMatchObject({ name: "secrets", query: { tab: "backends" } });
    expect(query(tab).palette_intent).toEqual(expect.any(String));
    const listed = rows(pages, "secrets:action=add&provider=").map((page) => query(page).provider);
    expect(listed).toEqual(["aws", "gcp", "azure"]);
    const row = byId(pages, "secrets:action=add&provider=gcp&tab=backends");
    expect(row?.name).toBe("New external vault › GCP Secret Manager");
    expect(query(row)).toMatchObject({ tab: "backends", action: "add", provider: "gcp" });
  });

  it("lists the stream types, with Profiles only while profiling is on, locked as its license is", () => {
    const pages = optionPages();
    expect(byId(pages, "logstreams:type=metrics")?.name).toBe("Streams › Metrics");
    expect(byId(pages, "logstreams:type=metrics")?.sub).toBe("Data");
    expect(byId(pages, "logstreams:type=profiles")).toBeUndefined();
    const profiling = optionPages({ zoConfig: { profiling_enabled: true } });
    expect(byId(profiling, "logstreams:type=profiles")?.licenseLocked).toBeUndefined();
    const locked = optionPages({
      zoConfig: { profiling_enabled: true, features: { continuous_profiling: "locked" } },
    });
    expect(byId(locked, "logstreams:type=profiles")?.licenseLocked).toBe(true);
    expect(byId(locked, "logstreams:type=profiles")?.locked).toBe(true);
    expect(String(byId(locked, "logstreams:type=profiles")?.lockedMessage)).not.toBe("");
    const named = optionPages({
      zoConfig: {
        profiling_enabled: true,
        features: { continuous_profiling: "locked" },
        feature_names: { continuous_profiling: "Continuous profiling" },
      },
    });
    expect(String(byId(named, "logstreams:type=profiles")?.lockedMessage)).toBe(
      "Locked: needs Continuous profiling",
    );
    expect(rows(pages, "logstreams:type=").map((p) => p.leaf)).toEqual([
      "Logs",
      "Metrics",
      "Traces",
      "Metadata",
    ]);
  });

  it("lists the tabs of Domain management and Metrics through the pages' own selectors", () => {
    const pages = optionPages({ context: { isCloud: true, isEnterprise: false } });
    expect(rows(pages, "usage:").map((p) => query(p).tab)).toEqual([
      "trends",
      "budget",
      "estimation",
    ]);
    expect(byId(pages, "metrics:mode=workspace")?.name).toBe("Metrics › Favorites");
    expect(query(byId(pages, "metrics:mode=visualize"))).toEqual({
      org_identifier: "acme",
      mode: "visualize",
    });
    expect(byId(pages, "orgDomainMapping:signin")?.name).toBe(
      "Domain management › Sign-in methods",
    );
    expect(byId(pages, "orgDomainMapping:signin")?.sub).toBe("Settings");
    expect(rows(pages, "orgDomainMapping:").map((p) => query(p).tab)).toEqual([
      "linked",
      "mappings",
      "signin",
      "access",
    ]);
    const selfHosted = optionPages();
    expect(rows(selfHosted, "orgDomainMapping:")).toEqual([]);
  });

  it("opens the Domain management link requests tab only in the meta org", () => {
    const base = { context: { isCloud: true, isEnterprise: false } };
    const ids = (over: Partial<Setup>) => optionPages({ ...base, ...over }).map((page) => page.id);
    expect(ids({})).toContain("orgDomainMapping:mappings");
    expect(ids({})).not.toContain("orgDomainMapping:requests");
    expect(ids({ context: { ...base.context, isMeta: true } })).toContain(
      "orgDomainMapping:requests",
    );
  });

  it("lists an option only while its host page is listed, with the host's gates", () => {
    expect(optionPages().filter((p) => p.id.startsWith("mcpServer:client="))).toHaveLength(11);
    expect(optionPages().filter((p) => p.id.startsWith("infraKubernetes:view="))).toHaveLength(14);
    expect(
      optionPages({ context: { hiddenMenus: new Set(["iam"]) } }).filter((p) =>
        p.id.startsWith("mcpServer:client="),
      ),
    ).toEqual([]);
    expect(
      optionPages({ zoConfig: { features: { mcp: "hidden" } } }).filter((p) =>
        p.id.startsWith("mcpServer:client="),
      ),
    ).toEqual([]);
    expect(
      optionPages({ options: { orgAdmin: false } }).filter((p) =>
        p.id.startsWith("mcpServer:client="),
      ),
    ).toEqual([]);
    expect(
      optionPages({ context: { hiddenMenus: new Set(["infraKubernetes"]) } }).filter((p) =>
        p.id.startsWith("infraKubernetes:view="),
      ),
    ).toEqual([]);
    const locked = optionPages({ zoConfig: { features: { mcp: "locked" } } });
    expect(byId(locked, "mcpServer:client=cursor")?.licenseLocked).toBe(true);
  });

  it("follows the host into the meta org and under the expired-trial paywall", () => {
    const away = {
      context: { isMeta: false },
      options: { metaOrg: "_meta" },
      zoConfig: { meta_org: "_meta" },
    };
    const pages = optionPages(away);
    expect(byId(pages, "mcpServer:client=cursor")?.metaOrg).toBeUndefined();
    const blocked = optionPages({
      isPaywalled: (to) => (to as { name: string }).name === "aiToolsets",
    });
    expect(byId(blocked, "aiToolsets:action=add&preset=github")?.locked).toBe(true);
    expect(byId(blocked, "mcpServer:client=cursor")?.locked).toBeUndefined();
  });

  it("repeats no id, label or destination across the option rows", () => {
    const pages = optionPages({
      context: { isCloud: true },
      zoConfig: { slack_enabled: true, profiling_enabled: true },
    });
    const options = pages.filter((page) => OPTION_ROWS.some((o) => o.host === pageHostOf(page)));
    expect(new Set(options.map((p) => p.id)).size).toBe(options.length);
    expect(new Set(options.map((p) => String(p.name))).size).toBe(options.length);
    expect(options.length).toBeGreaterThan(60);
  });
});

function pageHostOf(page: PalettePage): string {
  const name = (page.route as { name: string }).name;
  return OPTION_ROWS.find((o) => `${o.route ?? o.host.split(":")[0]}` === name)?.host ?? "";
}

describe("intent keywords", () => {
  const rail: [string, string][] = [
    ...REAL_RAIL,
    ["incidentList", "menu.incidents"],
    ["metrics", "menu.metrics"],
    ["billings", "menu.billings"],
  ];
  // The AI cards come from content fetched at build time, so a checkout that has it lists more of them.
  const realIntegrations = [
    ...ingestionSearchIndex.filter((item) => item.parentTab !== "ai-integrations"),
    ...extraIngestionPages(t).filter(
      (item) => !ingestionSearchIndex.some((known) => known.name === item.name),
    ),
  ];
  const intentPages = pagesFor({
    integrations: realIntegrations,
    links: [
      ...rail.map(([name, key]) =>
        link(name, { title: raw(t(key as never) as unknown as string) }),
      ),
      link("downtimes", { title: raw("Downtimes") }),
      link("aiObservability"),
      ...securityNavLinks(t).map((item) => link(item.name)),
    ],
    names: [
      ...allNames,
      ...securityNavLinks(t).map((item) => item.name),
      ...REAL_HOSTS,
      ...realIntegrations.map((item) => item.name),
      "aiObservability",
      "downtimes",
      "incidentList",
      "infraKubernetes",
      "pipelines",
      "functionList",
    ],
    zoConfig: {
      cipher_keys_enabled: true,
      slack_enabled: true,
      support_sessions_enabled: true,
      online_evals_enabled: true,
    },
    context: { isMeta: true, isCloud: true, orgStorage: true },
    options: { adminKnown: true, billing: { org: "acme", provider: "stripe" } },
  });
  const top = (query: string, count = 1) =>
    rankMatches(intentPages, query, fold)
      .slice(0, count)
      .map((page) => page.id);

  it.each([
    ["cursor", "mcpServer:client=cursor"],
    ["vscode", "mcpServer:client=vscode"],
    ["windsurf", "mcpServer:client=windsurf"],
    ["chatgpt", "mcpServer:client=chatgpt"],
    ["codex", "mcpServer:client=codex"],
    ["antigravity", "mcpServer:client=antigravity"],
    ["mcp", "mcpServer:"],
    ["model context protocol", "mcpServer:"],
    ["api key", "serviceAccounts:"],
    ["credentials", "serviceAccounts:"],
    ["passcode", "ingestionTokens:"],
    ["invite", "invitations:"],
    ["teammate", "invitations:"],
    ["sso", "domainManagement:"],
    ["saml", "domainManagement:"],
    ["oidc", "domainManagement:"],
    ["ttl", "logstreams:"],
    ["escalation", "onCallPolicies:"],
    ["oncall", "onCallResponses:"],
    ["password", "passwordPolicy:"],
    ["encryption", "cipherKeys:"],
    ["pii", "regexPatterns:"],
    ["k8s", "infraKubernetes:"],
    ["alarm", "alertList:"],
    ["outage", "incidentList:"],
    ["mute", "downtimes:"],
    ["uptime", "synthetics:"],
    ["error budget", "sloList:"],
    ["latency", "traces:"],
    ["promql", "metrics:"],
    ["invoice", "invoice_history:"],
    ["etl", "pipelines:"],
    ["vrl", "functionList:"],
    ["rbac", "roles:"],
    ["rate limit", "quota:"],
    ["bucket", "storageSettings:field=storage_bucket_name"],
    ["send data", "ingestion:"],
    ["release", "about:"],
    ["build info", "about:"],
    ["data retention", "organizationSettings:field=data_retention"],
    ["claude desktop", "mcpServer:client=claudeDesktop"],
  ])("puts the row people mean first for %s", (query, id) => {
    expect(top(query)).toEqual([id]);
  });

  // A page or integration whose own label carries the word outranks a row that only has it as a keyword.
  it.each([
    ["claude", "mcpServer:client=claudeCode", 3, "two Claude integrations are labelled Claude"],
    ["claude code", "mcpServer:client=claudeCode", 2, "the Claude Code integration is labelled so"],
    ["workspace", "organizations:", 2, "Google Workspace is labelled Workspace"],
    ["tenant", "organizations:", 2, "AI Factory Tenants is labelled Tenants"],
    ["build", "about:", 2, "Buildkite is labelled Build"],
    ["retention", "logstreams:", 7, "the retention days rows are labelled Retention"],
  ])("lists the row people mean within the top few for %s", (query, id, count) => {
    expect(top(query, count)).toContain(id);
  });

  it("matches the extra words by word start, so ttl no longer finds Quotas through throttle", () => {
    expect(top("ttl", 3)).toEqual(["logstreams:", "organizationSettings:field=data_retention"]);
    expect(top("syslog", 3)).toEqual(["syslogNg:"]);
  });

  it("lists the SLOs page first for slo, with its option rows in the top five", () => {
    expect(top("slo")).toEqual(["sloList:"]);
    expect(top("slo", 5)).toEqual(expect.arrayContaining(["addSlo:sli_type=count"]));
  });

  it("keeps a page's own label ahead of intent words, so retention still lists Streams", () => {
    expect(top("retention", 7)).toEqual([
      "productAnalyticsRetention:",
      "organizationSettings:field=data_retention",
      "organizationSettings:field=retention_logs",
      "organizationSettings:field=retention_metrics",
      "organizationSettings:field=retention_traces",
      "organizationSettings:field=retention_profiles",
      "logstreams:",
    ]);
    expect(top("ttl", 3)).not.toContain("quota:");
  });

  it("finds Policy and Connected apps through the mcp topic, naming the page they belong to", () => {
    const ids = top("mcp", 20);
    expect(ids.slice(0, 3)).toEqual(["mcpServer:", "mcpServer:connected", "mcpServer:policy"]);
    expect(ids).toContain("mcpServer:client=hermes");
    const policy = byId(intentPages, "mcpServer:policy");
    expect(policy?.topics).toContain("mcp");
    expect(policy?.topicSub).toBe("MCP Server");
  });

  it("lists the Kubernetes views with the Kubernetes page for the kubernetes topic", () => {
    const ids = top("kubernetes", 20);
    expect(ids[0]).toBe("infraKubernetes:");
    expect(ids).toContain("infraKubernetes:view=pods");
  });

  it("resolves every id of the page and create intent tables to a row", () => {
    const stale = Object.keys(PAGE_INTENT).filter((id) => !byId(intentPages, id));
    expect(stale).toEqual([]);
    const actions = new Set(CREATION_ACTIONS.map((action) => action.id));
    expect(Object.keys(CREATE_INTENT).filter((id) => !actions.has(id as never))).toEqual([]);
  });

  it("keeps words that only flood or misspell out of the intent keywords", () => {
    const keywords = (id: string) => byId(intentPages, id)?.keywords ?? [];
    expect(keywords("mcpServer:")).not.toContain("mpc");
    expect(keywords("license:")).not.toContain("licence");
    for (const id of ["mcpServer:", "mcpServer:client=cursor", "mcpServer:client=claudeCode"])
      expect(keywords(id), id).not.toContain("agent");
    expect(keywords("infraKubernetes:view=pods")).not.toContain("cluster");
    expect(keywords("infraKubernetes:view=pods")).toContain("k8s");
  });

  it("keeps the intent words on rows of the table, the rail and the options, in one place", () => {
    expect(byId(intentPages, "serviceAccounts:")?.keywords).toContain("api key");
    expect(byId(intentPages, "logstreams:")?.keywords).toContain("retention");
    expect(byId(intentPages, "mcpServer:client=cursor")?.keywords).toContain("mcp");
  });
});

describe("AI Observability rows reach every rail item and tab", () => {
  const aiPages = (zoConfig: Record<string, any> = {}, over: Partial<Setup> = {}) =>
    pagesFor({
      links: [...RAIL, "aiObservability"].map((name) => link(name)),
      names: [...allNames, "aiObservability"],
      zoConfig: { online_evals_enabled: true, model_pricing_enabled: true, ...zoConfig },
      ...over,
    });
  const find = (pages: PalettePage[], query: string, count = MATCHED_ROW_CAP) =>
    rankMatches(pages, query, fold)
      .slice(0, count)
      .map((page) => page.id);
  const sectionId = (section: (typeof AI_OBSERVABILITY_SECTIONS)[number]) =>
    pageId(
      section.tabQuery
        ? { name: section.routeName, query: { tab: section.tabQuery } }
        : { name: section.routeName },
    );

  it("lists Insights as its own row, labelled by the page's own nav label, with no gate", () => {
    for (const edition of [{ isEnterprise: false }, { isEnterprise: true }, { isCloud: true }]) {
      const row = byId(aiPages({}, { context: edition }), "aiLLMInsights:");
      expect(row?.name, JSON.stringify(edition)).toBe("AI Observability › Insights");
      expect(row?.locked).toBeUndefined();
    }
  });

  it.each(["insight", "insights", "ai insights", "llm insights"])(
    "surfaces AI Observability › Insights for %s",
    (query) => {
      expect(find(aiPages(), query)).toContain("aiLLMInsights:");
      expect(find(aiPages({}, { context: { isEnterprise: false } }), query)).toContain(
        "aiLLMInsights:",
      );
    },
  );

  it("puts AI Observability › Insights first for ai insights and llm insights", () => {
    expect(find(aiPages(), "ai insights")[0]).toBe("aiLLMInsights:");
    expect(find(aiPages(), "llm insights")[0]).toBe("aiLLMInsights:");
  });

  it("lists a row for every section the page itself lists, at the route and tab it opens", () => {
    const pages = aiPages();
    for (const section of AI_OBSERVABILITY_SECTIONS) {
      const row = byId(pages, sectionId(section));
      expect(row, section.key).toBeDefined();
      const label =
        section.key === "budgets" ? t("commandPalette.aiBudgetAlerts") : t(section.labelKey);
      expect(row?.name, section.key).toBe(`AI Observability › ${label}`);
      expect(row?.route, section.key).toMatchObject({
        name: section.routeName,
        ...(section.tabQuery ? { query: { tab: section.tabQuery } } : {}),
      });
    }
  });

  it("carries each tab group's name on the tabs it holds, as the page's tab strip words it", () => {
    const pages = aiPages();
    for (const section of AI_OBSERVABILITY_SECTIONS.filter((s) => s.tabOf)) {
      const group = t(AI_OBSERVABILITY_TABBED_ITEMS[section.tabOf!].labelKey);
      expect(byId(pages, sectionId(section))?.keywords, section.key).toContain(group);
      expect(find(pages, String(group)), `${section.key} by ${group}`).toContain(
        sectionId(section),
      );
    }
  });

  it.each([
    ["agents", ["aiAgentGraph:", "aiAgentBehavior:"]],
    ["cost", ["aiBudgets:", "aiUsers:"]],
    ["usage", ["aiBudgets:", "aiUsers:"]],
    ["budget", ["aiBudgets:"]],
    ["spend", ["aiBudgets:"]],
    ["cost & usage", ["aiBudgets:", "aiUsers:"]],
    ["evaluations", ["aiEvaluations:quality", "aiEvaluations:jobs"]],
    ["evaluation", ["aiEvaluations:quality", "aiEvaluations:jobs"]],
  ])("finds the tab-group word %s on the right AI Observability rows", (query, ids) => {
    expect(find(aiPages(), query, 20)).toEqual(expect.arrayContaining(ids));
  });

  it("drops the evaluation tabs from the word search while online evaluations are off", () => {
    const off = find(aiPages({ online_evals_enabled: false }), "evaluations", 20);
    expect(off).not.toContain("aiEvaluations:quality");
    expect(off).not.toContain("aiEvaluations:jobs");
  });

  it("lists no AI Observability row when the rail has no AI link", () => {
    const none = pagesFor({ zoConfig: { online_evals_enabled: true } }).map((page) => page.id);
    expect(none).not.toContain("aiLLMInsights:");
    expect(none).not.toContain("aiBudgets:");
  });
});

describe("Settings and IAM rows reach the tabs and sections that have a URL", () => {
  const settingsPages = (over: Partial<Setup> = {}) =>
    pagesFor({
      links: [...REAL_RAIL, ["billings", "menu.billings"]].map(([name, key]) =>
        link(name, { title: raw(t(key as never) as unknown as string) }),
      ),
      names: [...allNames, ...REAL_HOSTS],
      options: { adminKnown: true },
      ...over,
      zoConfig: { cipher_keys_enabled: true, support_sessions_enabled: true, ...over.zoConfig },
    });
  const first = (pages: PalettePage[], query: string, count = 1) =>
    rankMatches(pages, query, fold)
      .slice(0, count)
      .map((page) => page.id);

  it.each([
    ["general", "general:", "Settings › General Settings"],
    ["general settings", "general:", "Settings › General Settings"],
    ["users", "users:", "IAM › Users"],
  ])("lands %s on a row that is labelled for it", (query, id, name) => {
    const pages = settingsPages();
    expect(first(pages, query)).toEqual([id]);
    expect(byId(pages, id)?.name).toBe(name);
    expect(byId(pages, id)?.route).toMatchObject({ name: id.split(":")[0] });
  });

  it("lists Users only to a member known to be an admin, as the IAM rows are", () => {
    expect(byId(settingsPages({ options: { orgAdmin: false } }), "users:")).toBeUndefined();
    expect(byId(settingsPages(), "users:")).toBeDefined();
  });

  it("answers to Discovered Services on the Correlation row and lists Name review as a view", () => {
    const pages = settingsPages();
    expect(first(pages, "discovered services")).toEqual(["correlationSettings:"]);
    const review = byId(pages, "correlationSettings:view=name-review&:tab=services");
    expect(review?.name).toBe("Settings › Name review");
    expect(review?.route).toMatchObject({
      name: "correlationSettings",
      params: { tab: "services" },
      query: { org_identifier: "acme", view: "name-review" },
    });
    expect(first(pages, "name review")).toEqual([review?.id]);
    const oss = settingsPages({ context: { isEnterprise: false } }).map((page) => page.id);
    expect(oss).not.toContain(review?.id);
  });

  it("lists Shared OAuth apps only to a known admin of the meta org, or a member who can reach it", () => {
    const id = "aiToolsets:view=shared_apps";
    const meta = settingsPages({ context: { isMeta: true } });
    expect(byId(meta, id)?.name).toBe("Settings › Shared OAuth apps");
    expect(byId(meta, id)?.route).toMatchObject({
      name: "aiToolsets",
      query: { org_identifier: "acme", view: "shared_apps" },
    });
    expect(first(meta, "shared oauth apps")).toEqual([id]);
    expect(byId(settingsPages(), id)).toBeUndefined();
    expect(
      byId(settingsPages({ context: { isMeta: true }, options: { adminKnown: false } }), id),
    ).toBeUndefined();
    const member = settingsPages({ options: { adminKnown: true, metaOrg: "acme-meta" } });
    expect(byId(member, id)?.metaOrg).toBe("acme-meta");
  });

  it("lists Logs › Search History only while usage reporting is on, as the page shows it", () => {
    expect(
      byId(settingsPages({ zoConfig: { usage_enabled: true } }), "searchHistory:"),
    ).toBeDefined();
    expect(
      byId(settingsPages({ zoConfig: { usage_enabled: false } }), "searchHistory:"),
    ).toBeUndefined();
    expect(
      byId(settingsPages({ zoConfig: { usage_enabled: undefined } }), "searchHistory:"),
    ).toBeUndefined();
  });

  it.each(["query history", "past queries", "recent searches", "searches"])(
    "finds Search History for %s, and no other row ahead of it",
    (query) => {
      const pages = settingsPages({ zoConfig: { usage_enabled: true } });
      expect(first(pages, query)).toEqual(["searchHistory:"]);
    },
  );

  it.each([
    ["usage trends", "usage:trends"],
    ["usage budget", "usage:budget"],
    ["usage estimation", "usage:estimation"],
  ])("opens the Billing usage tab for %s", (query, id) => {
    const pages = settingsPages();
    expect(first(pages, query)).toEqual([id]);
    expect(byId(pages, id)?.route).toMatchObject({
      name: "usage",
      query: { org_identifier: "acme", tab: id.split(":")[1] },
    });
  });
});

describe("Settings and IAM pages answer to the words their own labels use", () => {
  const rail = [...REAL_RAIL, ["billings", "menu.billings"]].map(([name, key]) =>
    link(name, { title: raw(t(key as never) as unknown as string) }),
  );
  const build = (context: Partial<NavGateContext>) =>
    pagesFor({
      links: rail,
      names: [...allNames, ...REAL_HOSTS],
      context,
      options: { adminKnown: true },
      zoConfig: { cipher_keys_enabled: true, support_sessions_enabled: true, usage_enabled: true },
    });
  const enterprise = build({ isMeta: true });
  const cloud = build({ isMeta: true, isCloud: true, orgStorage: true });
  const top = (pages: PalettePage[], query: string, count: number) =>
    rankMatches(pages, query, fold)
      .slice(0, count)
      .map((page) => page.id);

  it.each([
    ["scrape", "general:"],
    ["scrap", "general:"],
    ["interval", "general:"],
    ["scrape interval", "general:"],
    ["max series", "general:"],
    ["accent color", "general:"],
    ["dark mode", "general:"],
    ["trace id", "organizationSettings:"],
    ["span id", "organizationSettings:"],
    ["usage stream", "organizationSettings:"],
    ["remote destination", "pipelineDestinations:"],
    ["root access", "supportSessions:"],
    ["troubleshooting", "supportSessions:"],
    ["service identity", "correlationSettings:"],
    ["probe locations", "syntheticsLocations:"],
    ["import locations", "syntheticsLocations:"],
    ["org memory", "aiMemory:"],
    ["memories", "aiMemory:"],
    ["private agent", "syntheticsTokens:"],
    ["o2syn", "syntheticsTokens:"],
    ["rotate default", "syntheticsTokens:"],
    ["paid features", "enterpriseFeatures:"],
    ["locked features", "enterpriseFeatures:"],
  ])("lists the row people mean within the top three for %s", (query, id) => {
    expect(top(enterprise, query, 3)).toContain(id);
  });

  it.each([
    ["sso blocklist", "userManagement:"],
    ["block state", "userManagement:"],
    ["extend trial", "orgnizationManagement:"],
    ["contract", "orgnizationManagement:"],
    ["usage limits", "orgnizationManagement:"],
    ["ai credits", "orgnizationManagement:"],
  ])("lists the cloud row people mean within the top three for %s", (query, id) => {
    expect(top(cloud, query, 3)).toContain(id);
  });

  it("lists the service identity page within the top five for workload, after the Workloads rows", () => {
    expect(top(enterprise, "workload", 5)).toContain("correlationSettings:");
  });

  it("puts General Settings, or one of its own field rows, first for scrape, scrap and interval", () => {
    for (const query of ["scrape", "scrap", "interval", "scrape interval"])
      expect(top(enterprise, query, 1)[0], query).toMatch(/^general:/);
  });

  it("keeps these words on the pages that carry them, not on a neighbour", () => {
    const keywords = (id: string) => byId(enterprise, id)?.keywords ?? [];
    expect(keywords("general:")).toContain("scrape interval");
    expect(keywords("organizationSettings:")).not.toContain("scrape interval");
    expect(keywords("pipelineDestinations:")).toContain("remote destination");
    expect(keywords("alertDestinations:")).not.toContain("remote destination");
  });
});

describe("pages of the other product", () => {
  beforeAll(async () => {
    await loadSecurityMessages("en-us");
  });
  const SEC = securityNavLinks(t);
  const secLinks = (extra: Partial<NavItem> = {}) =>
    SEC.map((item) => link(item.name, { title: item.title, ...extra }));
  const crossNames = [...allNames, ...SEC.map((item) => item.name)];
  const obs = (over: Partial<Setup> = {}) =>
    pagesFor({
      links: [...RAIL.map((name) => link(name)), ...secLinks()],
      names: crossNames,
      ...over,
    });
  const sec = (over: Partial<Setup> = {}) =>
    pagesFor({
      flat: true,
      links: [...secLinks(), ...RAIL.map((name) => link(name))],
      names: crossNames,
      options: { adminKnown: true },
      ...over,
    });
  const find = (pages: PalettePage[], query: string, count = 12) =>
    rankMatches(pages, query, fold)
      .slice(0, count)
      .map((page) => page.id);

  it("lists every Security page in the observability palette, labelled by its product", () => {
    const pages = obs();
    for (const item of SEC)
      expect(byId(pages, `${item.name}:`)?.name, item.name).toBe(`Security › ${item.title}`);
  });

  it.each([
    ["detections", "securityDetections:"],
    ["cases", "securityCases:"],
    ["mitre", "securityMitre:"],
    ["ueba", "securityUEBA:"],
    ["threat", "securityIntel:"],
    ["entities", "securityEntities:"],
    ["vulnerabilities", "securityVulnerabilities:"],
  ])("finds %s from the observability palette", (query, id) => {
    expect(find(obs(), query)).toContain(id);
  });

  it("lists the whole Security product for the word security", () => {
    const ids = find(obs(), "security", 30);
    for (const item of SEC) expect(ids).toContain(`${item.name}:`);
  });

  it("lists no Security row for a user the rail has no Security link for", () => {
    const ids = pagesFor({ names: crossNames }).map((page) => page.id);
    expect(ids.filter((id) => /^security[A-Z]/.test(id))).toEqual([]);
  });

  it("opens the Security tabs a URL names, and folds each default tab into its page", () => {
    const pages = obs();
    expect(byId(pages, "securityContent:sources")).toMatchObject({
      name: "Security › Content › Log sources",
      route: { name: "securityContent", query: { org_identifier: "acme", tab: "sources" } },
    });
    expect(byId(pages, "securityIntel:indicators")?.name).toBe(
      "Security › Threat Intel › Indicators",
    );
    expect(byId(pages, "securityIntel:coverage")?.name).toBe("Security › Threat Intel › Coverage");
    expect(byId(pages, "securityContent:rules")).toBeUndefined();
    expect(byId(pages, "securityContent:")?.keywords).toContain("Detection rules");
    expect(byId(pages, "securityIntel:")?.keywords).toContain("Matches");
  });

  it("keeps a license lock on the Security rows", () => {
    const pages = pagesFor({
      links: [...RAIL.map((name) => link(name)), ...secLinks({ licenseLocked: true })],
      names: crossNames,
    });
    expect(byId(pages, "securityCases:")?.licenseLocked).toBe(true);
  });

  it("lists the observability pages in Security mode, named by their product", () => {
    const pages = sec();
    expect(byId(pages, "securityDetections:")?.name).toBe("Detections");
    expect(byId(pages, "securityContent:sources")?.name).toBe("Content › Log sources");
    expect(byId(pages, "logs:")?.name).toBe("Observability › logs");
    expect(byId(pages, "alertList:scheduled")?.name).toBe("Observability › Alerts › Scheduled");
    expect(find(pages, "logs")[0]).toBe("logs:");
  });

  it("keeps the pages both products share unlabelled in Security mode", () => {
    const pages = sec();
    for (const id of ["settings:", "billings:"])
      expect(byId(pages, id)?.name, id).not.toMatch(/^Observability/);
    expect(byId(pages, "home:overview")?.name).toBe("Observability › Home › Overview");
  });

  it("answers an ambiguous name with the current product first", () => {
    const named = (pages: PalettePage[]) => find(pages, "alerts", 3);
    expect(named(sec())[0]).toBe("securityAlerts:");
  });

  it("still gates the observability pages by the rail's own rules in Security mode", () => {
    const hidden = sec({ context: { hiddenMenus: new Set(["logs"]) } });
    expect(byId(hidden, "logs:")).toBeUndefined();
    const noRail = pagesFor({
      flat: true,
      links: secLinks(),
      names: crossNames,
      options: { adminKnown: true },
    });
    expect(byId(noRail, "alertList:scheduled")).toBeUndefined();
  });
});

describe("billing and pricing rows", () => {
  const billingPages = (billing?: { provider: string }, over: Partial<Setup> = {}) =>
    pagesFor({ options: { billing: billing ? { org: "acme", ...billing } : null }, ...over });

  it("lists Invoice history only for a billed Stripe org, as the tab shows", () => {
    expect(byId(billingPages({ provider: "stripe" }), "invoice_history:")?.name).toBe(
      "Billing › Invoice History",
    );
    for (const billing of [undefined, { provider: "aws" }, { provider: "" }])
      expect(
        byId(billingPages(billing), "invoice_history:"),
        JSON.stringify(billing),
      ).toBeUndefined();
  });

  it.each(["invoice", "invoices", "receipt", "payment history"])(
    "puts Invoice history first for %s where the org is billed",
    (query) => {
      const pages = billingPages({ provider: "stripe" });
      expect(rankMatches(pages, query, fold)[0]?.id).toBe("invoice_history:");
    },
  );

  it("keeps the Billing row for invoice where the org has no invoices", () => {
    const pages = billingPages({ provider: "aws" });
    expect(rankMatches(pages, "invoice", fold)[0]?.id).toBe("billings:");
  });

  const ai = (zoConfig: Record<string, any>, over: Partial<Setup> = {}) =>
    pagesFor({
      links: [...RAIL, "aiObservability"].map((name) => link(name)),
      names: [...allNames, "aiObservability"],
      zoConfig: { online_evals_enabled: true, ...zoConfig },
      ...over,
    });

  it("lists Pricing gaps next to the model pricing page, on the same flag", () => {
    const on = ai({ model_pricing_enabled: true });
    expect(byId(on, "modelPricingGaps:")?.name).toBe("AI Observability › Pricing gaps");
    expect(byId(ai({ model_pricing_enabled: false }), "modelPricingGaps:")).toBeUndefined();
    for (const query of ["pricing gaps", "missing pricing", "unpriced models"])
      expect(rankMatches(on, query, fold)[0]?.id, query).toBe("modelPricingGaps:");
  });
});

describe("AI Observability search, round four", () => {
  const aiPages = (over: Partial<Setup> = {}) =>
    pagesFor({
      links: [...RAIL, "aiObservability"].map((name) =>
        link(name, { title: raw("AI Observability") }),
      ),
      names: [...allNames, "aiObservability"],
      zoConfig: { online_evals_enabled: true, model_pricing_enabled: true },
      ...over,
    });
  const first = (query: string, pages = aiPages()) => rankMatches(pages, query, fold)[0]?.id;

  it("lists the destination Insights opens once, under its own label", () => {
    const pages = aiPages();
    expect(byId(pages, "aiObservability:")).toBeUndefined();
    expect(byId(pages, "aiLLMInsights:")?.name).toBe("AI Observability › Insights");
    const matched = rankMatches(pages, "ai", fold).map((page) => page.id);
    expect(matched).toContain("aiLLMInsights:");
    expect(matched).not.toContain("aiObservability:");
  });

  it("keeps the landing row's words on Insights", () => {
    const pages = aiPages({
      links: [
        ...RAIL.map((name) => link(name)),
        link("aiObservability", { title: raw("AI Observability") }),
      ],
    });
    expect(byId(pages, "aiLLMInsights:")?.sections).toContain("AI Observability");
    expect(first("ai observability", pages)).toBe("aiLLMInsights:");
  });

  it("says the budgets page is about spend", () => {
    expect(byId(aiPages(), "aiBudgets:")?.name).toBe("AI Observability › Budget alerts");
    expect(rankMatches(aiPages(), "budget alerts", fold)[0]?.id).toBe("aiBudgets:");
  });

  it.each([
    ["llm", "aiLLMInsights:"],
    ["agents", "aiAgentGraph:"],
    ["evaluations", "aiEvaluations:quality"],
    ["cost", "aiUsers:"],
    ["cost & usage", "aiUsers:"],
  ])("puts the tab group's first tab first for %s", (query, id) => {
    expect(first(query)).toBe(id);
  });
});

describe("Home, AI Factory and Settings extras", () => {
  it("lists the pinned home dashboard as a Home tab, with the dashboards lock", () => {
    const homeDashboard = { folderId: "f1", dashboardId: "d9", label: raw("Ops board") };
    const pages = pagesFor({ homeDashboard });
    expect(byId(pages, "home:dash:f1:d9")).toMatchObject({
      name: "Home › Ops board",
      route: { name: "home", query: { org_identifier: "acme", tab: "dash:f1:d9" } },
    });
    expect(byId(pagesFor({ homeDashboard: null }), "home:dash:f1:d9")).toBeUndefined();
    expect(
      byId(
        pagesFor({ homeDashboard, zoConfig: { features: { dashboards: "locked" } } }),
        "home:dash:f1:d9",
      )?.licenseLocked,
    ).toBe(true);
  });

  it("opens the Workloads kinds through the query the page reads", () => {
    const pages = pagesFor();
    expect(byId(pages, "aiFactoryWorkloads:kind=inference")).toMatchObject({
      route: { name: "aiFactoryWorkloads", query: { org_identifier: "acme", kind: "inference" } },
    });
    expect(byId(pages, "aiFactoryWorkloads:kind=training")).toBeDefined();
    expect(rankMatches(pages, "inference", fold)[0]?.id).toBe("aiFactoryWorkloads:kind=inference");
  });

  it("finds the Platform secrets page by its meta org title as well as secrets", () => {
    const pages = pagesFor({ zoConfig: {} });
    expect(rankMatches(pages, "platform secrets", fold)[0]?.id).toBe("secrets:");
    expect(rankMatches(pages, "secrets", fold).map((page) => page.id)).toContain("secrets:");
  });
});
