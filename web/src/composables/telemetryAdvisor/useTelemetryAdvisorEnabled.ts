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

import { watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { isFullConfigLoaded } from "@/services/config.queries";

/** Enterprise plus `/config` `telemetry_advisor_enabled`, which folds in the switch and the licence. */
export function isTelemetryAdvisorEnabled(zoConfig: Record<string, unknown> | undefined): boolean {
  return config.isEnterprise == "true" && zoConfig?.telemetry_advisor_enabled === true;
}

/** Off only once `/config` has loaded, so a load still in flight never bounces the page. */
export const isTelemetryAdvisorOff = (zoConfig: Record<string, unknown> | undefined): boolean =>
  isFullConfigLoaded(zoConfig) && !isTelemetryAdvisorEnabled(zoConfig);

/** A cold load passes the route guard before `/config` arrives, so the page leaves once it reads off. */
export function useLeaveIfTelemetryAdvisorOff() {
  const store = useStore() as { state?: { zoConfig?: Record<string, unknown> } } | undefined;
  const router = useRouter();
  watch(
    () => isTelemetryAdvisorOff(store?.state?.zoConfig),
    (off) => {
      if (!off) return;
      const org = router.currentRoute.value.query.org_identifier;
      router.replace({ name: "logstreams", query: { org_identifier: org } });
    },
    { immediate: true },
  );
}
