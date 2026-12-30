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

import {
  buildFeatureGateContext,
  checkFeatureAccess,
  cipherKeysEnabled,
} from "@/utils/enterpriseFeatures";
import { featureState, menuState, type FeatureStates } from "@/utils/featureGate";
import { isSlackSettingsVisible, readSlackOrgConfig } from "@/utils/slackSettings";
import { editionSection, OPEN_SECTION, type SectionAccess } from "@/utils/sectionAccess";

export type SettingsSectionKey =
  | "general"
  | "organization"
  | "cipher-keys"
  | "secrets"
  | "regex_patterns"
  | "domain_management"
  | "org_domain_mapping"
  | "announcements"
  | "password_policy"
  | "support_sessions"
  | "pipeline_destinations"
  | "telephony"
  | "slack"
  | "storageSettings"
  | "correlation_settings"
  | "queryManagement"
  | "nodes"
  | "synthetics_locations"
  | "license"
  | "organization_management"
  | "ai_toolsets"
  | "ai_memory"
  | "user_management";

export interface SettingsAccessInput {
  zoConfig: Record<string, any>;
  isEnterprise: boolean;
  isCloud: boolean;
  isMeta: boolean;
  isOrgAdmin: boolean;
  orgStorageEnabled: boolean;
}

/** Settings › Slack exists only on an edition that offers Slack, once the org config turns it on. */
export function slackSettingsVisible(zoConfig: Record<string, any> | undefined): boolean {
  const edition = buildFeatureGateContext(zoConfig);
  return (
    checkFeatureAccess("slack", edition).allowed &&
    isSlackSettingsVisible(edition, readSlackOrgConfig(zoConfig))
  );
}

/**
 * Every Settings section's visibility, shared by the Settings hub and Command K so a
 * section one hides the other never lists.
 */
export function settingsSectionAccess(
  input: SettingsAccessInput,
): Record<SettingsSectionKey, SectionAccess> {
  const { zoConfig: z, isEnterprise, isCloud, isMeta: meta } = input;
  const edition = buildFeatureGateContext(z);
  const features: FeatureStates | undefined = z?.features;
  const access = (key: Parameters<typeof checkFeatureAccess>[0]) =>
    checkFeatureAccess(key, edition);
  const aiToolsetsAccess = access("aiToolsets");
  const oncallAccess = access("oncall");
  // A locked license keeps the entry even where its runtime flag is off, so the lock stays discoverable.
  const syntheticsLicense = menuState(features, "synthetics", z?.synthetics_enabled !== false);
  const correlationLicense = menuState(
    features,
    "correlation",
    z?.service_streams_enabled !== false,
  );
  const queryManagementLicense = featureState(features, "query_management");
  const aiToolsetsLicense = featureState(features, "ai_toolsets");
  const aiAssistantLicense = featureState(features, "ai_assistant");
  // Toolsets and memory run inside the assistant, so either license closes both pages.
  const aiToolsetsVisible =
    aiToolsetsLicense !== "hidden" && aiAssistantLicense !== "hidden" && aiToolsetsAccess.visible;
  const aiToolsetsLicenseLocked = aiToolsetsLicense === "locked" || aiAssistantLicense === "locked";
  const byobLicense = featureState(features, "byob");
  const oncallLicense = menuState(features, "oncall", z?.oncall_enabled !== false);
  const alertsLocked = featureState(features, "alerts") === "locked";
  const regexPatternsAccess = access("regexPatterns");
  const domainManagementAccess = access("domainManagement");
  const passwordPolicyAccess = access("passwordPolicy");
  const supportSessionsAccess = access("supportSessions");
  const pipelineDestinationsAccess = access("pipelineDestinations");
  const storageSettingsAccess = access("storageSettings");
  const correlationSettingsAccess = access("correlationSettings");
  const queryManagementAccess = access("queryManagement");
  const nodesAccess = access("nodes");
  const licenseAccess = access("license");

  return {
    general: OPEN_SECTION,
    organization: OPEN_SECTION,
    "cipher-keys": { ...OPEN_SECTION, visible: cipherKeysEnabled(z) },
    // Visibility only: the server refuses non-admins in _meta, and the page shows that 403.
    secrets: { ...OPEN_SECTION, visible: isEnterprise && (!meta || input.isOrgAdmin) },
    regex_patterns: editionSection(regexPatternsAccess, regexPatternsAccess.visible),
    // Meta-org is a cluster-topology restriction, not an edition upsell: a hide, not a lock.
    domain_management: editionSection(
      domainManagementAccess,
      meta && domainManagementAccess.visible,
    ),
    org_domain_mapping: { ...OPEN_SECTION, visible: isCloud },
    announcements: { ...OPEN_SECTION, visible: isEnterprise && meta },
    password_policy: editionSection(passwordPolicyAccess, meta && passwordPolicyAccess.visible),
    support_sessions: editionSection(
      supportSessionsAccess,
      meta && supportSessionsAccess.visible && z?.support_sessions_enabled === true,
    ),
    pipeline_destinations: editionSection(
      pipelineDestinationsAccess,
      pipelineDestinationsAccess.visible,
    ),
    // The route guard's rule: only an explicit `oncall_enabled: false` closes it.
    telephony: editionSection(
      oncallAccess,
      oncallLicense !== "hidden" && oncallAccess.visible,
      oncallLicense === "locked",
    ),
    slack: { ...OPEN_SECTION, visible: slackSettingsVisible(z) },
    // Cloud org storage is a runtime toggle layered over `.visible`, for the enterprise-and-cloud hybrid.
    storageSettings: editionSection(
      storageSettingsAccess,
      storageSettingsAccess.visible &&
        byobLicense !== "hidden" &&
        (!isCloud || input.orgStorageEnabled),
      byobLicense === "locked",
    ),
    correlation_settings: editionSection(
      correlationSettingsAccess,
      correlationLicense !== "hidden" && correlationSettingsAccess.visible,
      correlationLicense === "locked" && alertsLocked,
    ),
    queryManagement: editionSection(
      queryManagementAccess,
      meta && queryManagementAccess.visible && queryManagementLicense !== "hidden",
      queryManagementLicense === "locked",
    ),
    nodes: editionSection(nodesAccess, meta && nodesAccess.visible),
    // Not enterprise-only: synthetics ships in OSS. Meta-org only, on the same flag as the feature.
    synthetics_locations: {
      ...OPEN_SECTION,
      visible: meta && syntheticsLicense !== "hidden",
      licenseLocked: syntheticsLicense === "locked",
    },
    license: editionSection(licenseAccess, meta && licenseAccess.visible),
    organization_management: { ...OPEN_SECTION, visible: isCloud && meta },
    ai_toolsets: editionSection(aiToolsetsAccess, aiToolsetsVisible, aiToolsetsLicenseLocked),
    ai_memory: editionSection(aiToolsetsAccess, aiToolsetsVisible, aiToolsetsLicenseLocked),
    user_management: { ...OPEN_SECTION, visible: isCloud && meta },
  };
}
