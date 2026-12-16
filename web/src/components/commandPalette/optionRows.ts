import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { featureState } from "@/utils/featureGate";
import { readSlackOrgConfig } from "@/utils/slackSettings";
import type { SectionAccess } from "@/utils/sectionAccess";
import type { PaletteEnv } from "./pageTable";

/** The host page's own state, as far as an option's rule needs to read it. */
export interface OptionHost {
  metaOrg?: string;
}

/** A choice inside a page, opened through the query the page reads. */
export interface OptionRow {
  /** Id of the listed page the option lives in; the row lists only while that page does. */
  host: string;
  /** Route name, when the option opens another route than its host's, such as a create form. */
  route?: string;
  label: (_t: TranslateFn) => I18nText;
  query: Record<string, string>;
  keywords?: string[];
  /** A query that equals one of these lists the row with its siblings. */
  topics?: string[];
  /** The label of the create command the row opens, which then heads the row in place of the host page. */
  create?: I18nKey;
  /** The host reads its param again on a repeat pick, so the row's route carries a fresh nonce. */
  intent?: boolean;
  /** The host list disables its create button while the org has no alert template. */
  needsTemplate?: boolean;
  /** A rule on top of the host's own. */
  when?: (_env: PaletteEnv, _host: OptionHost) => SectionAccess;
}

const key = (name: I18nKey) => (t: TranslateFn) => t(name);
const lit = (text: string) => () => raw(text);

const MCP_CLIENTS = [
  "claudeCode",
  "codex",
  "cursor",
  "vscode",
  "claudeDesktop",
  "windsurf",
  "chatgpt",
  "antigravity",
  "opencode",
  "openclaw",
  "hermes",
] as const;

const MCP_CLIENT_WORDS: Partial<Record<(typeof MCP_CLIENTS)[number], string[]>> = {
  claudeCode: ["claude", "anthropic", "cli"],
  claudeDesktop: ["claude", "anthropic"],
  codex: ["openai"],
  chatgpt: ["openai"],
  vscode: ["vscode", "visual studio code", "code"],
};

// The ids config/prebuilt-ai-toolsets.json ships; a spec reads that file and fails on drift.
const TOOLSET_PRESETS: [string, string][] = [
  ["datadog", "Datadog"],
  ["dynatrace", "Dynatrace"],
  ["github", "GitHub"],
  ["grafana", "Grafana"],
  ["kubernetes", "Kubernetes"],
];

const KUBERNETES_VIEWS: [string, I18nKey][] = [
  ["pods", "infra.k8s2.viewPods"],
  ["deployments", "infra.k8s2.viewDeployments"],
  ["daemonsets", "infra.k8s2.viewDaemonSets"],
  ["statefulsets", "infra.k8s2.viewStatefulSets"],
  ["replicasets", "infra.k8s2.viewReplicaSets"],
  ["jobs", "infra.k8s2.viewJobs"],
  ["cronjobs", "infra.k8s2.viewCronJobs"],
  ["nodes", "infra.k8s2.viewNodes"],
  ["namespaces", "infra.k8s2.viewNamespaces"],
  ["events", "infra.k8s2.viewEvents"],
  ["pvcs", "infra.k8s2.viewPvcs"],
  ["hpas", "infra.k8s2.viewHpas"],
  ["map", "infra.k8s2.viewMap"],
  ["dependencies", "infra.k8s2.viewDependencies"],
];

const RUM_PLATFORMS: [string, I18nKey, string[]][] = [
  ["browser", "ingestion.rumPlatformBrowser", ["web", "javascript"]],
  ["react-native", "ingestion.rumPlatformReactNative", ["mobile"]],
  ["android", "ingestion.rumPlatformAndroid", ["mobile", "kotlin"]],
  ["ios", "ingestion.rumPlatformIOS", ["mobile", "iphone", "swift"]],
];

const slack = (name: "appTile" | "webhookTile") => (t: TranslateFn) =>
  t(`slackApp.destination.${name}`, { product: raw("Slack") });

// The Slack app tile is disabled in the form unless the server offers the app on this edition.
const slackAppOffered = (env: PaletteEnv): SectionAccess => ({
  visible:
    (env.context.isEnterprise || env.context.isCloud) && readSlackOrgConfig(env.zoConfig).enabled,
});

const DESTINATION_TYPES: [string, (_t: TranslateFn) => I18nText, string[]][] = [
  ["slack_app", slack("appTile"), ["slack", "chat"]],
  ["slack", slack("webhookTile"), ["slack", "chat"]],
  ["pagerduty", lit("PagerDuty"), ["pager", "oncall", "incident"]],
  ["opsgenie", lit("Opsgenie"), ["pager", "oncall", "incident"]],
  ["servicenow", lit("ServiceNow"), ["ticket", "incident"]],
  ["jira", lit("Jira"), ["ticket", "issue"]],
  ["msteams", lit("Microsoft Teams"), ["teams", "chat"]],
  ["discord", lit("Discord"), ["chat"]],
  ["email", key("alerts.email"), ["mail", "smtp"]],
  ["custom", key("alerts.customDestination"), ["webhook", "http"]],
];

const SLI_TYPES: [string, I18nKey][] = [
  ["count", "slos.type.count"],
  ["time_slice", "slos.type.timeSlice"],
  ["alert", "slos.type.alert"],
];

// Profiles is a toggle only while profiling is on, and it is locked as the license locks it.
const profilesToggle = (env: PaletteEnv): SectionAccess => {
  const locked = featureState(env.zoConfig.features, "continuous_profiling") === "locked";
  return {
    visible: !!env.zoConfig.profiling_enabled,
    ...(locked ? { locked: true, licenseLocked: true } : {}),
  };
};

const STREAM_TYPES: [string, I18nKey, OptionRow["when"]][] = [
  ["logs", "logStream.labelLogs", undefined],
  ["metrics", "logStream.labelMetrics", undefined],
  ["traces", "logStream.labelTraces", undefined],
  ["profiles", "logStream.labelProfiles", profilesToggle],
  ["metadata", "logStream.labelMetadata", undefined],
];

const metaOnly = (env: PaletteEnv, host: OptionHost): SectionAccess => ({
  visible: env.context.isMeta || !!host.metaOrg,
});

const DOMAIN_TABS: [string, I18nKey, OptionRow["when"]][] = [
  ["linked", "settings.orgDomainMapping.linkedTab", undefined],
  ["mappings", "settings.orgDomainMapping.mappingsTab", undefined],
  ["signin", "settings.orgDomainMapping.signInTab", undefined],
  ["access", "settings.orgDomainMapping.accessTab", undefined],
  ["requests", "settings.orgDomainMapping.requestsTab", metaOnly],
];

/** Choices inside a page, in the order they rank on a tie; each lists with its host page. */
export const OPTION_ROWS: OptionRow[] = [
  ...MCP_CLIENTS.map((id): OptionRow => ({
    host: "mcpServer:",
    label: key(`ingestion.mcp.clients.${id}`),
    query: { client: id },
    intent: true,
    keywords: ["mcp", "model context protocol", ...(MCP_CLIENT_WORDS[id] ?? [])],
    topics: ["mcp"],
  })),
  ...TOOLSET_PRESETS.map(([id, label]): OptionRow => ({
    host: "aiToolsets:",
    create: "assistant.toolsets.add",
    label: lit(label),
    query: { action: "add", preset: id },
    keywords: ["mcp", "toolset", "integration", "connect"],
  })),
  {
    host: "aiToolsets:",
    create: "assistant.toolsets.add",
    label: key("aiToolset.addCustomMcp"),
    query: { action: "add", kind: "mcp" },
    keywords: ["mcp", "model context protocol", "server", "toolset"],
    topics: ["mcp"],
  },
  {
    host: "aiToolsets:",
    create: "assistant.toolsets.add",
    label: key("aiToolset.addCustomSkill"),
    query: { action: "add", kind: "skill" },
    keywords: ["skill", "toolset"],
  },
  ...KUBERNETES_VIEWS.map(([id, label]): OptionRow => ({
    host: "infraKubernetes:",
    label: key(label),
    query: { view: id },
    keywords: ["k8s", "kube"],
    topics: ["kubernetes", "k8s"],
  })),
  ...RUM_PLATFORMS.map(([id, label, words]): OptionRow => ({
    host: "frontendMonitoring:",
    label: key(label),
    query: { platform: id },
    intent: true,
    keywords: ["rum", "sdk", "setup", ...words],
  })),
  ...DESTINATION_TYPES.map(([id, label, words]): OptionRow => ({
    host: "alertDestinations:",
    create: "commandPalette.newAlertDestination",
    label,
    query: { action: "add", type: id },
    intent: true,
    keywords: ["destination", "notify", "notification", ...words],
    needsTemplate: true,
    when: id === "slack_app" ? slackAppOffered : undefined,
  })),
  ...SLI_TYPES.map(([id, label]): OptionRow => ({
    host: "sloList:",
    route: "addSlo",
    create: "slos.new",
    label: key(label),
    query: { sli_type: id },
    intent: true,
    keywords: ["slo", "sli", "objective"],
  })),
  ...STREAM_TYPES.map(([id, label, when]): OptionRow => ({
    host: "logstreams:",
    label: key(label),
    query: { type: id },
    intent: true,
    keywords: ["stream", "streams"],
    when,
  })),
  ...DOMAIN_TABS.map(([id, label, when]): OptionRow => ({
    host: "orgDomainMapping:",
    label: key(label),
    query: { tab: id },
    keywords: ["domain", "sso"],
    when,
  })),
  {
    host: "metrics:",
    label: key("metrics.explorer.modeVisualize"),
    query: { mode: "visualize" },
    keywords: ["chart", "graph"],
  },
  {
    host: "metrics:",
    label: key("metrics.explorer.modeWorkspace"),
    query: { mode: "workspace" },
    keywords: ["workspace", "saved"],
  },
];
