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

import { z } from "zod";

import type { OrgAiSettings, OrgAiSettingsUpdate } from "@/services/assistant_settings";

export const autobotSettingsSchema = z.object({
  permission_tier: z.enum(["read", "propose", "act_with_approval"]),
  org_sharing: z.boolean(),
  public_sharing: z.boolean(),
  data_sharing_level: z.enum(["schema", "aggregates", "raw"]),
});

export type AutobotSettingsValues = z.infer<typeof autobotSettingsSchema>;

/** Controls the admin cannot change right now; a save never rewrites their stored values. */
export interface AutobotSettingsLocks {
  /** The agent does not enforce an org policy, so the tier and data level it applies are fixed. */
  policy: boolean;
  /** The deployment turns public chat links off. */
  publicLinks: boolean;
}

const KEYS = ["permission_tier", "org_sharing", "public_sharing", "data_sharing_level"] as const;

/** The form's starting values: the stored policy, with a locked control shown at the value in force. */
export function autobotSettingsValues(
  settings: OrgAiSettings | null | undefined,
  locks: AutobotSettingsLocks,
): AutobotSettingsValues {
  return {
    permission_tier: locks.policy || !settings ? "act_with_approval" : settings.permission_tier,
    org_sharing: settings?.org_sharing ?? true,
    public_sharing: !locks.publicLinks && (settings?.public_sharing ?? false),
    data_sharing_level: locks.policy || !settings ? "raw" : settings.data_sharing_level,
  };
}

/** Only the keys the admin changed since the form loaded, minus locked ones. */
export function autobotSettingsUpdate(
  values: AutobotSettingsValues,
  baseline: AutobotSettingsValues,
  locks: AutobotSettingsLocks,
): Partial<OrgAiSettingsUpdate> {
  const changes: Partial<OrgAiSettingsUpdate> = {};
  for (const key of KEYS) {
    if (locks.policy && (key === "permission_tier" || key === "data_sharing_level")) continue;
    if (locks.publicLinks && key === "public_sharing") continue;
    if (values[key] !== baseline[key]) Object.assign(changes, { [key]: values[key] });
  }
  return changes;
}
