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

import { computed } from "vue";
import { useRoute } from "vue-router";
import { useStore } from "vuex";
import {
  buildFeatureGateContext,
  checkFeatureAccess,
  type FeatureGateContext,
} from "@/utils/enterpriseFeatures";
import { isFullConfigLoaded } from "@/services/config.queries";
import {
  ONLINE_EVAL_FEATURE_KEYS,
  type AiObservabilitySection,
} from "@/composables/shared/useAIObservabilityRoutes";
import type { I18nText } from "@/types/i18n";

type ZoConfig = Record<string, unknown> | undefined;

/** Hide evaluation entries on enterprise/cloud until `/config` reports them on; OSS locks them. */
export const hidesOnlineEvalEntries = (zoConfig: ZoConfig): boolean => {
  const { isEnterprise, isCloud } = buildFeatureGateContext();
  return (isEnterprise || isCloud) && zoConfig?.online_evals_enabled !== true;
};

/** Off only once `/config` has loaded, so a load still in flight never replaces the page. */
export const isOnlineEvalsOff = (zoConfig: ZoConfig): boolean =>
  isFullConfigLoaded(zoConfig) && hidesOnlineEvalEntries(zoConfig);

/** Whether the route needs online evaluations that `/config` reports off, reactively. */
export function useOnlineEvalsRouteOff() {
  const store = useStore();
  const route = useRoute();
  return computed(
    () => route.meta?.requiresOnlineEvals === true && isOnlineEvalsOff(store.state.zoConfig),
  );
}

/** Whether the AI Observability rail lists a section for this config, and whether it shows a lock. */
export function aiSectionAccess(
  section: AiObservabilitySection,
  zoConfig: Record<string, any> | undefined,
  featureContext: FeatureGateContext,
): { visible: boolean; locked?: boolean; lockedMessage?: I18nText } {
  const key = section.featureKey;
  // With online evaluations off the server serves no evaluation sections, so they drop.
  const evalsOff = !!key && !!ONLINE_EVAL_FEATURE_KEYS[key] && hidesOnlineEvalEntries(zoConfig);
  if (evalsOff || (section.requiresConfigFlag && zoConfig?.[section.requiresConfigFlag] !== true))
    return { visible: false };
  if (!key) return { visible: true };
  const access = checkFeatureAccess(key, featureContext);
  return { visible: access.visible, locked: !access.allowed, lockedMessage: access.message };
}
