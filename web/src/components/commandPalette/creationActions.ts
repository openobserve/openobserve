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

import type { RouteLocationRaw } from "vue-router";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import { securityFeatureState } from "@/composables/security/useSecurityAccess";
import { SYNTHETIC_CHECK_TYPES } from "@/types/synthetics";
import { syntheticsCreateRoute } from "@/utils/synthetics/routes";

export type CreationActionId =
  | "dashboard"
  | "alert"
  | "function"
  | "pipeline"
  | "alert:scheduled"
  | "alert:realtime"
  | "alert:import"
  | "alert:anomaly"
  | "alert:destination"
  | "alert:template"
  | "downtime"
  | "slo"
  | "slo:import"
  | "report"
  | "dashboard:import"
  | "function:import"
  | "pipeline:import"
  | `synthetic:${(typeof SYNTHETIC_CHECK_TYPES)[number]}`
  | "enrichment"
  | "cipher-key"
  | "oncall-team"
  | "llm-provider"
  | "pipeline:destination"
  | "role"
  | "banner"
  | "ai-toolset"
  | "eval:job"
  | "eval:scorer"
  | "eval:score-config"
  | "alert:composite"
  | "stream"
  | "user"
  | "service-account"
  | "group"
  | "ingestion-token"
  | "folder:dashboards"
  | "folder:alerts"
  | "folder:reports"
  | "regex-pattern"
  | "oncall-routing-rule"
  | "alert-source"
  | "organization"
  | "secret"
  | "secret-backend"
  | "synthetics-token"
  | "synthetics-location"
  | "synthetics-location:import"
  | "regex-pattern:import"
  | "domain:link"
  | "domain:mapping"
  | "domain:block-users"
  | "slack-workspace"
  | "folder:synthetics"
  | "folder:downtimes"
  | "folder:prompts"
  | "alert:destination:import"
  | "alert:template:import"
  | "experiment"
  | "remote-task"
  | "prompt"
  | "model-pricing"
  | "model-pricing:import"
  | "funnel"
  | "named-event"
  | "source-maps"
  | "autoresolve-saved"
  | "fleet-config"
  | "folder:slo"
  | "synthetics-status-page"
  | "synthetics-variable"
  | "dataset"
  | "dataset:import"
  | "annotation-queue"
  | "cost-alert"
  | "fleet"
  | "fleet-token"
  | "fleet-collector"
  | "fleet-config:import"
  | "detection"
  | "allowlist"
  | "intel"
  | "intel:import"
  | "intel:import-feed"
  | "semantic-groups:import";

/** Opens a page's own create flow; it lists only while that page is listed and unlocked. */
export interface CreationAction {
  id: CreationActionId;
  label: (_t: TranslateFn) => I18nText;
  /** Id of the palette page that hosts the flow; the action lists only while it does. */
  page: string;
  /** Name of the router route `route` builds; the palette checks it is registered. */
  routeName: string;
  /** `intent` is a fresh nonce, so a repeat pick re-fires the host page's watcher. */
  route: (_org: string, _intent: string) => RouteLocationRaw;
  /** Listed in the browse view; every other action needs a typed query. */
  core?: boolean;
  /** Needs an alert template: the list disables its New alert button while the org has none. */
  needsTemplate?: boolean;
  /** Stands in for the row while `needsTemplate` hides it, so the user is told what comes first. */
  fallbackAction?: CreationActionId;
  /** The page closes its create flow after an observed 403, so the action follows it. */
  onCallWrite?: boolean;
  /** Hides the row while the server config turns the feature off, as the page's own button does. */
  available?: (_zoConfig: Record<string, unknown>) => boolean;
}

/** Hint beside the fallback row that replaces a template-gated action. */
export const NEEDS_TEMPLATE_HINT: I18nKey = "commandPalette.createTemplateFirst";

const named = (key: I18nKey) => (t: TranslateFn) => t(key);

const hostQuery = (org: string, extra: Record<string, string> = {}) => ({
  org_identifier: org,
  ...extra,
});

/** The nonce re-opens the host's add dialog on a repeat pick of the same action. */
const addOn = (name: string, extra: Record<string, string> = {}) => ({
  routeName: name,
  route: (org: string, intent: string) =>
    ({
      name,
      query: hostQuery(org, { action: "add", ...extra, palette_intent: intent }),
    }) satisfies RouteLocationRaw,
});

const plain = (name: string, extra: Record<string, string> = {}) => ({
  routeName: name,
  route: (org: string) => ({ name, query: hostQuery(org, extra) }) satisfies RouteLocationRaw,
});

/** The Security pages are hidden in OSS and while the feature is locked or off. */
const securityEnabled = (zoConfig: Record<string, unknown>) =>
  securityFeatureState(zoConfig.features as Parameters<typeof securityFeatureState>[0]) ===
  "enabled";

const syntheticLabels: Record<(typeof SYNTHETIC_CHECK_TYPES)[number], I18nKey> = {
  browser: "commandPalette.newBrowserCheck",
  http: "commandPalette.newHttpCheck",
  tcp: "commandPalette.newTcpCheck",
  tls: "commandPalette.newTlsCheck",
  ssh: "commandPalette.newSshCheck",
};

export const CREATION_ACTIONS: CreationAction[] = [
  {
    id: "dashboard",
    label: named("dashboard.add"),
    page: "dashboards:",
    ...addOn("dashboards"),
    core: true,
  },
  {
    id: "alert",
    label: named("alerts.add"),
    page: "alertList:",
    ...addOn("alertList"),
    core: true,
    needsTemplate: true,
    fallbackAction: "alert:template",
  },
  {
    id: "function",
    label: named("function.add"),
    page: "functionList:",
    ...addOn("functionList"),
    core: true,
  },
  {
    id: "pipeline",
    label: named("pipeline.addPipeline"),
    page: "pipelines:",
    ...addOn("createPipeline"),
    core: true,
  },
  {
    id: "alert:scheduled",
    label: named("commandPalette.newScheduledAlert"),
    page: "alertList:",
    ...addOn("alertList", { alert_type: "scheduled" }),
    needsTemplate: true,
    fallbackAction: "alert:template",
  },
  {
    id: "alert:realtime",
    label: named("commandPalette.newRealtimeAlert"),
    page: "alertList:",
    ...addOn("alertList", { alert_type: "realTime" }),
    needsTemplate: true,
    fallbackAction: "alert:template",
  },
  {
    id: "alert:composite",
    label: named("commandPalette.newCompositeAlert"),
    page: "alertList:",
    ...addOn("alertList", { alert_type: "composite" }),
    needsTemplate: true,
    fallbackAction: "alert:template",
    available: (zoConfig) => zoConfig.composite_alerts_available === true,
  },
  {
    id: "alert:import",
    label: named("alerts.importAlert"),
    page: "alertList:",
    routeName: "alertList",
    route: (org, intent) => ({
      name: "alertList",
      query: hostQuery(org, { action: "import", palette_intent: intent }),
    }),
  },
  {
    id: "alert:anomaly",
    label: named("commandPalette.newAnomalyAlert"),
    page: "alertList:anomalyDetection",
    ...plain("addAnomalyDetection", { tab: "anomalyDetection" }),
  },
  {
    id: "alert:destination",
    label: named("commandPalette.newAlertDestination"),
    page: "alertDestinations:",
    ...plain("alertDestinations", { action: "add" }),
    needsTemplate: true,
    fallbackAction: "alert:template",
  },
  {
    id: "alert:template",
    label: named("commandPalette.newAlertTemplate"),
    page: "alertTemplates:",
    ...addOn("alertTemplates"),
  },
  {
    id: "downtime",
    label: named("alerts.downtimes.newDowntime"),
    page: "downtimes:",
    ...plain("addDowntime"),
  },
  { id: "slo", label: named("slos.new"), page: "sloList:", ...plain("addSlo") },
  {
    id: "slo:import",
    label: named("commandPalette.importSlo"),
    page: "sloList:",
    ...plain("importSlo"),
  },
  { id: "report", label: named("reports.add"), page: "reports:", ...plain("createReport") },
  {
    id: "dashboard:import",
    label: named("commandPalette.importDashboard"),
    page: "dashboards:",
    ...plain("importDashboard"),
  },
  {
    id: "function:import",
    label: named("commandPalette.importFunction"),
    page: "functionList:",
    ...plain("importFunction"),
  },
  {
    id: "pipeline:import",
    label: named("commandPalette.importPipeline"),
    page: "pipelines:",
    ...plain("importPipeline"),
  },
  ...SYNTHETIC_CHECK_TYPES.map((type): CreationAction => ({
    id: `synthetic:${type}`,
    label: named(syntheticLabels[type]),
    page: "synthetics:",
    routeName: "synthetics-add",
    route: (org) => syntheticsCreateRoute({ orgIdentifier: org }, type),
  })),
  {
    id: "enrichment",
    label: named("function.addEnrichmentTable"),
    page: "enrichmentTables:",
    ...addOn("enrichmentTables"),
  },
  {
    id: "cipher-key",
    label: named("cipherKey.add"),
    page: "cipherKeys:",
    ...plain("cipherKeys", { action: "add" }),
  },
  {
    id: "oncall-team",
    label: named("commandPalette.newOnCallTeam"),
    page: "onCallTeams:",
    ...plain("onCallTeams", { action: "add" }),
    onCallWrite: true,
  },
  {
    id: "llm-provider",
    label: named("commandPalette.newLlmProvider"),
    page: "llmProviders:",
    ...plain("llmProviders", { action: "add" }),
  },
  {
    id: "pipeline:destination",
    label: named("commandPalette.newPipelineDestination"),
    page: "pipelineDestinations:",
    ...addOn("pipelineDestinations"),
  },
  {
    id: "role",
    label: named("iam.addRole"),
    page: "roles:",
    ...plain("roles", { startFrom: "custom" }),
  },
  {
    id: "banner",
    label: named("commandPalette.newBanner"),
    page: "announcementBanners:",
    ...plain("announcementBannerEditor"),
  },
  {
    id: "ai-toolset",
    label: named("assistant.toolsets.add"),
    page: "aiToolsets:",
    ...plain("aiToolsets", { action: "add" }),
  },
  {
    id: "eval:job",
    label: named("onlineEvals.job.createTitle"),
    page: "aiEvaluations:jobs",
    ...plain("aiEvaluations", { tab: "jobs", action: "add" }),
  },
  {
    id: "eval:scorer",
    label: named("commandPalette.newScorer"),
    page: "aiEvaluations:scorers",
    ...plain("aiEvaluations", { tab: "scorers", action: "add" }),
  },
  {
    id: "eval:score-config",
    label: named("onlineEvals.scoreConfig.createTitle"),
    page: "aiEvaluations:scoreConfigs",
    ...plain("aiEvaluations", { tab: "scoreConfigs", action: "add" }),
  },
  {
    id: "stream",
    label: named("logStream.add"),
    page: "logstreams:",
    ...addOn("logstreams"),
    available: (zoConfig) => zoConfig.user_defined_schemas_enabled === true,
  },
  {
    id: "user",
    label: named("user.add"),
    page: "iam:",
    ...addOn("users"),
  },
  {
    id: "service-account",
    label: named("serviceAccounts.add"),
    page: "serviceAccounts:",
    ...addOn("serviceAccounts"),
  },
  {
    id: "group",
    label: named("iam.addGroup"),
    page: "groups:",
    ...addOn("groups"),
  },
  {
    id: "ingestion-token",
    label: named("commandPalette.newIngestionToken"),
    page: "ingestionTokens:",
    ...addOn("ingestionTokens"),
  },
  {
    id: "folder:dashboards",
    label: named("commandPalette.newDashboardFolder"),
    page: "dashboards:",
    ...addOn("dashboards", { action: "addFolder" }),
  },
  {
    id: "folder:alerts",
    label: named("commandPalette.newAlertFolder"),
    page: "alertList:",
    ...addOn("alertList", { action: "addFolder" }),
  },
  {
    id: "folder:reports",
    label: named("commandPalette.newReportFolder"),
    page: "reports:",
    ...addOn("reports", { action: "addFolder" }),
  },
  {
    id: "regex-pattern",
    label: named("commandPalette.newRegexPattern"),
    page: "regexPatterns:",
    ...addOn("regexPatterns"),
  },
  {
    id: "oncall-routing-rule",
    label: named("commandPalette.newOnCallRoutingRule"),
    page: "onCallRouting:",
    ...addOn("onCallRouting"),
    onCallWrite: true,
  },
  {
    id: "alert-source",
    label: named("commandPalette.newExternalAlertSource"),
    page: "alertSources:",
    ...addOn("alertSources"),
  },
  {
    id: "organization",
    label: named("organization.add"),
    page: "organizations:",
    ...addOn("organizations"),
  },
  {
    id: "secret",
    label: named("commandPalette.newSecret"),
    page: "secrets:",
    ...addOn("secrets", { tab: "secrets" }),
  },
  {
    id: "secret-backend",
    label: named("commandPalette.newExternalVault"),
    page: "secrets:",
    ...addOn("secrets", { tab: "backends" }),
  },
  {
    id: "synthetics-token",
    label: named("commandPalette.newSyntheticsToken"),
    page: "syntheticsTokens:",
    ...addOn("syntheticsTokens"),
  },
  {
    id: "synthetics-location",
    label: named("commandPalette.newSyntheticsLocation"),
    page: "syntheticsLocations:",
    ...addOn("syntheticsLocations"),
  },
  {
    id: "synthetics-location:import",
    label: named("commandPalette.importSyntheticsLocations"),
    page: "syntheticsLocations:",
    ...addOn("syntheticsLocations", { action: "import" }),
  },
  {
    id: "regex-pattern:import",
    label: named("commandPalette.importRegexPattern"),
    page: "regexPatterns:",
    ...addOn("regexPatterns", { action: "import" }),
  },
  {
    id: "domain:link",
    label: named("commandPalette.linkDomain"),
    page: "orgDomainMapping:",
    ...addOn("orgDomainMapping", { tab: "linked" }),
  },
  {
    id: "domain:mapping",
    label: named("commandPalette.addDomainMapping"),
    page: "orgDomainMapping:",
    ...addOn("orgDomainMapping", { tab: "mappings" }),
  },
  {
    id: "domain:block-users",
    label: named("commandPalette.blockUsers"),
    page: "orgDomainMapping:",
    ...addOn("orgDomainMapping", { tab: "access" }),
  },
  {
    id: "slack-workspace",
    label: named("commandPalette.addSlackWorkspace"),
    page: "slack:",
    ...addOn("slack"),
  },
  {
    id: "folder:synthetics",
    label: named("commandPalette.newSyntheticsFolder"),
    page: "synthetics:",
    // The folder rail only mounts on the Checks section.
    ...addOn("synthetics", { action: "addFolder", section: "checks" }),
  },
  {
    id: "folder:downtimes",
    label: named("commandPalette.newDowntimeFolder"),
    page: "downtimes:",
    ...addOn("downtimes", { action: "addFolder" }),
  },
  {
    id: "folder:prompts",
    label: named("commandPalette.newPromptFolder"),
    page: "aiPrompts:",
    ...addOn("aiPrompts", { action: "addFolder" }),
  },
  {
    id: "alert:destination:import",
    label: named("commandPalette.importAlertDestination"),
    page: "alertDestinations:",
    ...plain("alertDestinations", { action: "import" }),
  },
  {
    id: "alert:template:import",
    label: named("commandPalette.importAlertTemplate"),
    page: "alertTemplates:",
    ...addOn("alertTemplates", { action: "import" }),
  },
  {
    id: "experiment",
    label: named("commandPalette.newExperiment"),
    page: "aiExperiments:",
    ...plain("aiExperimentCreate"),
  },
  {
    id: "remote-task",
    label: named("commandPalette.newRemoteTask"),
    page: "aiRemoteTasks:",
    ...plain("aiRemoteTaskCreate"),
  },
  {
    id: "prompt",
    label: named("commandPalette.newPrompt"),
    page: "aiPrompts:",
    ...plain("aiPromptCreate"),
  },
  {
    id: "model-pricing",
    label: named("commandPalette.addModelPricing"),
    page: "modelPricing:",
    ...plain("modelPricingEditor"),
  },
  {
    id: "model-pricing:import",
    label: named("commandPalette.importModelPricing"),
    page: "modelPricing:",
    ...addOn("modelPricing", { action: "import" }),
  },
  {
    id: "funnel",
    label: named("commandPalette.newFunnel"),
    page: "productAnalyticsFunnels:",
    ...plain("productAnalyticsFunnelBuilder"),
  },
  {
    id: "named-event",
    label: named("commandPalette.newNamedEvent"),
    page: "productAnalyticsEvents:",
    ...plain("productAnalyticsEventNew"),
  },
  {
    id: "source-maps",
    label: named("commandPalette.uploadSourceMaps"),
    page: "SourceMaps:",
    ...plain("UploadSourceMaps"),
  },
  {
    id: "autoresolve-saved",
    label: named("commandPalette.newSavedAutoresolve"),
    page: "autoresolve:saved",
    ...plain("autoresolveSavedNew"),
  },
  {
    id: "fleet-config",
    label: named("commandPalette.newFleetConfiguration"),
    page: "fleet:configurations",
    routeName: "fleetConfigEditor",
    route: (org) => ({ name: "fleetConfigEditor", params: { id: "new" }, query: hostQuery(org) }),
  },
  {
    // SLO lists show the alert folders, so the form creates a folder Alerts lists too.
    id: "folder:slo",
    label: named("commandPalette.newSloFolder"),
    page: "sloList:",
    ...addOn("sloList", { action: "addFolder" }),
  },
  {
    id: "synthetics-status-page",
    label: named("commandPalette.newStatusPage"),
    page: "synthetics:section=status-pages",
    ...addOn("synthetics", { action: "addStatusPage", section: "status-pages" }),
  },
  {
    id: "synthetics-variable",
    label: named("commandPalette.newSyntheticsVariable"),
    page: "synthetics:section=variables",
    ...addOn("synthetics", { action: "addVariable", section: "variables" }),
  },
  {
    id: "dataset",
    label: named("commandPalette.newDataset"),
    page: "aiDatasets:",
    ...addOn("aiDatasets"),
  },
  {
    id: "dataset:import",
    label: named("commandPalette.importDataset"),
    page: "aiDatasets:",
    ...addOn("aiDatasets", { action: "import" }),
  },
  {
    id: "annotation-queue",
    label: named("commandPalette.newAnnotationQueue"),
    page: "aiQueues:",
    ...addOn("aiQueues"),
  },
  {
    id: "cost-alert",
    label: named("commandPalette.newCostAlert"),
    page: "aiBudgets:",
    ...addOn("aiBudgets"),
  },
  {
    id: "fleet",
    label: named("commandPalette.newFleet"),
    page: "fleet:fleets",
    ...addOn("fleet", { tab: "fleets", action: "addFleet" }),
  },
  {
    id: "fleet-token",
    label: named("commandPalette.newEnrollmentToken"),
    page: "fleet:fleets",
    ...addOn("fleet", { tab: "fleets", action: "addToken" }),
  },
  {
    id: "fleet-collector",
    label: named("commandPalette.addCollector"),
    page: "fleet:fleets",
    ...addOn("fleet", { tab: "fleets", action: "addCollector" }),
  },
  {
    id: "fleet-config:import",
    label: named("commandPalette.importFleetConfiguration"),
    page: "fleet:configurations",
    ...addOn("fleet", { tab: "configurations", action: "importYaml" }),
  },
  {
    id: "detection",
    label: named("commandPalette.newDetection"),
    page: "securityDetections:",
    ...addOn("securityDetections"),
    available: securityEnabled,
  },
  {
    id: "allowlist",
    label: named("commandPalette.newAllowlist"),
    page: "securityDetections:",
    ...addOn("securityDetections", { action: "addAllowlist" }),
    available: securityEnabled,
  },
  {
    id: "intel",
    label: named("commandPalette.newIntelIndicator"),
    page: "securityIntel:",
    ...addOn("securityIntel"),
    available: securityEnabled,
  },
  {
    id: "intel:import",
    label: named("commandPalette.importIntelFile"),
    page: "securityIntel:",
    ...addOn("securityIntel", { action: "import" }),
    available: securityEnabled,
  },
  {
    id: "intel:import-feed",
    label: named("commandPalette.importIntelFeed"),
    page: "securityIntel:",
    ...addOn("securityIntel", { action: "importFeed" }),
    available: securityEnabled,
  },
  {
    id: "semantic-groups:import",
    label: named("commandPalette.importSemanticGroups"),
    page: "correlationSettings::tab=field-aliases",
    routeName: "correlationSettings",
    route: (org, intent) => ({
      name: "correlationSettings",
      params: { tab: "field-aliases" },
      query: hostQuery(org, { action: "import", palette_intent: intent }),
    }),
  },
];

/** The action that replaces `action` while the org has no alert template. */
export const fallbackFor = (action: CreationAction): CreationAction | undefined =>
  CREATION_ACTIONS.find((candidate) => candidate.id === action.fallbackAction);
