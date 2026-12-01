// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { ref } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { queryClient } from "@/composables/query/queryClient";
import { useOrgId } from "@/composables/query/useOrgId";
import { toast } from "@/lib/feedback/Toast/useToast";
import { foldersQuery } from "@/services/common.queries";
import dashboards from "@/services/dashboards";
import { toSearchHit } from "@/services/dashboards.queries";
import { dashboardKeys } from "@/services/dashboards.querykeys";
import analytics from "@/services/product_analytics";
import { useI18nTyped } from "@/types/i18n";
import { dedupeDashboardIds } from "@/utils/commons";
import { convertDashboardSchemaVersion } from "@/utils/dashboard/convertDashboardSchemaVersion";
import incidentOpsDashboard from "./incidentOpsDashboard.json";

const defaultFolderId = "default";
const inFlight = new Map<string, Promise<{ dashboardId: string; folderId: string }>>();

async function findOrCreateDashboard(org: string, owner: string) {
  const folders = await queryClient.fetchQuery(foldersQuery(org, "dashboards"));
  const folder = folders.find(({ folderId }) => folderId === defaultFolderId);
  if (!folder) throw new Error("Missing default dashboard folder");

  const { folderId } = folder;
  const { title } = incidentOpsDashboard;
  // A capped substring search can hide the exact title.
  const { data } = await dashboards.list(0, 0, "name", false, "", org, folderId, title);
  const listed: unknown[] = data.dashboards;
  const existing = listed.map(toSearchHit).find((dashboard) => dashboard.title === title);
  if (existing?.dashboardId) return { dashboardId: existing.dashboardId, folderId };

  const dashboard = convertDashboardSchemaVersion({
    ...structuredClone(incidentOpsDashboard),
    owner,
    created: new Date().toISOString(),
  });
  dedupeDashboardIds(dashboard);
  const created = await dashboards.create(org, dashboard, folderId);
  analytics.track("dashboard_created", { source: "incident_insights" });
  void queryClient.invalidateQueries({ queryKey: dashboardKeys.all(org) });

  const { dashboardId } = toSearchHit(created.data);
  if (!dashboardId) throw new Error("Missing created dashboard ID");
  return { dashboardId, folderId };
}

export function useOpenIncidentOpsDashboard() {
  const store = useStore();
  const router = useRouter();
  const orgId = useOrgId();
  const { t } = useI18nTyped();
  const openingDashboard = ref(false);

  const openDashboard = async () => {
    const org = orgId.value;
    if (!org || openingDashboard.value) return;

    const origin = router.currentRoute.value;
    openingDashboard.value = true;
    try {
      let pending = inFlight.get(org);
      if (!pending) {
        pending = findOrCreateDashboard(org, store.state.userInfo.name).finally(() => {
          inFlight.delete(org);
        });
        inFlight.set(org, pending);
      }
      const { dashboardId, folderId } = await pending;
      if (org === orgId.value && origin === router.currentRoute.value) {
        await router.push({
          path: "/dashboards/view",
          query: { org_identifier: org, dashboard: dashboardId, folder: folderId },
        });
      }
    } catch {
      toast({ variant: "error", message: t("alerts.incidents.insights.openDashboardError") });
    } finally {
      openingDashboard.value = false;
    }
  };

  return { openingDashboard, openDashboard };
}
