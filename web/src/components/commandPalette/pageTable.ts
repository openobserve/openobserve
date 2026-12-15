import type { I18nKey } from "@/types/i18n";
import {
  AI_OBSERVABILITY_SECTIONS,
  aiSectionAccess,
} from "@/composables/shared/useAIObservabilityRoutes";
import type { NavGateContext } from "@/lib/core/Navbar/ONavbar.types";
import { checkFeatureAccess, type FeatureGateContext } from "@/utils/enterpriseFeatures";
import { featureState } from "@/utils/featureGate";
import { PA_ROUTES } from "@/utils/rum/productAnalyticsRoutes";
import { settingsSectionAccess, type SettingsSectionKey } from "@/utils/settingsAccess";
import { iamSectionAccess, type IamSectionKey } from "@/utils/iamAccess";
import type { SectionAccess } from "@/utils/sectionAccess";

/** What a table entry's visibility rule may read; Settings and IAM share the pages' own rules. */
export interface PaletteEnv {
  context: NavGateContext;
  featureContext: FeatureGateContext;
  zoConfig: Record<string, any>;
  /** Whether Home lists its AI tab and whether the license locks it, by the Home page's own rule. */
  homeAi: { visible: boolean; locked: boolean };
  settings: (_key: SettingsSectionKey) => SectionAccess;
  iam: (_key: IamSectionKey) => SectionAccess;
}

export function createPaletteEnv(
  context: NavGateContext,
  featureContext: FeatureGateContext,
  zoConfig: Record<string, any> = {},
  homeAi = { visible: false, locked: false },
  isOrgAdmin = false,
): PaletteEnv {
  // The pages treat meta org as "a meta org is configured and selected", unlike the rail's context.
  const isMeta = context.isMeta && !!zoConfig.meta_org;
  const settings = settingsSectionAccess({
    zoConfig,
    isEnterprise: context.isEnterprise,
    isCloud: context.isCloud,
    isMeta,
    isOrgAdmin,
    orgStorageEnabled: context.orgStorage,
  });
  const iam = iamSectionAccess({ zoConfig, isCloud: context.isCloud, isMeta });
  return {
    context,
    featureContext,
    zoConfig,
    homeAi,
    settings: (key) => settings[key],
    iam: (key) => iam[key],
  };
}

/** A destination the palette can open: a route name plus the query or params that pick the tab. */
export interface PaletteRoute {
  name: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
}

/** The rail link that must be present for a parent's rows to list, and the title they carry. */
export interface PageParent {
  titleKey?: I18nKey;
  literal?: string;
  requires?: string;
  /** Route name of the rail row that opens this parent, when it is not `requires` or the first `hiddenBy`. */
  landing?: string;
  /** Route names of the rail entry that opens this parent; an admin hiding one hides its rows. */
  hiddenBy?: string[];
}

export const PAGE_PARENTS = {
  home: { titleKey: "menu.home", requires: "home" },
  logs: { titleKey: "menu.search", requires: "logs" },
  alerts: { titleKey: "menu.alerts", requires: "alertList" },
  alertCalibration: {
    titleKey: "menu.alertCalibration",
    requires: "alertList",
    landing: "alertCalibration",
  },
  onCall: {
    titleKey: "menu.onCall",
    hiddenBy: ["onCallResponses", "onCallTeams", "onCallRouting", "onCallMine"],
  },
  pipelines: { titleKey: "menu.pipeline", requires: "pipeline" },
  workflows: { titleKey: "menu.workflows", requires: "workflows" },
  dataSources: { titleKey: "menu.ingestion", requires: "ingestion" },
  fleet: { titleKey: "menu.fleet", hiddenBy: ["fleet"] },
  dashboards: { titleKey: "menu.dashboard", requires: "dashboards" },
  reports: { titleKey: "menu.report", requires: "reports" },
  hosts: { titleKey: "menu.hosts", hiddenBy: ["infraHosts"] },
  databases: { titleKey: "menu.databases", hiddenBy: ["dbmDatabases"] },
  aiFactory: { titleKey: "menu.aiFactory", hiddenBy: ["aiFactoryOverview"] },
  aiObservability: { titleKey: "menu.aiObservability", requires: "aiObservability" },
  rum: { literal: "RUM", requires: "rum" },
  synthetics: { titleKey: "menu.synthetic", requires: "synthetics" },
  productAnalytics: { titleKey: "menu.productAnalytics", requires: "productAnalytics" },
  billing: { titleKey: "menu.billings", requires: "billings" },
  settings: { titleKey: "menu.settings", requires: "settings" },
  iam: { titleKey: "menu.iam", requires: "iam" },
  about: { titleKey: "menu.about", hiddenBy: ["about"] },
} satisfies Record<string, PageParent>;
export type PageParentKey = keyof typeof PAGE_PARENTS;

export interface PageSpec {
  parent: PageParentKey;
  /** The child part of the row label; `literal` is for names that are not translated. */
  titleKey?: I18nKey;
  literal?: string;
  icon: string;
  route: PaletteRoute;
  /** Same meaning as `SubnavChild.gate`: a FeatureKey or a GATE_PREDICATES key. */
  gate?: string;
  /** License feature; defaults to the one the destination route is tagged with. */
  feature?: string;
  /** Rules the destination page applies in code rather than through a gate key. */
  access?: (_env: PaletteEnv) => SectionAccess;
  /** Matched after the label, never shown. */
  keywords?: string[];
  /** Id of a page this one lands on: it adds its label to that row's keywords instead of listing. */
  aliasOf?: string;
  /** The row reads as the child alone, for a page that is its own parent. */
  plain?: boolean;
}

const tab = (name: string, key: string, value: string) => ({ name, query: { [key]: value } });
const spec = (
  parent: PageParentKey,
  titleKey: I18nKey,
  icon: string,
  route: PaletteRoute | string,
  extra: Partial<PageSpec> = {},
): PageSpec => ({
  parent,
  titleKey,
  icon,
  route: typeof route === "string" ? { name: route } : route,
  ...extra,
});

const dbmInsights = (env: PaletteEnv): SectionAccess => {
  const access = checkFeatureAccess("dbmInsights", env.featureContext);
  return { visible: access.visible, locked: !access.allowed };
};

// The Alerts list shows the Anomaly tab on the same terms as its own `anomalyDetectionTabVisible`.
const anomalyTab = (env: PaletteEnv): SectionAccess => {
  const z = env.zoConfig;
  const entitled = z.build_type !== "opensource" && env.context.isEnterprise;
  const licenseLocked = featureState(z.features, "anomaly_detection") === "locked";
  const edition = checkFeatureAccess("anomalyDetection", env.featureContext);
  return {
    visible:
      edition.visible && (!entitled || z.anomaly_detection_enabled === true || licenseLocked),
    // An enterprise UI on an OSS backend has no anomaly detection to open.
    locked: !entitled && z.anomaly_detection_enabled !== true,
  };
};

const SETTINGS_SECTIONS: [SettingsSectionKey, string, I18nKey, string][] = [
  ["organization", "organizationSettings", "settings.orgLabel", "business"],
  ["cipher-keys", "cipherKeys", "settings.cipherKeys", "key"],
  ["secrets", "secrets", "secrets.title", "lock"],
  ["regex_patterns", "regexPatterns", "regex_patterns.title", "pattern"],
  ["domain_management", "domainManagement", "settings.ssoDomainRestrictions", "dns"],
  ["org_domain_mapping", "orgDomainMapping", "settings.orgDomainMapping.tabLabel", "domain"],
  ["announcements", "announcementBanners", "announcements.settings.label", "campaign"],
  ["password_policy", "passwordPolicy", "settings.passwordPolicy", "lock"],
  ["support_sessions", "supportSessions", "supportSessions.title", "shield"],
  [
    "pipeline_destinations",
    "pipelineDestinations",
    "pipeline_destinations.header",
    "person-pin-circle",
  ],
  ["telephony", "telephonySettings", "telephony.title", "call"],
  ["slack", "slack", "settings.slackApp", "slack"],
  ["storageSettings", "storageSettings", "storage_settings.tabLabel", "cloud"],
  ["correlation_settings", "correlationSettings", "settings.correlationSettings", "group-work"],
  ["queryManagement", "query_management", "settings.queryManagement", "query-stats"],
  ["nodes", "nodes", "settings.nodes", "hub"],
  ["synthetics_locations", "syntheticsLocations", "synthetics.locations.title", "location-on"],
  ["license", "license", "settings.license", "card-membership"],
  ["organization_management", "orgnizationManagement", "settings.organizationManagement", "lan"],
  ["ai_toolsets", "aiToolsets", "aiToolset.header", "build"],
  ["ai_memory", "aiMemory", "aiMemory.header", "psychology"],
  ["user_management", "userManagement", "settings.userManagement", "manage-accounts"],
];

const CORRELATION_TABS: [string, I18nKey, boolean][] = [
  ["service-discovery", "settings.correlation.serviceDiscoveryTab", false],
  ["env-versions", "serviceVersions.settings.tab", true],
  ["field-aliases", "settings.correlation.fieldAliasesTab", false],
];

const IAM_SECTIONS: [IamSectionKey, string, I18nKey, string][] = [
  ["serviceAccounts", "serviceAccounts", "iam.serviceAccounts", "manage-accounts"],
  ["ingestionTokens", "ingestionTokens", "iam.ingestionTokens", "key"],
  ["syntheticsTokens", "syntheticsTokens", "iam.syntheticsTokens", "key"],
  ["mcpServer", "mcpServer", "iam.mcpServerLabel", "mcp"],
  ["invitations", "invitations", "iam.invitations", "mail"],
  ["groups", "groups", "iam.groups", "group"],
  ["roles", "roles", "iam.roles", "shield"],
  ["quota", "quota", "iam.quota", "speed"],
  ["organizations", "organizations", "iam.organizations", "corporate-fare"],
];

const INGESTION_CATEGORIES: [string, I18nKey][] = [
  ["custom", "ingestion.customLabel"],
  ["servers", "ingestion.serverLabel"],
  ["databases", "ingestion.databaseLabel"],
  ["security", "ingestion.securityLabel"],
  ["devops", "ingestion.devopsLabel"],
  ["networking", "ingestion.networkingLabel"],
  ["message-queues", "ingestion.messageQueuesLabel"],
  ["languages", "ingestion.languagesLabel"],
  ["ai-integrations", "ingestion.aiLabel"],
  ["others", "ingestion.otherLabel"],
];

const AI_SECTIONS: PageSpec[] = AI_OBSERVABILITY_SECTIONS
  // Insights is where the AI Observability row already lands.
  .filter((section) => section.key !== "llmInsights")
  .map((section) =>
    spec(
      "aiObservability",
      section.labelKey,
      section.icon,
      section.tabQuery ? tab(section.routeName, "tab", section.tabQuery) : section.routeName,
      { access: (env) => aiSectionAccess(section, env.zoConfig, env.featureContext) },
    ),
  );

function sectionPages<K extends string>(
  parent: "settings" | "iam",
  rows: [K, string, I18nKey, string][],
  access: (_env: PaletteEnv, _key: K) => SectionAccess,
): PageSpec[] {
  return rows.map(([key, route, titleKey, icon]) =>
    spec(parent, titleKey, icon, route, { access: (env) => access(env, key) }),
  );
}

/** Pages and tabs the rail does not list, in the order they rank on a tie. */
export const PAGE_TABLE: PageSpec[] = [
  spec("home", "home.agent.tabLabel", "assistant-spark", tab("home", "tab", "ai"), {
    access: (env) => ({
      visible: env.homeAi.visible,
      licenseLocked: env.homeAi.locked || undefined,
    }),
  }),
  spec("home", "home.tabOverview", "dashboard", tab("home", "tab", "overview")),
  spec("home", "home.tabUsage", "data-usage", tab("home", "tab", "usage")),
  spec("logs", "search_history.title", "history", "searchHistory"),
  spec("logs", "routeTitles.searchScheduler", "schedule", "searchScheduler", {
    gate: "scheduledSearch",
  }),
  spec("alerts", "alerts.scheduled", "schedule", tab("alertList", "tab", "scheduled")),
  spec("alerts", "alerts.realTime", "bolt", tab("alertList", "tab", "realTime")),
  spec("alerts", "alerts.compositeAlert", "account-tree", tab("alertList", "tab", "composite")),
  spec(
    "alerts",
    "alerts.anomalyDetection",
    "query-stats",
    tab("alertList", "tab", "anomalyDetection"),
    {
      feature: "anomaly_detection",
      access: anomalyTab,
    },
  ),
  spec("alerts", "alerts.history", "history", "alertHistory"),
  spec("alerts", "alerts.insights.title", "insights", "alertInsights", { gate: "alertInsights" }),
  spec("alertCalibration", "alertCalibration.tabs.runs", "history", "alertCalibrationRuns", {
    gate: "alertCalibration",
  }),
  spec("alertCalibration", "menu.settings", "settings", "alertCalibrationSettings", {
    gate: "alertCalibration",
  }),
  spec("onCall", "oncall.policiesTitle", "alt-route", "onCallPolicies", { gate: "oncall" }),
  spec("onCall", "oncall.tabUnrouted", "alt-route", tab("onCallRouting", "tab", "signals"), {
    gate: "oncall",
  }),
  spec("pipelines", "pipeline.history", "history", "pipelineHistory", { gate: "streamPipelines" }),
  spec("pipelines", "routeTitles.pipelineBackfillJobs", "replay", "pipelineBackfill", {
    gate: "pipelineBackfill",
  }),
  spec("workflows", "workflow.runs.title", "history", "workflowRuns", { gate: "workflows" }),
  spec("dataSources", "ingestion.recommendedLabel", "data-plus-line", "recommended", {
    aliasOf: "ingestion:",
  }),
  ...INGESTION_CATEGORIES.map(([name, titleKey]) =>
    spec("dataSources", titleKey, "data-plus-line", name),
  ),
  ...(["fleets", "configurations", "settings", "audit"] as const).map((name) =>
    spec("fleet", `fleet.tabs.${name}`, "workspaces", tab("fleet", "tab", name), { gate: "fleet" }),
  ),
  spec("reports", "reports.cached", "database", tab("reports", "tab", "cached")),
  spec("reports", "reports.history.tab", "history", tab("reports", "tab", "history")),
  spec("hosts", "infra.hosts.viewDependencies", "hub", tab("infraHosts", "view", "dependencies")),
  spec("databases", "dbm.page.tabs.metrics", "bar-chart", "dbmMetrics", {
    gate: "databaseMonitoring",
  }),
  spec("databases", "dbm.page.tabs.queries", "database", "dbmQueries", {
    gate: "databaseMonitoring",
  }),
  spec("databases", "dbm.page.tabs.samples", "timer", "dbmSamples", { gate: "databaseMonitoring" }),
  spec("databases", "dbm.page.tabs.activity", "monitor-heart", "dbmActivity", {
    gate: "databaseMonitoring",
  }),
  spec("databases", "dbm.page.tabs.deadlocks", "lock", "dbmDeadlocks", {
    gate: "databaseMonitoring",
    access: dbmInsights,
  }),
  spec("databases", "dbm.page.tabs.blocked", "block", "dbmBlocking", {
    gate: "databaseMonitoring",
    access: dbmInsights,
  }),
  spec("databases", "dbm.page.tabs.tableHealth", "table-chart", "dbmTableHealth", {
    gate: "databaseMonitoring",
    access: dbmInsights,
  }),
  ...(
    [
      ["Fleet", "fleet"],
      ["Workloads", "workloads"],
      ["Facility", "facility"],
      ["GpuFleet", "gpuFleet"],
      ["Fabric", "fabric"],
      ["ComputeTrays", "computeTrays"],
      ["Tenants", "tenants"],
      ["Settings", "settings"],
    ] as const
  ).map(([route, key]) =>
    spec("aiFactory", `aiFactory.tabs.${key}`, "memory", `aiFactory${route}`),
  ),
  ...AI_SECTIONS,
  spec("rum", "rum.performanceSummaryLabel", "speed", "rumPerformanceSummary"),
  spec("rum", "rum.webVitals", "speed", "rumPerformanceWebVitals"),
  spec("rum", "rum.errors", "error", "rumPerformanceErrors"),
  spec("rum", "rum.api", "network-check", "rumPerformanceApis"),
  spec("rum", "rum.sessions", "devices", "Sessions"),
  spec("rum", "rum.errorTracking", "bug-report", "ErrorTracking"),
  spec("rum", "rum.sourceMaps", "upload-file", "SourceMaps"),
  spec(
    "synthetics",
    "synthetics.tabs.private",
    "location-on",
    tab("synthetics", "section", "private"),
    {
      access: (env) => ({ visible: !!env.zoConfig.synthetics_private_locations_enabled }),
    },
  ),
  spec("synthetics", "statusPages.tabTitle", "radar", tab("synthetics", "section", "status-pages")),
  spec(
    "synthetics",
    "synthetics.tabs.variables",
    "tune",
    tab("synthetics", "section", "variables"),
  ),
  ...(["overview", "funnels", "paths", "heatmaps", "retention", "events"] as const).map((name) =>
    spec("productAnalytics", `rum.analytics.subtabs.${name}`, "insights", PA_ROUTES[name]),
  ),
  spec("billing", "billing.plansLabel", "payments", "plans"),
  spec("billing", "billing.usageLabel", "data-usage", "usage"),
  spec("billing", "billing.billingGroup.tabLabel", "groups", "billing_group"),
  spec("settings", "settings.generalLabel", "settings", "general", { aliasOf: "settings:" }),
  ...sectionPages("settings", SETTINGS_SECTIONS, (env, key) => env.settings(key)),
  ...CORRELATION_TABS.map(([slug, titleKey, versioned]) =>
    spec(
      "settings",
      titleKey,
      "group-work",
      { name: "correlationSettings", params: { tab: slug } },
      {
        keywords: ["correlation"],
        access: (env) => {
          const section = env.settings("correlation_settings");
          const versions = env.context.isEnterprise || env.context.isCloud;
          return { ...section, visible: section.visible && (!versioned || versions) };
        },
      },
    ),
  ),
  spec("settings", "enterpriseFeature.featuresPageTitle", "star", "enterpriseFeatures"),
  spec("iam", "iam.basicUsers", "person", "users", { aliasOf: "iam:" }),
  ...sectionPages("iam", IAM_SECTIONS, (env, key) => env.iam(key)),
  spec("about", "menu.about", "info", "about", { plain: true }),
  spec("about", "routeTitles.connectedApps", "link", "connectedApps"),
];
