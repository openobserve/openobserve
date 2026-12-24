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

import type { I18nText } from "@/types/i18n";
import type { FeatureAccess } from "@/utils/enterpriseFeatures";

/** Whether a Settings or IAM section is listed, and whether its row shows a lock. */
export interface SectionAccess {
  visible: boolean;
  locked?: boolean;
  licenseLocked?: boolean;
  lockedMessage?: I18nText;
  lockedShowUpgradeCta?: boolean;
  /** The license feature behind the lock, so a lock reason can name it. */
  feature?: string;
}

export const OPEN_SECTION: SectionAccess = { visible: true };

/** A section governed by an edition gate; `visible` carries any further conditions the page adds. */
export function editionSection(
  access: FeatureAccess,
  visible: boolean,
  licenseLocked?: boolean,
): SectionAccess {
  return {
    visible,
    locked: !access.allowed,
    lockedMessage: access.message,
    ...(licenseLocked === undefined ? {} : { licenseLocked }),
  };
}
