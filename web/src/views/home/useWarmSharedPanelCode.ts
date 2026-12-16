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

let warmed = false;

const loadSharedPanelCode = () =>
  Promise.all([
    import("@/components/dashboards/PanelSchemaRenderer.vue"),
    import("@/lib/forms/Date/ODate.vue"),
    import("@/components/AutoRefreshInterval.vue"),
    import("@/components/DateTimePickerDashboard.vue"),
    import("@/components/dashboards/tabs/AddTab.vue"),
    import("@/components/alerts/CreateAlertAction.vue"),
    import("@/composables/dashboard/useDashboardSaveConflict"),
    import("@/composables/useLoading"),
    import("@/composables/dashboard/useCancelQuery"),
    import("@/lib/core/Button/OButtonGroup.vue"),
    import("@/utils/query/sqlIdentifiers"),
    import("@/services/short_url"),
    // Metrics cards draw through it at once; importing echarts/core here would split new echarts chunks.
    import("@/components/dashboards/panels/ChartRenderer.vue"),
    // Home's service cards open it; a second click while it loads would cancel the first.
    import("@/plugins/traces/ServiceGraphNodeSidePanel.vue"),
  ]);

// Home no longer loads the panel code other pages share, so fetch it when idle and a menu click does not wait for it.
export function warmSharedPanelCode() {
  if (warmed) return;
  warmed = true;
  if ((navigator as any).connection?.saveData) return;
  const run = () => {
    loadSharedPanelCode().catch(() => {});
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 3000 });
  } else {
    setTimeout(run, 1500);
  }
}
