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

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { PROVIDER_TYPES } from "@/enterprise/components/onlineEvals/forms/ProviderFormPage.schema";
import { JOB_PRESETS } from "@/components/iam/roles/jobPresets";
import { PROVIDERS, providerProduct } from "@/views/Secrets/secretStore";
import { awsIntegrations } from "@/utils/awsIntegrations";
import { SLI_TYPES, type SliType } from "@/ts/interfaces/slo";
import { featureState } from "@/utils/featureGate";
import { readSlackOrgConfig } from "@/utils/slackSettings";
import type { SectionAccess } from "@/utils/sectionAccess";
import type { PaletteEnv } from "./pageTable";
import { HISTORY_ROWS } from "./historyRows";
import { FIELD_ROWS } from "./fieldRows";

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
  /** A member working in another org opens the row in the _meta org when only that org passes its rule. */
  inMeta?: boolean;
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
  ["grafana", "Grafana"],
  ["github", "GitHub"],
  ["gitlab", "GitLab"],
  ["linear", "Linear"],
  ["jira", "Jira"],
  ["confluence", "Confluence"],
  ["argocd", "Argo CD"],
  ["slack", "Slack"],
  ["pagerduty", "PagerDuty"],
  ["servicenow", "ServiceNow"],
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

const SLI_LABELS: Record<SliType, I18nKey> = {
  count: "slos.type.count",
  time_slice: "slos.type.timeSlice",
  alert: "slos.type.alert",
};

// Profiles is a toggle only while profiling is on, and it is locked as the license locks it.
const profilesToggle = (env: PaletteEnv): SectionAccess => {
  const locked = featureState(env.zoConfig.features, "continuous_profiling") === "locked";
  return {
    visible: !!env.zoConfig.profiling_enabled,
    ...(locked ? { locked: true, licenseLocked: true, feature: "continuous_profiling" } : {}),
  };
};

// The fixed presets the Add role form lists before the job presets; a spec ties both to its schema.
const ROLE_PRESETS: [string, I18nKey][] = [
  ["readonly", "iam.editRole.presetReadonlyTitle"],
  ["dbm", "iam.editRole.presetDbmTitle"],
  ["k8s", "iam.editRole.presetK8sTitle"],
  ["rum_viewer", "iam.editRole.presetRumViewerTitle"],
  ["rum_editor", "iam.editRole.presetRumEditorTitle"],
  ...JOB_PRESETS.map((preset): [string, I18nKey] => [preset.id, preset.titleKey]),
];

type HostingEntry = [string, (_t: TranslateFn) => I18nText, string[]];

// The managed hosting tabs of each database setup card; a spec checks every id and label against the cards.
const DB_HOSTINGS: [string, HostingEntry[]][] = [
  [
    "postgres",
    [
      ["rds", lit("Amazon RDS"), ["aws"]],
      ["aurora", lit("Amazon Aurora"), ["aws"]],
      ["cloud-sql", lit("Google Cloud SQL"), ["gcp", "google"]],
      ["alloydb", lit("AlloyDB"), ["gcp", "google"]],
      ["azure", lit("Azure Database"), ["microsoft"]],
    ],
  ],
  [
    "mysql",
    [
      ["rds", lit("Amazon RDS"), ["aws"]],
      ["aurora", lit("Amazon Aurora"), ["aws"]],
      ["cloud-sql", lit("Google Cloud SQL"), ["gcp", "google"]],
      ["azure", lit("Azure Database"), ["microsoft"]],
    ],
  ],
  ["mariadb", [["rds", lit("Amazon RDS"), ["aws"]]]],
  [
    "sqlserver",
    [
      ["rds", lit("Amazon RDS"), ["aws"]],
      ["azure-sql-database", key("dbmSources.sqlserver.hostingAzureSqlDbLabel"), ["microsoft"]],
      ["azure-managed-instance", key("dbmSources.sqlserver.hostingAzureMiLabel"), ["microsoft"]],
      ["cloud-sql", lit("Google Cloud SQL"), ["gcp", "google"]],
    ],
  ],
  ["mongodb", [["atlas", lit("MongoDB Atlas"), ["cloud", "managed"]]]],
  ["clickhouse", [["cloud", lit("ClickHouse Cloud"), ["managed"]]]],
  [
    "oracle",
    [
      ["rds", lit("Amazon RDS for Oracle"), ["aws"]],
      ["autonomous", lit("Autonomous Database"), ["cloud", "managed"]],
    ],
  ],
];

const PROFILE_VIEWS: [string, I18nKey][] = [
  ["top", "profiles.viewTop"],
  ["flame", "profiles.viewFlame"],
  ["tree", "profiles.viewTree"],
  ["sandwich", "profiles.viewSandwich"],
  ["compare", "profiles.viewCompare"],
];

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
  ...SLI_TYPES.map((id): OptionRow => ({
    host: "sloList:",
    route: "addSlo",
    create: "slos.new",
    label: key(SLI_LABELS[id]),
    query: { sli_type: id },
    intent: true,
    keywords: ["slo", "sli", "objective"],
  })),
  ...(["training", "inference"] as const).map((kind): OptionRow => ({
    host: "aiFactoryWorkloads:",
    label: key(`aiFactory.workloads.${kind}`),
    query: { kind },
    keywords: ["gpu", "jobs"],
  })),
  ...STREAM_TYPES.map(([id, label, when]): OptionRow => ({
    host: "logstreams:",
    label: key(label),
    query: { type: id },
    intent: true,
    keywords: ["stream", "streams"],
    when,
  })),
  ...awsIntegrations
    .filter((tile) => !tile.comingSoon)
    .map((tile): OptionRow => ({
      host: "AWSConfig:",
      label: lit(tile.displayName),
      query: { search: tile.displayName },
      intent: true,
      keywords: ["aws", "amazon", "cloud", tile.name],
    })),
  ...DB_HOSTINGS.flatMap(([db, hostings]) =>
    hostings.map(([id, label, words]): OptionRow => ({
      host: `${db}:`,
      label,
      query: { hosting: id },
      intent: true,
      keywords: ["hosting", "managed", "setup", ...words],
    })),
  ),
  ...PROVIDERS.map((provider): OptionRow => ({
    host: "secrets:",
    create: "secrets.addBackend",
    label: () => providerProduct(provider),
    query: { tab: "backends", action: "add", provider },
    intent: true,
    keywords: ["vault", "secret manager", "kms", "external"],
  })),
  ...PROVIDER_TYPES.map((type): OptionRow => ({
    host: "llmProviders:",
    create: "commandPalette.newLlmProvider",
    label: lit(String(type.label)),
    query: { action: "add", provider_type: type.value },
    intent: true,
    keywords: ["llm", "model", "provider"],
  })),
  ...PROFILE_VIEWS.map(([id, label]): OptionRow => ({
    host: "profiles:",
    label: key(label),
    query: { view: id },
    intent: true,
    keywords: ["profile", "profiling", "cpu"],
  })),
  ...ROLE_PRESETS.map(([id, label]): OptionRow => ({
    host: "roles:",
    create: "iam.addRole",
    label: key(label),
    query: { startFrom: id },
    keywords: ["preset", "starter"],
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
  ...HISTORY_ROWS,
  ...FIELD_ROWS,
];
