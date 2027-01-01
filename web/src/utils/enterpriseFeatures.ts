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

import config from "@/aws-exports";
import { gt, raw, type I18nKey, type I18nText } from "@/types/i18n";
import { featureState, type FeatureState, type FeatureStates } from "@/utils/featureGate";

/**
 * The ONE registry of enterprise/cloud-only features in the app — every
 * surface calls {@link checkFeatureAccess} with a key from here instead of
 * re-deriving its own `config.isEnterprise == "true"` check. A future backend
 * flag endpoint only has to change a predicate's body here.
 */
export type FeatureKey =
  | "enterprise"
  | "rbac"
  | "cipherKeys"
  | "aiToolsets"
  | "regexPatterns"
  | "domainManagement"
  | "passwordPolicy"
  | "supportSessions"
  | "pipelineDestinations"
  | "storageSettings"
  | "queryManagement"
  | "nodes"
  | "license"
  | "correlationSettings"
  | "llmProviders"
  | "genAiAgentMapping"
  | "incidents"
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
  | "dbmInsights";

/**
 * The flags every predicate below reads — EDITION-only, plus RBAC's own
 * backend toggle. Meta-org restrictions and other runtime `*_enabled` flags
 * are a separate, orthogonal `visible`/hide condition callers apply on top —
 * only the edition (+ RBAC toggle) check lives here.
 */
export interface FeatureGateContext {
  isEnterprise: boolean;
  isCloud: boolean;
  /**
   * `rbac_enabled` defaults OPEN (`!== false`, not `!!`) so a cold load with
   * `zoConfig` still `{}` doesn't lock out a real Enterprise/Cloud user with
   * RBAC on — same `=== false` convention the other runtime-flag route
   * guards in this codebase already use (see useEnterpriseRoutes.ts).
   */
  rbac: boolean;
}

/**
 * Builds the context from `config` (build-time) plus whatever
 * `zoConfig`-shaped object the caller has — their own `store.state.zoConfig`
 * or the route table's store singleton. Not importing the store singleton
 * here directly keeps this module `@/stores`-free for callers whose tests
 * mock that neighbor.
 */
export function buildFeatureGateContext(
  zoConfig?: { rbac_enabled?: boolean } | null,
): FeatureGateContext {
  return {
    isEnterprise: config.isEnterprise == "true",
    isCloud: config.isCloud == "true",
    rbac: zoConfig?.rbac_enabled !== false,
  };
}

interface FeatureGateDefinition {
  predicate: (ctx: FeatureGateContext) => boolean;
  /** An EXISTING menu/settings label key, interpolated into the generic locked message. */
  labelKey: I18nKey;
  /** A full-sentence, benefit-led message that replaces the generic one — for features discovered by browsing the nav. */
  pitchKey?: I18nKey;
  /**
   * False for a feature Cloud never offers at all (self-hosted-only, e.g.
   * cipher keys). A pure-Cloud build then reports `visible: false` instead of
   * locked, so callers hide it rather than showing a false upsell. Omit for a
   * predicate that already includes `isCloud` — nothing extra to hide there.
   */
  cloudOffers?: false;
}

const FEATURE_GATES: Record<FeatureKey, FeatureGateDefinition> = {
  // Generic "this needs Enterprise" gate — e.g. the Traces Service Graph tab,
  // which has no settings/IAM label of its own to borrow. Self-hosted only,
  // same as the Settings batch below — Cloud doesn't offer it either.
  enterprise: {
    predicate: (c) => c.isEnterprise,
    labelKey: "menu.serviceGraph",
    pitchKey: "enterpriseFeature.pitch.serviceGraph",
    cloudOffers: false,
  },
  // Used for groups/roles AND quota — quota additionally requires meta-org,
  // applied as a separate `visible` hide at the call site (see the doc
  // comment on FeatureGateContext). Cloud DOES offer RBAC, so no
  // `cloudOffers: false` here — a locked-but-visible state is correct.
  rbac: {
    predicate: (c) => (c.isEnterprise || c.isCloud) && c.rbac,
    labelKey: "iam.sectionPermissions",
    pitchKey: "enterpriseFeature.pitch.rbac",
  },
  // This whole batch is self-hosted-only: no self-serve "upgrade" story on
  // Cloud exists for managing your own nodes, cipher keys, or license.
  cipherKeys: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.cipherKeys",
    cloudOffers: false,
  },
  aiToolsets: {
    predicate: (c) => c.isEnterprise,
    labelKey: "aiToolset.header",
    cloudOffers: false,
  },
  regexPatterns: {
    predicate: (c) => c.isEnterprise,
    labelKey: "regex_patterns.title",
    cloudOffers: false,
  },
  domainManagement: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.ssoDomainRestrictions",
    cloudOffers: false,
  },
  passwordPolicy: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.passwordPolicy",
    cloudOffers: false,
  },
  supportSessions: {
    predicate: (c) => c.isEnterprise,
    labelKey: "supportSessions.title",
    cloudOffers: false,
  },
  pipelineDestinations: {
    predicate: (c) => c.isEnterprise,
    labelKey: "pipeline_destinations.header",
    cloudOffers: false,
  },
  storageSettings: {
    predicate: (c) => c.isEnterprise,
    labelKey: "storage_settings.tabLabel",
    cloudOffers: false,
  },
  queryManagement: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.queryManagement",
    cloudOffers: false,
  },
  // Not enterprise-only: OSS clusters too and its node list API answers; pure Cloud hides it via
  // `cloudOffers`.
  nodes: {
    predicate: (c) => c.isEnterprise || !c.isCloud,
    labelKey: "settings.nodes",
    cloudOffers: false,
  },
  license: { predicate: (c) => c.isEnterprise, labelKey: "settings.license", cloudOffers: false },
  correlationSettings: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.correlationSettings",
    cloudOffers: false,
  },
  llmProviders: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "llmProviders.tabLabel",
  },
  // Also gates Agent mode and version compare: they call the same agent-mapping API.
  genAiAgentMapping: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "genAiAgentMapping.tabLabel",
    pitchKey: "enterpriseFeature.pitch.genAiAgentMapping",
  },
  incidents: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.incidents",
    pitchKey: "enterpriseFeature.pitch.incidents",
  },
  oncall: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.onCall",
    pitchKey: "enterpriseFeature.pitch.oncall",
  },
  // Log-pattern mining — the Logs search "Patterns" toggle AND the stream
  // Schema page's per-field pattern-association picker are the same
  // capability surfaced in two places, so they share this one gate.
  logPatterns: {
    predicate: (c) => c.isEnterprise,
    labelKey: "search.showPatternsLabel",
    pitchKey: "enterpriseFeature.pitch.logPatterns",
    cloudOffers: false,
  },
  // Service-stream correlation — the Logs row drawer's View Related button
  // and its Logs/Metrics/Traces tabs.
  correlation: {
    predicate: (c) => c.isEnterprise,
    labelKey: "search.viewRelated",
    pitchKey: "enterpriseFeature.pitch.correlation",
    cloudOffers: false,
  },
  // The AI assistant family (header chat panel, query-editor "Ask AI" bar).
  // Cloud is always built with isEnterprise=true too, so `isEnterprise ||
  // isCloud` matches today's real-world behavior while following the same
  // dual-predicate convention as rbac/oncall above.
  aiAssistant: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.aiAssistant",
    pitchKey: "enterpriseFeature.pitch.aiAssistant",
  },
  alertInsights: {
    predicate: (c) => c.isEnterprise,
    labelKey: "alerts.insights.title",
    pitchKey: "enterpriseFeature.pitch.alertInsights",
    cloudOffers: false,
  },
  // The AI Observability rail's Monitor/Annotate/Experiment/Evaluate sections
  // beyond LLM Insights + Sessions — same dual predicate as incidents/oncall
  // since Cloud offers the whole module, not just the OSS-shipped half (see
  // `sectionItems` in enterprise/views/AIObservability/Index.vue).
  agentGraph: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.agentGraph",
    pitchKey: "enterpriseFeature.pitch.agentGraph",
  },
  agentBehavior: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.agentBehavior",
    pitchKey: "enterpriseFeature.pitch.agentBehavior",
  },
  discovery: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.discovery",
    pitchKey: "enterpriseFeature.pitch.discovery",
  },
  queues: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.queues",
    pitchKey: "enterpriseFeature.pitch.queues",
  },
  datasets: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.datasets",
    pitchKey: "enterpriseFeature.pitch.datasets",
  },
  prompts: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.prompts",
    pitchKey: "enterpriseFeature.pitch.prompts",
  },
  playground: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.playground",
    pitchKey: "enterpriseFeature.pitch.playground",
  },
  experiments: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.experiments",
    pitchKey: "enterpriseFeature.pitch.experiments",
  },
  remoteTasks: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.nav.remoteTasks",
    pitchKey: "enterpriseFeature.pitch.remoteTasks",
  },
  evaluations: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "aiObservability.sections.evaluate",
    pitchKey: "enterpriseFeature.pitch.evaluations",
  },
  // The Logs search bar's "Scheduled Search" menu (create/list queries that
  // re-run on a schedule) — same dual predicate as incidents/oncall, no
  // existing label of its own to borrow so it carries its own pitch.
  scheduledSearch: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "search.createScheduledSearch",
    pitchKey: "enterpriseFeature.pitch.scheduledSearch",
  },
  // Settings → General's white-label logo/text section. Self-hosted-only —
  // re-skinning a managed Cloud deployment per-org isn't offered there either.
  customBranding: {
    predicate: (c) => c.isEnterprise,
    labelKey: "settings.customLogoText",
    pitchKey: "enterpriseFeature.pitch.customBranding",
    cloudOffers: false,
  },
  // The edition gate only: whether this org has Slack turned on is the org config's `slack_enabled`.
  slack: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "settings.slackApp",
  },
  searchInspector: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "logs.searchJobInspector.title",
    pitchKey: "enterpriseFeature.pitch.searchInspector",
  },
  pipelineBackfill: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "routeTitles.pipelineBackfillJobs",
    pitchKey: "enterpriseFeature.pitch.pipelineBackfill",
  },
  privateLocations: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "synthetics.privateLocations.detail.title",
    pitchKey: "enterpriseFeature.pitch.privateLocations",
  },
  downtimes: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.downtimes",
    pitchKey: "enterpriseFeature.pitch.downtimes",
  },
  alertCalibration: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "menu.alertCalibration",
    pitchKey: "enterpriseFeature.pitch.alertCalibration",
  },
  anomalyDetection: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "alerts.addAnomalyMode",
    pitchKey: "enterpriseFeature.pitch.anomalyDetection",
  },
  semanticGroups: {
    predicate: (c) => c.isEnterprise || c.isCloud,
    labelKey: "correlation.importSemanticGroups.title",
    pitchKey: "enterpriseFeature.pitch.semanticGroups",
  },
  // Deadlocks, blocked queries and table health: the Database Monitoring tabs whose reads an OSS backend refuses.
  dbmInsights: {
    predicate: (c) => c.isEnterprise,
    labelKey: "menu.databases",
    pitchKey: "enterpriseFeature.pitch.dbmInsights",
  },
};

/** True when `key` names a registered feature gate (vs. some other `gate`/flag string a caller is checking). */
export function isFeatureKey(key: string): key is FeatureKey {
  return Object.prototype.hasOwnProperty.call(FEATURE_GATES, key);
}

export function featureGateLabelKey(key: FeatureKey): I18nKey {
  return FEATURE_GATES[key].labelKey;
}

/** Every registered key — `FeatureKey` is a type, erased at runtime, so
    tooling that has to iterate "all of them" (the completeness test, any
    future lint rule) reads this instead of hand-maintaining its own copy. */
export const ALL_FEATURE_KEYS: FeatureKey[] = Object.keys(FEATURE_GATES) as FeatureKey[];

export interface FeatureAccess {
  allowed: boolean;
  /** False means hide this feature ENTIRELY — not locked, not shown at all. Always true when `allowed` is true. */
  visible: boolean;
  /** Empty when `allowed` (or not `visible`) — nothing to tell the user. */
  message: I18nText;
  /**
   * False only for the one case where upgrading wouldn't help: an edition
   * that already supports the feature, but an admin-configured flag (RBAC)
   * is off. Callers that render an "Upgrade" CTA next to `message` should
   * suppress it when this is false. Always true otherwise.
   */
  ctaRelevant: boolean;
}

/**
 * The one function every surface calls with a feature key to find out
 * whether it's available in this build, and what to tell the user if not.
 * `context` is required (not defaulted) so every call site is explicit about
 * where its state comes from — see {@link buildFeatureGateContext}.
 */
export function checkFeatureAccess(key: FeatureKey, context: FeatureGateContext): FeatureAccess {
  const gate = FEATURE_GATES[key];
  const allowed = gate.predicate(context);
  if (allowed) return { allowed: true, visible: true, message: raw(""), ctaRelevant: true };
  const pureCloud = context.isCloud && !context.isEnterprise;
  if (gate.cloudOffers === false && pureCloud) {
    return { allowed: false, visible: false, message: raw(""), ctaRelevant: true };
  }
  // A true OSS build shows no Enterprise feature at all, not even locked.
  if (isOssBuild(context)) {
    return { allowed: false, visible: false, message: raw(""), ctaRelevant: true };
  }
  // RBAC alone depends on an admin toggle, not just edition — an edition
  // that already supports it just needs the toggle on, so "upgrade" is a
  // false, confusing CTA here.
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

/** Whether a runtime-flagged, licensed nav entry shows and how it locks; one rule for the rail and the tabs. */
export function gatedEntryState(
  key: FeatureKey,
  zoConfig: { rbac_enabled?: boolean; features?: FeatureStates } | null | undefined,
  enabledByRuntimeFlag: boolean,
) {
  const access = checkFeatureAccess(key, buildFeatureGateContext(zoConfig));
  // The license map applies once the edition allows the feature; a locked license also turns its runtime flag off.
  const license = access.allowed ? featureState(zoConfig?.features, key) : "enabled";
  const locked = !access.allowed;
  const licenseLocked = license === "locked";
  const visible =
    access.visible && license !== "hidden" && (enabledByRuntimeFlag || locked || licenseLocked);
  return { visible, locked, licenseLocked, lockedMessage: access.message };
}

/** The locked-screen text for `key`, for a page a runtime check (not the build flags) locked. */
export function lockedMessage(key: FeatureKey): I18nText {
  const gate = FEATURE_GATES[key];
  return gate.pitchKey
    ? gt(gate.pitchKey)
    : gt("enterpriseFeature.locked", { feature: gt(gate.labelKey) });
}

/** True for a build that is neither Enterprise nor Cloud, where Enterprise features are hidden. */
export function isOssBuild(context: FeatureGateContext = buildFeatureGateContext()): boolean {
  return !context.isEnterprise && !context.isCloud;
}

/** The not-found page at the URL being left, so the address bar keeps what the user typed. */
export function notFoundLocation(to: any) {
  return {
    name: "notFound",
    params: {
      catchAll: String(to.path ?? "")
        .split("/")
        .filter(Boolean),
    },
    query: to.query,
    hash: to.hash,
    replace: true,
  };
}

/**
 * Where a guard sends a user who may not open `key`'s page: the not-found
 * page when the feature is hidden in this build, else the locked-feature page.
 */
export function featureLockedLocation(key: FeatureKey, to: any) {
  if (isOssBuild()) return notFoundLocation(to);
  return {
    name: "enterpriseFeatureLocked",
    query: { feature: key, org_identifier: to.query?.org_identifier, redirect: to.fullPath },
  };
}

/**
 * Must be a guard, not a `component:` choice: vue-router caches the first-resolved lazy
 * component, while a guard re-runs on every navigation.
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
