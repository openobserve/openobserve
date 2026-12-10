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

import { computed, type ComputedRef } from "vue";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import { gt, raw, type I18nKey, type I18nText } from "@/types/i18n";
import { featureState, type FeatureState, type FeatureStates } from "@/utils/featureGate";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { LockedSource } from "@/utils/enterpriseLockedAnalytics";
import type { FeatureIllustrationId, FeaturePreviewId } from "@/utils/featurePreviews";

/** Every surface calls `checkFeatureAccess` with a key from here, never its own edition check. */
export type FeatureKey =
  | "enterprise"
  | "rbac"
  | "cipherKeys"
  | "aiToolsets"
  | "regexPatterns"
  | "domainManagement"
  | "passwordPolicy"
  | "pipelineDestinations"
  | "storageSettings"
  | "queryManagement"
  | "nodes"
  | "license"
  | "correlationSettings"
  | "llmProviders"
  | "genAiAgentMapping"
  | "incidents"
  | "workflows"
  | "oncall"
  | "logPatterns"
  | "correlation"
  | "aiAssistant"
  | "alertInsights"
  | "agentGraph"
  | "agentBehavior"
  | "discovery"
  | "queues"
  | "datasets"
  | "prompts"
  | "playground"
  | "experiments"
  | "remoteTasks"
  | "evaluations"
  | "scheduledSearch"
  | "customBranding"
  | "slack"
  | "searchInspector"
  | "pipelineBackfill"
  | "privateLocations"
  | "downtimes"
  | "alertCalibration"
  | "anomalyDetection"
  | "semanticGroups"
  | "dbmInsights"
  | "federatedSearch"
  | "auditTrail"
  | "metricsDownsampling"
  | "rateLimiting"
  | "sreAgent";

/** Edition flags plus RBAC's backend toggle; other runtime `*_enabled` flags are the caller's hide condition. */
export interface FeatureGateContext {
  isEnterprise: boolean;
  isCloud: boolean;
  /** Defaults open (`!== false`) so a cold load with an empty `zoConfig` does not lock out RBAC users. */
  rbac: boolean;
}

/** Takes the caller's `zoConfig` rather than importing the store, so this module stays `@/stores`-free. */
export function buildFeatureGateContext(
  zoConfig?: { rbac_enabled?: boolean } | null,
): FeatureGateContext {
  return {
    isEnterprise: config.isEnterprise == "true",
    isCloud: config.isCloud == "true",
    rbac: zoConfig?.rbac_enabled !== false,
  };
}

/** The four catalog columns; a feature belongs to exactly one. */
export const FEATURE_CATEGORIES = ["security", "scale", "ai", "analysis"] as const;
export type FeatureCategory = (typeof FEATURE_CATEGORIES)[number];

export type FeatureChip = "enterprise" | "beta" | "ha";

/** Where every feature doc lives; `docsPath` is relative to it and ends with a slash. */
export const FEATURE_DOCS_BASE_URL = "https://openobserve.ai/docs/";

/** Where every feature blog post lives; `blogPath` is relative to it. */
export const FEATURE_BLOG_BASE_URL = "https://openobserve.ai/blog/";

const DEFAULT_BENEFIT_ICON: IconName = "check";

interface FeatureGateDefinition {
  predicate: (ctx: FeatureGateContext) => boolean;
  /** An EXISTING menu/settings label key, interpolated into the generic locked message. */
  labelKey: I18nKey;
  /** The benefit-led sentence shown as the headline of the feature's own page. */
  pitchKey: I18nKey;
  icon: IconName;
  category: FeatureCategory;
  /** Verified path under {@link FEATURE_DOCS_BASE_URL}; omit when the feature has no docs page. */
  docsPath?: string;
  /** Verified path under {@link FEATURE_BLOG_BASE_URL}; omit when there is no post. */
  blogPath?: string;
  maturity?: "beta";
  /** Needs a high-availability deployment. */
  ha?: boolean;
  /** Exactly three one-line benefits; required so a new gate cannot ship without its pitch. */
  benefitKeys: readonly [I18nKey, I18nKey, I18nKey];
  /** One small icon per benefit row, in order; the check icon when omitted. */
  benefitIcons?: readonly [IconName, IconName, IconName];
  /** A bundled screenshot, see featurePreviews.ts. */
  preview?: FeaturePreviewId;
  /** An interactive illustration that replaces the category one, see featurePreviews.ts. */
  illustration?: FeatureIllustrationId;
  /** False for a self-hosted-only feature: pure Cloud then reports it hidden, not locked. */
  cloudOffers?: false;
  /** Listed in the catalog and given a page, but no in-app surface is locked by it. */
  showcase?: boolean;
}

const FEATURE_GATES: Record<FeatureKey, FeatureGateDefinition> = {
  // Generic "needs Enterprise" gate, e.g. the Traces Service Graph tab, with no label of its own.
  // Self-hosted only: Cloud does not offer it.
  enterprise: {
    predicate: (c) => c.isEnterprise,
    labelKey: "menu.serviceGraph",
    icon: "account-tree",
    pitchKey: "enterpriseFeature.pitch.serviceGraph",
    category: "analysis",
    docsPath: "user-guide/data-exploration/traces/service-graph/",
    illustration: "serviceGraph",
    benefitIcons: ["alt-route", "monitor-heart", "fork-right"],
    benefitKeys: [
      "enterpriseFeature.benefits.enterprise.first",
      "enterpriseFeature.benefits.enterprise.second",
      "enterpriseFeature.benefits.enterprise.third",
    ],
    cloudOffers: false,
  },
  // Covers groups, roles and quota (quota also needs meta-org, hidden at the call site).
  // Cloud offers RBAC, so it stays visible-but-locked.
  rbac: {
    illustration: "rbac",
    predicate: (c) => (c.isEnterprise || c.isCloud) && c.rbac,
    labelKey: "iam.sectionPermissions",
    icon: "admin-panel-settings",
    pitchKey: "enterpriseFeature.pitch.rbac",
    category: "security",
    ha: true,
    docsPath:
      "user-guide/account-administration/identity-and-access-management/role-based-access-control/",
    benefitKeys: [
      "enterpriseFeature.benefits.rbac.first",
      "enterpriseFeature.benefits.rbac.second",
      "enterpriseFeature.benefits.rbac.third",
    ],
  },
  // This whole batch is self-hosted-only: no self-serve "upgrade" story on
  // Cloud exists for managing your own nodes, cipher keys, or license.
  cipherKeys: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.cipherKeys",
    icon: "key",
    pitchKey: "enterpriseFeature.pitch.cipherKeys",
    category: "security",
    docsPath: "user-guide/account-administration/management/cipher-keys/",
    benefitKeys: [
      "enterpriseFeature.benefits.cipherKeys.first",
      "enterpriseFeature.benefits.cipherKeys.second",
      "enterpriseFeature.benefits.cipherKeys.third",
    ],
    cloudOffers: false,
  },
  aiToolsets: {
    predicate: (c) => c.isEnterprise,
    labelKey: "aiToolset.header",
    icon: "extension",
    pitchKey: "enterpriseFeature.pitch.aiToolsets",
    category: "ai",
    docsPath: "integration/ai/custom-toolsets/",
    benefitKeys: [
      "enterpriseFeature.benefits.aiToolsets.first",
      "enterpriseFeature.benefits.aiToolsets.second",
      "enterpriseFeature.benefits.aiToolsets.third",
    ],
    cloudOffers: false,
  },
  regexPatterns: {
    predicate: (c) => c.isEnterprise,
    labelKey: "regex_patterns.title",
    icon: "shield",
    pitchKey: "enterpriseFeature.pitch.regexPatterns",
    category: "security",
    docsPath: "user-guide/account-administration/management/sensitive-data-redaction/",
    preview: "regexPatterns",
    blogPath: "sensitive-data-redaction-openobserve/",
    benefitKeys: [
      "enterpriseFeature.benefits.regexPatterns.first",
      "enterpriseFeature.benefits.regexPatterns.second",
      "enterpriseFeature.benefits.regexPatterns.third",
    ],
    cloudOffers: false,
  },
  domainManagement: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.ssoDomainRestrictions",
    icon: "verified-user",
    pitchKey: "enterpriseFeature.pitch.domainManagement",
    category: "security",
    ha: true,
    docsPath: "user-guide/account-administration/management/sso-domain-restrictions/",
    benefitKeys: [
      "enterpriseFeature.benefits.domainManagement.first",
      "enterpriseFeature.benefits.domainManagement.second",
      "enterpriseFeature.benefits.domainManagement.third",
    ],
    cloudOffers: false,
  },
  passwordPolicy: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.passwordPolicy",
    icon: "lock",
    pitchKey: "enterpriseFeature.pitch.passwordPolicy",
    category: "security",
    benefitKeys: [
      "enterpriseFeature.benefits.passwordPolicy.first",
      "enterpriseFeature.benefits.passwordPolicy.second",
      "enterpriseFeature.benefits.passwordPolicy.third",
    ],
    cloudOffers: false,
  },
  pipelineDestinations: {
    predicate: (c) => c.isEnterprise,
    labelKey: "pipeline_destinations.header",
    icon: "alt-route",
    pitchKey: "enterpriseFeature.pitch.pipelineDestinations",
    category: "analysis",
    docsPath: "user-guide/data-processing/pipelines/remote-destination/",
    benefitKeys: [
      "enterpriseFeature.benefits.pipelineDestinations.first",
      "enterpriseFeature.benefits.pipelineDestinations.second",
      "enterpriseFeature.benefits.pipelineDestinations.third",
    ],
    cloudOffers: false,
  },
  storageSettings: {
    predicate: (c) => c.isEnterprise,
    labelKey: "storage_settings.tabLabel",
    icon: "database",
    pitchKey: "enterpriseFeature.pitch.storageSettings",
    category: "scale",
    maturity: "beta",
    docsPath: "administration/maintenance/storage-management/bring-your-own-bucket/",
    benefitKeys: [
      "enterpriseFeature.benefits.storageSettings.first",
      "enterpriseFeature.benefits.storageSettings.second",
      "enterpriseFeature.benefits.storageSettings.third",
    ],
    cloudOffers: false,
  },
  queryManagement: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.queryManagement",
    icon: "insights",
    pitchKey: "enterpriseFeature.pitch.queryManagement",
    category: "scale",
    docsPath: "user-guide/account-administration/management/query-management/",
    benefitKeys: [
      "enterpriseFeature.benefits.queryManagement.first",
      "enterpriseFeature.benefits.queryManagement.second",
      "enterpriseFeature.benefits.queryManagement.third",
    ],
    cloudOffers: false,
  },
  // Not enterprise-only: OSS clusters too and its node list API answers; pure Cloud hides it via
  // `cloudOffers`.
  nodes: {
    predicate: (c) => c.isEnterprise || !c.isCloud,
    labelKey: "settings.nodes",
    icon: "dns",
    pitchKey: "enterpriseFeature.pitch.nodes",
    category: "scale",
    docsPath: "user-guide/account-administration/management/nodes/",
    benefitKeys: [
      "enterpriseFeature.benefits.nodes.first",
      "enterpriseFeature.benefits.nodes.second",
      "enterpriseFeature.benefits.nodes.third",
    ],
    cloudOffers: false,
  },
  license: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.license",
    icon: "card-membership",
    pitchKey: "enterpriseFeature.pitch.license",
    category: "scale",
    docsPath: "enterprise-setup/license-and-pricing/",
    benefitKeys: [
      "enterpriseFeature.benefits.license.first",
      "enterpriseFeature.benefits.license.second",
      "enterpriseFeature.benefits.license.third",
    ],
    cloudOffers: false,
  },
  correlationSettings: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.correlationSettings",
    icon: "tune",
    pitchKey: "enterpriseFeature.pitch.correlationSettings",
    category: "analysis",
    docsPath: "user-guide/account-administration/management/correlation-settings/",
    benefitKeys: [
      "enterpriseFeature.benefits.correlationSettings.first",
      "enterpriseFeature.benefits.correlationSettings.second",
      "enterpriseFeature.benefits.correlationSettings.third",
    ],
    cloudOffers: false,
  },
  llmProviders: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "llmProviders.tabLabel",
    icon: "api",
    pitchKey: "enterpriseFeature.pitch.llmProviders",
    category: "ai",
    benefitKeys: [
      "enterpriseFeature.benefits.llmProviders.first",
      "enterpriseFeature.benefits.llmProviders.second",
      "enterpriseFeature.benefits.llmProviders.third",
    ],
  },
  // Also gates Agent mode and version compare: they call the same agent-mapping API.
  genAiAgentMapping: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "genAiAgentMapping.tabLabel",
    icon: "hub",
    pitchKey: "enterpriseFeature.pitch.genAiAgentMapping",
    category: "ai",
    benefitKeys: [
      "enterpriseFeature.benefits.genAiAgentMapping.first",
      "enterpriseFeature.benefits.genAiAgentMapping.second",
      "enterpriseFeature.benefits.genAiAgentMapping.third",
    ],
  },
  incidents: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.incidents",
    icon: "emergency",
    pitchKey: "enterpriseFeature.pitch.incidents",
    category: "ai",
    maturity: "beta",
    ha: true,
    docsPath: "user-guide/analytics/incidents/",
    illustration: "incidents",
    blogPath: "incident-correlation/",
    benefitKeys: [
      "enterpriseFeature.benefits.incidents.first",
      "enterpriseFeature.benefits.incidents.second",
      "enterpriseFeature.benefits.incidents.third",
    ],
  },
  workflows: {
    illustration: "workflows",
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.workflows",
    icon: "fork-right",
    pitchKey: "enterpriseFeature.pitch.workflows",
    category: "ai",
    maturity: "beta",
    docsPath: "user-guide/data-processing/workflows/",
    benefitKeys: [
      "enterpriseFeature.benefits.workflows.first",
      "enterpriseFeature.benefits.workflows.second",
      "enterpriseFeature.benefits.workflows.third",
    ],
  },
  oncall: {
    illustration: "oncall",
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.onCall",
    icon: "notifications-active",
    pitchKey: "enterpriseFeature.pitch.oncall",
    category: "ai",
    docsPath: "user-guide/analytics/incidents/on-call-escalation/",
    benefitKeys: [
      "enterpriseFeature.benefits.oncall.first",
      "enterpriseFeature.benefits.oncall.second",
      "enterpriseFeature.benefits.oncall.third",
    ],
  },
  // The Logs "Patterns" toggle and the Schema page's pattern picker are one capability,
  // so they share this gate.
  logPatterns: {
    illustration: "logPatterns",
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.logPatterns",
    icon: "pattern",
    pitchKey: "enterpriseFeature.pitch.logPatterns",
    category: "analysis",
    docsPath: "user-guide/data-exploration/logs/log-patterns/",
    blogPath: "log-patterns-automatic-pattern-extraction-faster-analysis/",
    benefitKeys: [
      "enterpriseFeature.benefits.logPatterns.first",
      "enterpriseFeature.benefits.logPatterns.second",
      "enterpriseFeature.benefits.logPatterns.third",
    ],
    cloudOffers: false,
  },
  // Service-stream correlation — the Logs row drawer's View Related button
  // and its Logs/Metrics/Traces tabs.
  correlation: {
    illustration: "correlation",
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.correlation",
    icon: "auto-graph",
    pitchKey: "enterpriseFeature.pitch.correlation",
    category: "analysis",
    benefitKeys: [
      "enterpriseFeature.benefits.correlation.first",
      "enterpriseFeature.benefits.correlation.second",
      "enterpriseFeature.benefits.correlation.third",
    ],
    cloudOffers: false,
  },
  // The header chat panel and the query-editor "Ask AI" bar.
  // Same `isEnterprise || isCloud` predicate as rbac, workflows and oncall.
  aiAssistant: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.aiAssistant",
    icon: "psychology",
    pitchKey: "enterpriseFeature.pitch.aiAssistant",
    category: "ai",
    maturity: "beta",
    ha: true,
    docsPath: "enterprise-setup/sre-agent/",
    benefitKeys: [
      "enterpriseFeature.benefits.aiAssistant.first",
      "enterpriseFeature.benefits.aiAssistant.second",
      "enterpriseFeature.benefits.aiAssistant.third",
    ],
  },
  alertInsights: {
    predicate: (c) => c.isEnterprise,
    labelKey: "alerts.insights.title",
    icon: "monitor-heart",
    pitchKey: "enterpriseFeature.pitch.alertInsights",
    category: "analysis",
    benefitKeys: [
      "enterpriseFeature.benefits.alertInsights.first",
      "enterpriseFeature.benefits.alertInsights.second",
      "enterpriseFeature.benefits.alertInsights.third",
    ],
    cloudOffers: false,
  },
  // The AI Observability rail sections beyond LLM Insights and Sessions.
  // Cloud offers the whole module, so the predicate is `isEnterprise || isCloud`.
  agentGraph: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.agentGraph",
    icon: "graph-1",
    pitchKey: "enterpriseFeature.pitch.agentGraph",
    category: "ai",
    benefitKeys: [
      "enterpriseFeature.benefits.agentGraph.first",
      "enterpriseFeature.benefits.agentGraph.second",
      "enterpriseFeature.benefits.agentGraph.third",
    ],
  },
  agentBehavior: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.agentBehavior",
    icon: "track-changes",
    pitchKey: "enterpriseFeature.pitch.agentBehavior",
    category: "ai",
    benefitKeys: [
      "enterpriseFeature.benefits.agentBehavior.first",
      "enterpriseFeature.benefits.agentBehavior.second",
      "enterpriseFeature.benefits.agentBehavior.third",
    ],
  },
  discovery: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.discovery",
    icon: "radar",
    pitchKey: "enterpriseFeature.pitch.discovery",
    category: "ai",
    benefitKeys: [
      "enterpriseFeature.benefits.discovery.first",
      "enterpriseFeature.benefits.discovery.second",
      "enterpriseFeature.benefits.discovery.third",
    ],
  },
  queues: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.queues",
    icon: "inbox",
    pitchKey: "enterpriseFeature.pitch.queues",
    category: "ai",
    docsPath: "integration/ai/llm-annotations-and-datasets/",
    preview: "queues",
    benefitKeys: [
      "enterpriseFeature.benefits.queues.first",
      "enterpriseFeature.benefits.queues.second",
      "enterpriseFeature.benefits.queues.third",
    ],
  },
  datasets: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.datasets",
    icon: "dataset",
    pitchKey: "enterpriseFeature.pitch.datasets",
    category: "ai",
    docsPath: "integration/ai/llm-annotations-and-datasets/",
    benefitKeys: [
      "enterpriseFeature.benefits.datasets.first",
      "enterpriseFeature.benefits.datasets.second",
      "enterpriseFeature.benefits.datasets.third",
    ],
  },
  prompts: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.prompts",
    icon: "article",
    pitchKey: "enterpriseFeature.pitch.prompts",
    category: "ai",
    docsPath: "integration/ai/llm-prompts/",
    benefitKeys: [
      "enterpriseFeature.benefits.prompts.first",
      "enterpriseFeature.benefits.prompts.second",
      "enterpriseFeature.benefits.prompts.third",
    ],
  },
  playground: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.playground",
    icon: "science",
    pitchKey: "enterpriseFeature.pitch.playground",
    category: "ai",
    docsPath: "integration/ai/llm-playground/",
    preview: "playground",
    benefitKeys: [
      "enterpriseFeature.benefits.playground.first",
      "enterpriseFeature.benefits.playground.second",
      "enterpriseFeature.benefits.playground.third",
    ],
  },
  experiments: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.experiments",
    icon: "compare-arrows",
    pitchKey: "enterpriseFeature.pitch.experiments",
    category: "ai",
    docsPath: "integration/ai/llm-experiments/",
    benefitKeys: [
      "enterpriseFeature.benefits.experiments.first",
      "enterpriseFeature.benefits.experiments.second",
      "enterpriseFeature.benefits.experiments.third",
    ],
  },
  remoteTasks: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.remoteTasks",
    icon: "cloud-sync",
    pitchKey: "enterpriseFeature.pitch.remoteTasks",
    category: "ai",
    benefitKeys: [
      "enterpriseFeature.benefits.remoteTasks.first",
      "enterpriseFeature.benefits.remoteTasks.second",
      "enterpriseFeature.benefits.remoteTasks.third",
    ],
  },
  evaluations: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.sections.evaluate",
    icon: "task-alt",
    pitchKey: "enterpriseFeature.pitch.evaluations",
    category: "ai",
    docsPath: "integration/ai/llm-evaluations/",
    benefitKeys: [
      "enterpriseFeature.benefits.evaluations.first",
      "enterpriseFeature.benefits.evaluations.second",
      "enterpriseFeature.benefits.evaluations.third",
    ],
  },
  // The Logs search bar's "Scheduled Search" menu; no existing label to borrow, so it has its own pitch.
  scheduledSearch: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "enterpriseFeature.featureName.scheduledSearch",
    icon: "schedule",
    pitchKey: "enterpriseFeature.pitch.scheduledSearch",
    category: "analysis",
    benefitKeys: [
      "enterpriseFeature.benefits.scheduledSearch.first",
      "enterpriseFeature.benefits.scheduledSearch.second",
      "enterpriseFeature.benefits.scheduledSearch.third",
    ],
  },
  // Settings → General's white-label logo/text section. Self-hosted-only —
  // re-skinning a managed Cloud deployment per-org isn't offered there either.
  customBranding: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.customLogoText",
    icon: "palette",
    pitchKey: "enterpriseFeature.pitch.customBranding",
    category: "analysis",
    docsPath: "user-guide/account-administration/management/general-settings/",
    benefitKeys: [
      "enterpriseFeature.benefits.customBranding.first",
      "enterpriseFeature.benefits.customBranding.second",
      "enterpriseFeature.benefits.customBranding.third",
    ],
    cloudOffers: false,
  },
  // The edition gate only: whether this org has Slack turned on is the org config's `slack_enabled`.
  slack: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "settings.slackApp",
    icon: "slack",
    pitchKey: "enterpriseFeature.pitch.slack",
    category: "ai",
    docsPath: "integration/slack/",
    benefitKeys: [
      "enterpriseFeature.benefits.slack.first",
      "enterpriseFeature.benefits.slack.second",
      "enterpriseFeature.benefits.slack.third",
    ],
  },
  searchInspector: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "logs.searchJobInspector.title",
    icon: "manage-search",
    pitchKey: "enterpriseFeature.pitch.searchInspector",
    category: "scale",
    benefitKeys: [
      "enterpriseFeature.benefits.searchInspector.first",
      "enterpriseFeature.benefits.searchInspector.second",
      "enterpriseFeature.benefits.searchInspector.third",
    ],
  },
  pipelineBackfill: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "routeTitles.pipelineBackfillJobs",
    icon: "history",
    pitchKey: "enterpriseFeature.pitch.pipelineBackfill",
    category: "analysis",
    benefitKeys: [
      "enterpriseFeature.benefits.pipelineBackfill.first",
      "enterpriseFeature.benefits.pipelineBackfill.second",
      "enterpriseFeature.benefits.pipelineBackfill.third",
    ],
  },
  privateLocations: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "synthetics.privateLocations.detail.title",
    icon: "pin-drop",
    pitchKey: "enterpriseFeature.pitch.privateLocations",
    category: "analysis",
    docsPath: "user-guide/data-exploration/synthetics/private-locations/",
    benefitKeys: [
      "enterpriseFeature.benefits.privateLocations.first",
      "enterpriseFeature.benefits.privateLocations.second",
      "enterpriseFeature.benefits.privateLocations.third",
    ],
  },
  downtimes: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.downtimes",
    icon: "notifications-paused",
    pitchKey: "enterpriseFeature.pitch.downtimes",
    category: "analysis",
    maturity: "beta",
    docsPath: "user-guide/analytics/alerts/downtimes/",
    benefitKeys: [
      "enterpriseFeature.benefits.downtimes.first",
      "enterpriseFeature.benefits.downtimes.second",
      "enterpriseFeature.benefits.downtimes.third",
    ],
  },
  alertCalibration: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.alertCalibration",
    icon: "rule",
    pitchKey: "enterpriseFeature.pitch.alertCalibration",
    category: "analysis",
    maturity: "beta",
    docsPath: "user-guide/analytics/alerts/alert-calibration/",
    benefitKeys: [
      "enterpriseFeature.benefits.alertCalibration.first",
      "enterpriseFeature.benefits.alertCalibration.second",
      "enterpriseFeature.benefits.alertCalibration.third",
    ],
  },
  anomalyDetection: {
    illustration: "anomalyDetection",
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "alerts.addAnomalyMode",
    icon: "query-stats",
    pitchKey: "enterpriseFeature.pitch.anomalyDetection",
    category: "ai",
    maturity: "beta",
    docsPath: "user-guide/analytics/alerts/anomaly-detection/",
    blogPath: "anomaly-detection/",
    benefitKeys: [
      "enterpriseFeature.benefits.anomalyDetection.first",
      "enterpriseFeature.benefits.anomalyDetection.second",
      "enterpriseFeature.benefits.anomalyDetection.third",
    ],
  },
  semanticGroups: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "correlation.importSemanticGroups.title",
    icon: "merge",
    pitchKey: "enterpriseFeature.pitch.semanticGroups",
    category: "analysis",
    benefitKeys: [
      "enterpriseFeature.benefits.semanticGroups.first",
      "enterpriseFeature.benefits.semanticGroups.second",
      "enterpriseFeature.benefits.semanticGroups.third",
    ],
  },
  // Deadlocks, blocked queries and table health: the Database Monitoring tabs whose reads an OSS backend refuses.
  dbmInsights: {
    predicate: (c) => c.isEnterprise,
    labelKey: "menu.databases",
    icon: "data-usage",
    pitchKey: "enterpriseFeature.pitch.dbmInsights",
    category: "analysis",
    benefitKeys: [
      "enterpriseFeature.benefits.dbmInsights.first",
      "enterpriseFeature.benefits.dbmInsights.second",
      "enterpriseFeature.benefits.dbmInsights.third",
    ],
  },
  // Enterprise features with no in-app lock: catalog and page only (`showcase`).
  federatedSearch: {
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.federatedSearch",
    icon: "hub",
    pitchKey: "enterpriseFeature.pitch.federatedSearch",
    category: "scale",
    ha: true,
    docsPath: "user-guide/data-exploration/federated-search/",
    benefitKeys: [
      "enterpriseFeature.benefits.federatedSearch.first",
      "enterpriseFeature.benefits.federatedSearch.second",
      "enterpriseFeature.benefits.federatedSearch.third",
    ],
    showcase: true,
  },
  auditTrail: {
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.auditTrail",
    icon: "fact-check",
    pitchKey: "enterpriseFeature.pitch.auditTrail",
    category: "security",
    docsPath: "user-guide/account-administration/management/audit-trail/",
    benefitKeys: [
      "enterpriseFeature.benefits.auditTrail.first",
      "enterpriseFeature.benefits.auditTrail.second",
      "enterpriseFeature.benefits.auditTrail.third",
    ],
    showcase: true,
  },
  metricsDownsampling: {
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.metricsDownsampling",
    icon: "compress",
    pitchKey: "enterpriseFeature.pitch.metricsDownsampling",
    category: "scale",
    docsPath: "user-guide/data-exploration/metrics/downsampling-metrics/",
    benefitKeys: [
      "enterpriseFeature.benefits.metricsDownsampling.first",
      "enterpriseFeature.benefits.metricsDownsampling.second",
      "enterpriseFeature.benefits.metricsDownsampling.third",
    ],
    showcase: true,
  },
  rateLimiting: {
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.rateLimiting",
    icon: "speed",
    pitchKey: "enterpriseFeature.pitch.rateLimiting",
    category: "scale",
    docsPath: "user-guide/account-administration/identity-and-access-management/quotas/",
    benefitKeys: [
      "enterpriseFeature.benefits.rateLimiting.first",
      "enterpriseFeature.benefits.rateLimiting.second",
      "enterpriseFeature.benefits.rateLimiting.third",
    ],
  },
  sreAgent: {
    predicate: (c) => c.isEnterprise,
    labelKey: "enterpriseFeature.featureName.sreAgent",
    icon: "smart-toy",
    pitchKey: "enterpriseFeature.pitch.sreAgent",
    category: "ai",
    maturity: "beta",
    ha: true,
    docsPath: "enterprise-setup/sre-agent/",
    benefitKeys: [
      "enterpriseFeature.benefits.sreAgent.first",
      "enterpriseFeature.benefits.sreAgent.second",
      "enterpriseFeature.benefits.sreAgent.third",
    ],
    showcase: true,
  },
};

/** True when `key` names a registered feature gate (vs. some other `gate`/flag string a caller is checking). */
export function isFeatureKey(key: string): key is FeatureKey {
  return Object.prototype.hasOwnProperty.call(FEATURE_GATES, key);
}

export function featureGateLabelKey(key: FeatureKey): I18nKey {
  return FEATURE_GATES[key].labelKey;
}

/** `FeatureKey` is erased at runtime, so anything iterating every key reads this list. */
export const ALL_FEATURE_KEYS: FeatureKey[] = Object.keys(FEATURE_GATES) as FeatureKey[];

export function featureDocsUrl(key: FeatureKey): string | undefined {
  const { docsPath } = FEATURE_GATES[key];
  return docsPath ? `${FEATURE_DOCS_BASE_URL}${docsPath}` : undefined;
}

export function featureBlogUrl(key: FeatureKey): string | undefined {
  const { blogPath } = FEATURE_GATES[key];
  return blogPath ? `${FEATURE_BLOG_BASE_URL}${blogPath}` : undefined;
}

export interface FeatureContent {
  key: FeatureKey;
  labelKey: I18nKey;
  pitchKey: I18nKey;
  icon: IconName;
  category: FeatureCategory;
  benefitKeys: readonly [I18nKey, I18nKey, I18nKey];
  docsUrl?: string;
  blogUrl?: string;
  benefitIcons: readonly [IconName, IconName, IconName];
  chips: FeatureChip[];
  preview?: FeaturePreviewId;
  illustration?: FeatureIllustrationId;
  /** False when a pure Cloud build never offers the feature. */
  cloudOffered: boolean;
  /** True for a catalog-only feature: no in-app surface is locked by it. */
  showcase: boolean;
}

export function getFeatureContent(key: FeatureKey): FeatureContent {
  const gate = FEATURE_GATES[key];
  const chips: FeatureChip[] = ["enterprise"];
  if (gate.maturity === "beta") chips.push("beta");
  if (gate.ha) chips.push("ha");
  return {
    key,
    labelKey: gate.labelKey,
    pitchKey: gate.pitchKey,
    icon: gate.icon,
    category: gate.category,
    benefitKeys: gate.benefitKeys,
    docsUrl: featureDocsUrl(key),
    blogUrl: featureBlogUrl(key),
    benefitIcons: gate.benefitIcons ?? [
      DEFAULT_BENEFIT_ICON,
      DEFAULT_BENEFIT_ICON,
      DEFAULT_BENEFIT_ICON,
    ],
    chips,
    preview: gate.preview,
    illustration: gate.illustration,
    cloudOffered: gate.cloudOffers !== false,
    showcase: gate.showcase === true,
  };
}

/** Every feature the edition offers, allowed or not: what the catalog and the upgrade dialog list. */
export function offeredFeatureKeys(context: FeatureGateContext): FeatureKey[] {
  return ALL_FEATURE_KEYS.filter(
    (key) => !(context.isCloud && FEATURE_GATES[key].cloudOffers === false),
  );
}

/** Features this build does not already allow and may show. */
export function lockedFeatureKeys(context: FeatureGateContext): FeatureKey[] {
  return ALL_FEATURE_KEYS.filter((key) => {
    const access = checkFeatureAccess(key, context);
    return !access.allowed && access.visible;
  });
}

export function getSiblingFeatureKeys(key: FeatureKey, limit = 6): FeatureKey[] {
  const { category } = FEATURE_GATES[key];
  return ALL_FEATURE_KEYS.filter((k) => k !== key && FEATURE_GATES[k].category === category).slice(
    0,
    limit,
  );
}

export function featureKeysInCategory(category: FeatureCategory): FeatureKey[] {
  return ALL_FEATURE_KEYS.filter((k) => FEATURE_GATES[k].category === category);
}

/** True on an OSS build whose user chose to hide every Enterprise upsell in this browser. */
export function isHidingEnterpriseFeatures(context: FeatureGateContext): boolean {
  return useHideEnterpriseFeatures().hidden.value && !context.isEnterprise && !context.isCloud;
}

/** Reactive opt-out only, unlike `access.visible`, which is also false for features pure Cloud never offers. */
export function useHidingEnterpriseFeatures(): ComputedRef<boolean> {
  return computed(() => isHidingEnterpriseFeatures(buildFeatureGateContext()));
}

/** Reads a locked license state as hidden while OSS upsells are hidden; pages keep the raw map. */
export function withoutLockedFeatures(
  features: FeatureStates | undefined,
  context: FeatureGateContext,
): FeatureStates | undefined {
  if (!features || !isHidingEnterpriseFeatures(context)) return features;
  return Object.fromEntries(
    Object.entries(features).map(([key, state]) => [key, state === "locked" ? "hidden" : state]),
  );
}

export interface FeatureAccess {
  allowed: boolean;
  /** False means hide this feature ENTIRELY — not locked, not shown at all. Always true when `allowed` is true. */
  visible: boolean;
  /** Empty when `allowed` (or not `visible`) — nothing to tell the user. */
  message: I18nText;
  /** False when upgrading would not help (RBAC switched off in a supporting edition): hide the Upgrade CTA. */
  ctaRelevant: boolean;
}

export function checkFeatureAccess(key: FeatureKey, context: FeatureGateContext): FeatureAccess {
  const gate = FEATURE_GATES[key];
  const allowed = gate.predicate(context);
  if (allowed) return { allowed: true, visible: true, message: raw(""), ctaRelevant: true };
  const pureCloud = context.isCloud && !context.isEnterprise;
  if (gate.cloudOffers === false && pureCloud) {
    return { allowed: false, visible: false, message: raw(""), ctaRelevant: true };
  }
  if (isHidingEnterpriseFeatures(context)) {
    return { allowed: false, visible: false, message: raw(""), ctaRelevant: true };
  }
  // RBAC also depends on an admin toggle, so "upgrade" would be a false CTA for a supporting edition.
  if (key === "rbac" && (context.isEnterprise || context.isCloud) && !context.rbac) {
    return {
      allowed: false,
      visible: true,
      message: gt("enterpriseFeature.rbacDisabled"),
      ctaRelevant: false,
    };
  }
  return { allowed: false, visible: true, message: lockedMessage(key), ctaRelevant: true };
}

export function lockedMessage(key: FeatureKey): I18nText {
  return gt(FEATURE_GATES[key].pitchKey);
}

/**
 * Router location of the locked-feature page for `key`; `from` is the route being left.
 * A section whose rail lists `key` (`meta.lockedFeatureKeys`) gets the page inside it, rail kept.
 */
export function featureLockedLocation(
  key: FeatureKey,
  from?: {
    query?: Record<string, any>;
    matched?: { meta?: Record<string, any> }[];
  },
  source?: LockedSource,
) {
  const section = from?.matched?.find((record) => record.meta?.lockedRouteName)?.meta;
  const embedded = section?.lockedFeatureKeys?.includes(key) ? section.lockedRouteName : undefined;
  return {
    name: (embedded as string | undefined) ?? "enterpriseFeatureLocked",
    query: {
      feature: key,
      org_identifier: from?.query?.org_identifier,
      source,
    },
  };
}

/**
 * A guard, not a `component:` choice: vue-router caches a route's first resolved lazy component forever.
 * `getContext` defaults to the edition-only context; pass one reading `zoConfig` for keys that need it.
 */
export function withFeatureGate(
  key: FeatureKey,
  guard: (to: any, from: any, next: any) => void,
  getContext: () => FeatureGateContext = () => buildFeatureGateContext(),
) {
  return (to: any, from: any, next: any) => {
    if (!checkFeatureAccess(key, getContext()).allowed) {
      next(featureLockedLocation(key, to));
      return;
    }
    guard(to, from, next);
  };
}

/** Cipher keys management is opt-in: the edition allows it and `/config` reports `cipher_keys_enabled`. */
export function cipherKeysEnabled(
  zoConfig?: { rbac_enabled?: boolean; cipher_keys_enabled?: boolean } | null,
): boolean {
  return (
    checkFeatureAccess("cipherKeys", buildFeatureGateContext(zoConfig)).allowed &&
    zoConfig?.cipher_keys_enabled === true
  );
}

/** Toolsets and AI memory share one gate: the `aiToolsets` edition check, then the `ai_toolsets` license state. */
export function aiToolsetsState(
  zoConfig?: { rbac_enabled?: boolean; features?: FeatureStates } | null,
): FeatureState {
  if (!checkFeatureAccess("aiToolsets", buildFeatureGateContext(zoConfig)).allowed) return "hidden";
  return featureState(zoConfig?.features, "ai_toolsets");
}
