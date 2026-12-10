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

import { isHidingEnterpriseFeatures, type FeatureGateContext } from "@/utils/enterpriseFeatures";
import type { FeatureStates } from "@/utils/featureGate";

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
