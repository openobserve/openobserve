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

import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";
import { featureState, menuState } from "@/utils/featureGate";
import { OPEN_SECTION, type SectionAccess } from "@/utils/sectionAccess";

export type IamSectionKey =
  | "users"
  | "serviceAccounts"
  | "ingestionTokens"
  | "syntheticsTokens"
  | "mcpServer"
  | "invitations"
  | "groups"
  | "roles"
  | "quota"
  | "organizations";

export interface IamAccessInput {
  zoConfig: Record<string, any>;
  isCloud: boolean;
  isMeta: boolean;
}

/** Every IAM section's visibility, shared by the IAM hub and Command K. */
export function iamSectionAccess(input: IamAccessInput): Record<IamSectionKey, SectionAccess> {
  const { zoConfig: z, isCloud, isMeta: meta } = input;
  const rbacAccess = checkFeatureAccess("rbac", buildFeatureGateContext(z));
  const rbacLicense = featureState(z?.features, "rbac");
  const syntheticsLicense = menuState(z?.features, "synthetics", z?.synthetics_enabled !== false);
  const mcpLicense = featureState(z?.features, "mcp");
  const ratelimitLicense = featureState(z?.features, "ratelimit");
  const rbacLock = {
    locked: !rbacAccess.allowed,
    lockedMessage: rbacAccess.message,
    lockedShowUpgradeCta: rbacAccess.ctaRelevant,
  };

  return {
    users: OPEN_SECTION,
    serviceAccounts: { ...OPEN_SECTION, visible: z.service_account_enabled ?? true },
    ingestionTokens: OPEN_SECTION,
    syntheticsTokens: {
      visible: syntheticsLicense !== "hidden",
      licenseLocked: syntheticsLicense === "locked",
    },
    // No edition gate (every edition serves MCP); only a hidden license removes it.
    mcpServer: { visible: mcpLicense !== "hidden", licenseLocked: mcpLicense === "locked" },
    invitations: { ...OPEN_SECTION, visible: isCloud },
    groups: {
      visible: rbacAccess.visible && rbacLicense !== "hidden",
      ...rbacLock,
      licenseLocked: rbacLicense === "locked",
    },
    roles: {
      visible: rbacAccess.visible && rbacLicense !== "hidden",
      ...rbacLock,
      licenseLocked: rbacLicense === "locked",
    },
    // Meta-org is a cluster-topology restriction, not an edition upsell: a hide, not a lock.
    quota: {
      visible: meta && rbacAccess.visible && ratelimitLicense !== "hidden",
      ...rbacLock,
      licenseLocked: ratelimitLicense === "locked",
    },
    organizations: OPEN_SECTION,
  };
}
