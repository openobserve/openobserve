import type { RouteLocationRaw } from "vue-router";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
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
  | "workflow"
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
  | "eval:score-config";

/** Opens an existing page's own create flow. Each one lists only while the page it opens is listed and unlocked. */
export interface CreationAction {
  id: CreationActionId;
  label: (_t: TranslateFn) => I18nText;
  /** Id of the palette page that hosts the flow; the action lists only while it does. */
  page: string;
  /** The route the action opens; `intent` is a fresh nonce so a repeat pick re-fires the host page's watcher. */
  route: (_org: string, _intent: string) => RouteLocationRaw;
  /** Listed in the browse view; every other action needs a typed query. */
  core?: boolean;
  /** Needs an alert template: the list disables its New alert button while the org has none. */
  needsTemplate?: boolean;
  /** The page closes its create flow after an observed 403, so the action follows it. */
  onCallWrite?: boolean;
  /** The host page opens its dialog only when it mounts, so the row is hidden while that page is the current one. */
  mountOnly?: boolean;
}

const named = (key: I18nKey) => (t: TranslateFn) => t(key);

const hostQuery = (org: string, extra: Record<string, string> = {}) => ({
  org_identifier: org,
  ...extra,
});

/** A list page that opens its own add dialog for `action=add`, and re-opens it on a repeat pick through `palette_intent`. */
const addOn =
  (name: string, extra: Record<string, string> = {}) =>
  (org: string, intent: string) =>
    ({
      name,
      query: hostQuery(org, { action: "add", ...extra, palette_intent: intent }),
    }) satisfies RouteLocationRaw;

const plain =
  (name: string, extra: Record<string, string> = {}) =>
  (org: string) =>
    ({ name, query: hostQuery(org, extra) }) satisfies RouteLocationRaw;

const syntheticLabels: Record<(typeof SYNTHETIC_CHECK_TYPES)[number], I18nKey> = {
  browser: "synthetics.newCheck.browser",
  http: "synthetics.newCheck.http",
  tcp: "synthetics.newCheck.tcp",
  tls: "synthetics.newCheck.tls",
  ssh: "synthetics.newCheck.ssh",
};

export const CREATION_ACTIONS: CreationAction[] = [
  {
    id: "dashboard",
    label: named("dashboard.add"),
    page: "dashboards:",
    route: addOn("dashboards"),
    core: true,
  },
  {
    id: "alert",
    label: named("alerts.add"),
    page: "alertList:",
    route: addOn("alertList"),
    core: true,
    needsTemplate: true,
  },
  {
    id: "function",
    label: named("function.add"),
    page: "functionList:",
    route: addOn("functionList"),
    core: true,
  },
  {
    id: "pipeline",
    label: named("pipeline.addPipeline"),
    page: "pipelines:",
    route: addOn("createPipeline"),
    core: true,
  },
  {
    id: "alert:scheduled",
    label: named("commandPalette.newScheduledAlert"),
    page: "alertList:",
    route: addOn("alertList", { alert_type: "scheduled" }),
    needsTemplate: true,
  },
  {
    id: "alert:realtime",
    label: named("commandPalette.newRealtimeAlert"),
    page: "alertList:",
    route: addOn("alertList", { alert_type: "realTime" }),
    needsTemplate: true,
  },
  {
    id: "alert:import",
    label: named("alerts.importAlert"),
    page: "alertList:",
    route: (org, intent) => ({
      name: "alertList",
      query: hostQuery(org, { action: "import", palette_intent: intent }),
    }),
  },
  {
    id: "alert:anomaly",
    label: named("alerts.addAnomalyMode"),
    page: "alertList:anomalyDetection",
    route: plain("addAnomalyDetection", { tab: "anomalyDetection" }),
  },
  {
    id: "alert:destination",
    label: named("commandPalette.newAlertDestination"),
    page: "alertDestinations:",
    route: plain("alertDestinations", { action: "add" }),
    needsTemplate: true,
  },
  {
    id: "alert:template",
    label: named("commandPalette.newAlertTemplate"),
    page: "alertTemplates:",
    route: plain("alertTemplates", { action: "add" }),
    mountOnly: true,
  },
  {
    id: "downtime",
    label: named("alerts.downtimes.newDowntime"),
    page: "downtimes:",
    route: plain("addDowntime"),
  },
  { id: "slo", label: named("slos.new"), page: "sloList:", route: plain("addSlo") },
  {
    id: "slo:import",
    label: named("slos.import.title"),
    page: "sloList:",
    route: plain("importSlo"),
  },
  { id: "report", label: named("reports.add"), page: "reports:", route: plain("createReport") },
  {
    id: "dashboard:import",
    label: named("dashboard.importDashboard"),
    page: "dashboards:",
    route: plain("importDashboard"),
  },
  {
    id: "function:import",
    label: named("function.import.title"),
    page: "functionList:",
    route: plain("importFunction"),
  },
  {
    id: "pipeline:import",
    label: named("commandPalette.importPipeline"),
    page: "pipelines:",
    route: plain("importPipeline"),
  },
  {
    id: "workflow",
    label: named("workflow.create"),
    page: "workflows:",
    route: plain("createWorkflow"),
  },
  ...SYNTHETIC_CHECK_TYPES.map((type): CreationAction => ({
    id: `synthetic:${type}`,
    label: (t) => t("synthetics.newCheck.pageTitle", { label: t(syntheticLabels[type]) }),
    page: "synthetics:",
    route: (org) => syntheticsCreateRoute({ orgIdentifier: org }, type),
  })),
  {
    id: "enrichment",
    label: named("function.addEnrichmentTable"),
    page: "enrichmentTables:",
    route: plain("enrichmentTables", { action: "add" }),
    mountOnly: true,
  },
  {
    id: "cipher-key",
    label: named("cipherKey.add"),
    page: "cipherKeys:",
    route: plain("cipherKeys", { action: "add" }),
  },
  {
    id: "oncall-team",
    label: named("commandPalette.newOnCallTeam"),
    page: "onCallTeams:",
    route: plain("onCallTeams", { action: "add" }),
    onCallWrite: true,
  },
  {
    id: "llm-provider",
    label: named("commandPalette.newLlmProvider"),
    page: "llmProviders:",
    route: plain("llmProviders", { action: "add" }),
  },
  {
    id: "pipeline:destination",
    label: named("commandPalette.newPipelineDestination"),
    page: "pipelineDestinations:",
    route: plain("pipelineDestinations", { action: "add" }),
    mountOnly: true,
  },
  {
    id: "role",
    label: named("iam.addRole"),
    page: "roles:",
    route: plain("roles", { startFrom: "custom" }),
  },
  {
    id: "banner",
    label: named("announcements.settings.addBanner"),
    page: "announcementBanners:",
    route: plain("announcementBannerEditor"),
  },
  {
    id: "ai-toolset",
    label: named("assistant.toolsets.add"),
    page: "aiToolsets:",
    route: plain("aiToolsets", { action: "add" }),
  },
  {
    id: "eval:job",
    label: named("onlineEvals.job.createTitle"),
    page: "aiEvaluations:jobs",
    route: plain("aiEvaluations", { tab: "jobs", action: "add" }),
  },
  {
    id: "eval:scorer",
    label: named("onlineEvals.scorerTypeDialog.title"),
    page: "aiEvaluations:scorers",
    route: plain("aiEvaluations", { tab: "scorers", action: "add" }),
  },
  {
    id: "eval:score-config",
    label: named("onlineEvals.scoreConfig.createTitle"),
    page: "aiEvaluations:scoreConfigs",
    route: plain("aiEvaluations", { tab: "scoreConfigs", action: "add" }),
  },
];
