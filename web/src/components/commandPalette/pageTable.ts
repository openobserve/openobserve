// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import type { I18nKey } from "@/types/i18n";
import {
  AI_OBSERVABILITY_SECTIONS,
  AI_OBSERVABILITY_TABBED_ITEMS,
} from "@/composables/shared/useAIObservabilityRoutes";
import { aiSectionAccess } from "@/composables/shared/useOnlineEvalsGate";
import type { NavGateContext } from "@/lib/core/Navbar/ONavbar.types";
import { checkFeatureAccess, type FeatureGateContext } from "@/utils/enterpriseFeatures";
import { featureState } from "@/utils/featureGate";
import { PUBLIC_LINKS_FOLDER_ID } from "@/utils/dashboard/pseudoFolders";
import { PA_ROUTES } from "@/utils/rum/productAnalyticsRoutes";
import { settingsSectionAccess, type SettingsSectionKey } from "@/utils/settingsAccess";
import { iamSectionAccess, type IamSectionKey } from "@/utils/iamAccess";
import type { SectionAccess } from "@/utils/sectionAccess";
import { readBillingFacts, type BillingFacts } from "./billingFacts";

/** What a table entry's visibility rule may read; Settings and IAM share the pages' own rules. */
export interface PaletteEnv {
  context: NavGateContext;
  featureContext: FeatureGateContext;
  zoConfig: Record<string, any>;
  /** Whether Home lists its AI tab and whether the license locks it, by the Home page's own rule. */
  homeAi: { visible: boolean; locked: boolean };
  /** False only when the selected org's role is known not to be admin. */
  orgAdmin: boolean;
  /** True only when the role is known to be admin; the Security rail has no IAM link whose own gate would hide the rows. */
  adminKnown: boolean;
  settings: (_key: SettingsSectionKey) => SectionAccess;
  iam: (_key: IamSectionKey) => SectionAccess;
  /** The payment provider Billing.vue keys its tabs on; unknown until read, and a tab that needs it hides. */
  billing: BillingFacts | null;
  /** The same rules read from inside the meta org, set only for a member of it who is in another org. */
  meta?: { org: string; env: PaletteEnv };
}

export interface PaletteEnvOptions {
  orgAdmin?: boolean;
  /** True only when the user is known to be an admin; unlike `orgAdmin`, an unknown role is not one. */
  adminKnown?: boolean;
  /** The meta org the user belongs to while another org is selected. */
  metaOrg?: string;
  metaOrgAdmin?: boolean;
  metaAdminKnown?: boolean;
  /** The billing facts, read from billingFacts when omitted. */
  billing?: BillingFacts | null;
}

function buildEnv(
  context: NavGateContext,
  featureContext: FeatureGateContext,
  zoConfig: Record<string, any>,
  homeAi: { visible: boolean; locked: boolean },
  isMeta: boolean,
  admin: { orgAdmin: boolean; isOrgAdmin: boolean },
  billing: BillingFacts | null,
): PaletteEnv {
  const settings = settingsSectionAccess({
    zoConfig,
    isEnterprise: context.isEnterprise,
    isCloud: context.isCloud,
    isMeta,
    isOrgAdmin: admin.isOrgAdmin,
    orgStorageEnabled: context.orgStorage,
  });
  const iam = iamSectionAccess({ zoConfig, isCloud: context.isCloud, isMeta });
  return {
    context,
    featureContext,
    zoConfig,
    homeAi,
    orgAdmin: admin.orgAdmin,
    adminKnown: admin.isOrgAdmin,
    settings: (key) => settings[key],
    iam: (key) => iam[key],
    billing,
  };
}

export function createPaletteEnv(
  context: NavGateContext,
  featureContext: FeatureGateContext,
  zoConfig: Record<string, any> = {},
  homeAi = { visible: false, locked: false },
  options: PaletteEnvOptions = {},
): PaletteEnv {
  // The pages treat meta org as "a meta org is configured and selected", unlike the rail's context.
  const isMeta = context.isMeta && !!zoConfig.meta_org;
  const orgAdmin = options.orgAdmin ?? true;
  const adminKnown = options.adminKnown ?? false;
  const billing = options.billing === undefined ? readBillingFacts() : options.billing;
  const env = buildEnv(
    context,
    featureContext,
    zoConfig,
    homeAi,
    isMeta,
    { orgAdmin, isOrgAdmin: adminKnown },
    billing,
  );
  if (options.metaOrg && !isMeta) {
    const inMeta = { ...context, isMeta: true };
    env.meta = {
      org: options.metaOrg,
      env: buildEnv(
        inMeta,
        featureContext,
        zoConfig,
        homeAi,
        true,
        {
          orgAdmin: options.metaOrgAdmin ?? orgAdmin,
          isOrgAdmin: options.metaAdminKnown ?? adminKnown,
        },
        billing,
      ),
    };
  }
  return env;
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
  alertInsights: {
    titleKey: "alerts.insights.title",
    requires: "alertList",
    landing: "alertInsights",
  },
  alertCalibration: {
    titleKey: "menu.alertCalibration",
    requires: "alertList",
    landing: "alertCalibration",
    hiddenBy: ["alertCalibration"],
  },
  autoResolve: {
    titleKey: "menu.autoresolve",
    requires: "alertList",
    landing: "autoresolve",
    hiddenBy: ["autoresolve"],
  },
  autoObserve: { titleKey: "menu.autoobserve", requires: "autoobserve" },
  telemetryAdvisor: {
    titleKey: "menu.telemetryAdvisor",
    requires: "streams",
    landing: "telemetryAdvisor",
    hiddenBy: ["telemetryAdvisor"],
  },
  onCall: {
    titleKey: "menu.onCall",
    hiddenBy: ["onCallResponses", "onCallTeams", "onCallRouting", "onCallMine"],
  },
  pipelines: { titleKey: "menu.pipeline", requires: "pipeline", hiddenBy: ["pipelines"] },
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
  securityContent: { titleKey: "siem.nav.content", requires: "securityContent" },
  securityIntel: { titleKey: "siem.nav.intel", requires: "securityIntel" },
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
  /** Rules the destination page applies in code rather than through a gate key; `org` is the selected org. */
  access?: (_env: PaletteEnv, _org: string) => SectionAccess;
  /** Matched after the label, never shown. */
  keywords?: string[];
  /** Locale keys whose text is matched like `keywords`, so the words follow the user's language. */
  keywordKeys?: I18nKey[];
  /** Locale keys of names that list this row with its siblings when typed whole, as a tab group's name. */
  topicKeys?: I18nKey[];
  /** Id of a page this one lands on: it adds its label to that row's keywords instead of listing. */
  aliasOf?: string;
  /** The row reads as the child alone, for a page that is its own parent. */
  plain?: boolean;
  /** The page reads its param again on a repeat pick, so the row's route carries a fresh nonce. */
  intent?: boolean;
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

// The MCP page lists its Connected apps and Policy tabs only in builds that run the OAuth server.
const mcpOauthTab = (env: PaletteEnv): SectionAccess => {
  const section = env.iam("mcpServer");
  return {
    ...section,
    visible: section.visible && (env.context.isEnterprise || env.context.isCloud),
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

// The page lists the versioned tabs and the Name review view only in builds that run versions.
const correlationAccess =
  (versioned: boolean) =>
  (env: PaletteEnv): SectionAccess => {
    const section = env.settings("correlation_settings");
    const versions = env.context.isEnterprise || env.context.isCloud;
    return { ...section, visible: section.visible && (!versioned || versions) };
  };

// The Shared OAuth apps tab belongs to the installation's apps, which only a _meta admin manages.
const sharedAppsTab = (env: PaletteEnv): SectionAccess => {
  const section = env.settings("ai_toolsets");
  const meta = env.context.isMeta && !!env.zoConfig.meta_org;
  return { ...section, visible: section.visible && meta && env.adminKnown };
};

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

// The budgets tab is labelled "Alerts" in the page's strip, which says nothing about spend here.
const AI_TITLE_KEYS: Partial<Record<string, I18nKey>> = {
  budgets: "commandPalette.aiBudgetAlerts",
};

const AI_SECTIONS: PageSpec[] = AI_OBSERVABILITY_SECTIONS.map((section) =>
  spec(
    "aiObservability",
    AI_TITLE_KEYS[section.key] ?? section.labelKey,
    section.icon,
    section.tabQuery ? tab(section.routeName, "tab", section.tabQuery) : section.routeName,
    {
      access: (env) => aiSectionAccess(section, env.zoConfig, env.featureContext),
      // The page's tab strip names the group a tab sits in, which the rail row is labelled with.
      keywordKeys: [
        ...(section.tabOf ? [AI_OBSERVABILITY_TABBED_ITEMS[section.tabOf].labelKey] : []),
        ...(AI_TITLE_KEYS[section.key] ? [section.labelKey] : []),
      ],
      topicKeys: section.tabOf ? [AI_OBSERVABILITY_TABBED_ITEMS[section.tabOf].labelKey] : [],
    },
  ),
);

// The other names a section's page carries, such as the meta org's title for the Secrets page.
const SECTION_WORDS: Partial<Record<string, I18nKey[]>> = { secrets: ["secrets.platform.title"] };

function sectionPages<K extends string>(
  parent: "settings" | "iam",
  rows: [K, string, I18nKey, string][],
  access: (_env: PaletteEnv, _key: K) => SectionAccess,
): PageSpec[] {
  return rows.map(([key, route, titleKey, icon]) =>
    spec(parent, titleKey, icon, route, {
      access: (env) => access(env, key),
      keywordKeys: SECTION_WORDS[route],
    }),
  );
}

const modelPricingSection = AI_OBSERVABILITY_SECTIONS.find((s) => s.key === "modelPricing");

// Pricing gaps is a button on the model pricing page, so it lists on that page's own terms.
const pricingGapsAccess = (env: PaletteEnv): SectionAccess =>
  modelPricingSection
    ? aiSectionAccess(modelPricingSection, env.zoConfig, env.featureContext)
    : { visible: false };

// Invoice history is a Billing tab shown only to a Stripe-billed org, the rule Billing.vue applies.
const invoiceAccess = (env: PaletteEnv, org: string): SectionAccess => ({
  visible: env.billing?.org === org && env.billing.provider === "stripe",
});

const SECURITY_TABS: [PageParentKey, I18nKey, string, PaletteRoute, string?][] = [
  [
    "securityContent",
    "siem.content.tab.rules",
    "rule",
    { name: "securityContent" },
    "securityContent:",
  ],
  [
    "securityContent",
    "siem.content.tab.sources",
    "database",
    { name: "securityContent", query: { tab: "sources" } },
  ],
  ["securityIntel", "siem.intel.tab.matches", "radar", { name: "securityIntel" }, "securityIntel:"],
  [
    "securityIntel",
    "siem.intel.tab.indicators",
    "shield",
    { name: "securityIntel", query: { tab: "indicators" } },
  ],
  [
    "securityIntel",
    "siem.intel.tab.coverage",
    "fact-check",
    { name: "securityIntel", query: { tab: "coverage" } },
  ],
];

/** Rail rows that only redirect to another row's page, by id; the row folds into its target. */
export const REDIRECTING_LANDINGS: Record<string, string> = {
  "aiObservability:": "aiLLMInsights:",
};

/** A tab the Home page shows for the org's pinned dashboard, by the Home page's own tab id. */
export function homeDashboardSpec(pin: {
  folderId: string;
  dashboardId: string;
  label: string;
}): PageSpec {
  return {
    parent: "home",
    literal: pin.label,
    icon: "dashboard",
    route: tab("home", "tab", `dash:${pin.folderId}:${pin.dashboardId}`),
    feature: "dashboards",
  };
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
  spec("logs", "search_history.title", "history", "searchHistory", {
    // The page shows "not enabled" in place of its list while usage reporting is off.
    access: (env) => ({ visible: !!env.zoConfig.usage_enabled }),
  }),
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
  spec(
    "alerts",
    "alerts.insights.tabs.overview",
    "insights",
    tab("alertInsights", "tab", "overview"),
    {
      aliasOf: "alertInsights:",
    },
  ),
  ...(["frequency", "correlation", "quality"] as const).map((name) =>
    spec(
      "alertInsights",
      `alerts.insights.tabs.${name}`,
      "insights",
      tab("alertInsights", "tab", name),
      {
        gate: "alertInsights",
        intent: true,
      },
    ),
  ),
  spec("alertCalibration", "alertCalibration.tabs.runs", "history", "alertCalibrationRuns", {
    gate: "alertCalibration",
  }),
  spec("alertCalibration", "menu.settings", "settings", "alertCalibrationSettings", {
    gate: "alertCalibration",
  }),
  spec("autoResolve", "autoresolve.tabs.home", "bolt", "autoresolve", {
    gate: "autoresolve",
    aliasOf: "autoresolve:",
  }),
  spec("autoResolve", "autoresolve.tabs.saved", "bookmark", tab("autoresolve", "tab", "saved"), {
    gate: "autoresolve",
  }),
  spec("autoResolve", "autoresolve.tabs.runs", "history", tab("autoresolve", "tab", "runs"), {
    gate: "autoresolve",
  }),
  spec("autoObserve", "autoobserve.tabs.issues", "notifications-active", "autoobserve", {
    aliasOf: "autoobserve:",
  }),
  spec("autoObserve", "autoobserve.tabs.coverage", "radar", tab("autoobserve", "tab", "coverage")),
  spec(
    "autoObserve",
    "autoobserve.tabs.activity",
    "history",
    tab("autoobserve", "tab", "activity"),
  ),
  spec("autoObserve", "autoobserve.tabs.policy", "tune", tab("autoobserve", "tab", "policy")),
  spec("onCall", "oncall.policiesTitle", "alt-route", "onCallPolicies", { gate: "oncall" }),
  spec("onCall", "oncall.tabUnrouted", "alt-route", tab("onCallRouting", "tab", "signals"), {
    gate: "oncall",
  }),
  spec(
    "dashboards",
    "dashboard.publicLinks.pageTitle",
    "language",
    tab("dashboards", "folder", PUBLIC_LINKS_FOLDER_ID),
    { access: (env) => ({ visible: env.zoConfig.public_dashboards_enabled === true }) },
  ),
  spec("pipelines", "pipeline.history", "history", "pipelineHistory", { gate: "streamPipelines" }),
  spec("pipelines", "routeTitles.pipelineBackfillJobs", "replay", "pipelineBackfill", {
    gate: "pipelineBackfill",
  }),
  spec("dataSources", "ingestion.recommendedLabel", "data-plus-line", "recommended", {
    aliasOf: "ingestion:",
  }),
  ...INGESTION_CATEGORIES.map(([name, titleKey]) =>
    spec("dataSources", titleKey, "data-plus-line", name),
  ),
  ...(["fleets", "configurations", "settings", "audit"] as const).map((name) =>
    spec("fleet", `fleet.tabs.${name}`, "workspaces", tab("fleet", "tab", name), { gate: "fleet" }),
  ),
  spec("telemetryAdvisor", "telemetryAdvisor.tabs.overview", "data-usage", "telemetryAdvisor", {
    gate: "telemetryAdvisor",
    aliasOf: "telemetryAdvisor:",
  }),
  ...(
    [
      ["logs", "description"],
      ["metrics", "bar-chart"],
      ["traces", "timeline"],
      ["sensitive", "lock"],
      ["applied", "check-circle"],
      ["ignored", "visibility-off"],
    ] as const
  ).map(([name, icon]) =>
    spec(
      "telemetryAdvisor",
      `telemetryAdvisor.tabs.${name}`,
      icon,
      tab("telemetryAdvisor", "tab", name),
      { gate: "telemetryAdvisor" },
    ),
  ),
  spec(
    "telemetryAdvisor",
    "telemetryAdvisor.settings.title",
    "settings",
    "telemetryAdvisorSettings",
    {
      gate: "telemetryAdvisor",
    },
  ),
  spec("dashboards", "routeTitles.dashboardTvPlaylist", "tv", "dashboardTvPlaylist"),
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
  spec("aiObservability", "modelPricing.unpriced.title", "paid", "modelPricingGaps", {
    access: pricingGapsAccess,
    keywords: ["missing pricing", "unpriced models", "missing prices", "model prices"],
  }),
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
  ...(
    [
      ["trends", "billing.usageV2.trendsTab"],
      ["budget", "billing.usageV2.budgetTab"],
      ["estimation", "billing.usageV2.estimationTab"],
    ] as const
  ).map(([name, titleKey]) =>
    spec("billing", titleKey, "data-usage", tab("usage", "tab", name), {
      keywordKeys: ["billing.usageLabel"],
    }),
  ),
  spec("billing", "billing.invoiceHistoryLabel", "receipt-long", "invoice_history", {
    access: invoiceAccess,
    keywords: ["receipt", "receipts", "payment history", "past bills"],
  }),
  spec("billing", "billing.billingGroup.tabLabel", "groups", "billing_group"),
  spec("settings", "settings.generalLabel", "settings", "general", {
    access: (env) => env.settings("general"),
  }),
  ...sectionPages("settings", SETTINGS_SECTIONS, (env, key) => env.settings(key)),
  spec("settings", "secrets.tabBackends", "lock", tab("secrets", "tab", "backends"), {
    intent: true,
    access: (env) => env.settings("secrets"),
  }),
  // The page opens Discovered Services when no tab is named, so the landing row answers to its name.
  spec(
    "settings",
    "settings.correlation.discoveredServicesTab",
    "group-work",
    { name: "correlationSettings", params: { tab: "services" } },
    { aliasOf: "correlationSettings:" },
  ),
  ...CORRELATION_TABS.map(([slug, titleKey, versioned]) =>
    spec(
      "settings",
      titleKey,
      "group-work",
      { name: "correlationSettings", params: { tab: slug } },
      { keywords: ["correlation"], access: correlationAccess(versioned) },
    ),
  ),
  spec(
    "settings",
    "serviceVersions.discovered.view.nameReview",
    "group-work",
    { name: "correlationSettings", params: { tab: "services" }, query: { view: "name-review" } },
    { keywords: ["correlation"], access: correlationAccess(true) },
  ),
  spec("settings", "aiToolset.sharedApps.tab", "build", tab("aiToolsets", "view", "shared_apps"), {
    access: sharedAppsTab,
  }),
  spec("settings", "enterpriseFeature.featuresPageTitle", "star", "enterpriseFeatures"),
  spec("iam", "iam.basicUsers", "person", "users", { access: (env) => env.iam("users") }),
  ...sectionPages("iam", IAM_SECTIONS, (env, key) => env.iam(key)),
  ...(
    [
      ["connected", "mcpOAuth.admin.tabConnected"],
      ["policy", "mcpOAuth.admin.tabPolicy"],
    ] as const
  ).map(([name, titleKey]) =>
    spec("iam", titleKey, "mcp", tab("mcpServer", "tab", name), {
      keywords: ["mcp"],
      access: mcpOauthTab,
    }),
  ),
  ...SECURITY_TABS.map(([parent, titleKey, icon, route, aliasOf]) =>
    spec(parent, titleKey, icon, route, { aliasOf }),
  ),
  spec("about", "menu.about", "info", "about", { plain: true }),
  spec("about", "routeTitles.connectedApps", "link", "connectedApps"),
];
