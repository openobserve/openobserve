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

import { settingQuery } from "@/services/settings.queries";
import { settingKeys } from "@/services/settings.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { fetchInto } from "@/composables/query/fetchInto";
import { ref, type Ref } from "vue";
import settings from "@/services/settings";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";

export interface HomeDashboard {
  dashboardId: string;
  folderId: string;
  label: I18nText;
}

const SETTING_KEY = "home_dashboard";
const SETTING_CATEGORY = "ui";

// Module-level shared reactive state — one source for all consumers.
const homeDashboard: Ref<HomeDashboard | null> = ref(null);
const isLoading = ref(false);
// The pin is per org but this state is shared, so loads are keyed to the org they were started for.
const currentOrg = ref("");
const loadedOrg = ref("");
// Pages mount before the pin read answers, so a read older than a pin change must not undo it.
let pinWrites = 0;

function notePinWrite(org: string): void {
  pinWrites++;
  void queryClient.cancelQueries({ queryKey: settingKeys.one(org, SETTING_KEY), exact: true });
}

/** The pin already read for this org, or null; it never fetches. */
export const pinnedHomeFor = (org: string): HomeDashboard | null =>
  loadedOrg.value === org ? homeDashboard.value : null;

export function useHomeDashboard(t: TranslateFn) {
  const isHome = (dashboardId: string) => homeDashboard.value?.dashboardId === dashboardId;

  const isLoadedFor = (org: string | undefined) => !!org && loadedOrg.value === org;

  /** Cached read — see useFavoriteDashboards.load for the same rationale. */
  const load = async (org: string, force = false) => {
    if (!org) return;
    if (org !== currentOrg.value) {
      if (currentOrg.value) homeDashboard.value = null;
      currentOrg.value = org;
      loadedOrg.value = "";
    }
    const writesAtStart = pinWrites;
    const apply = (val: any) => {
      if (org !== currentOrg.value || pinWrites !== writesAtStart) return;
      homeDashboard.value = val && val.dashboardId ? (val as HomeDashboard) : null;
      loadedOrg.value = org;
    };
    try {
      if (force) {
        isLoading.value = true;
        const options = settingQuery(org, SETTING_KEY);
        await queryClient.invalidateQueries({
          queryKey: options.queryKey,
          exact: true,
          refetchType: "none",
        });
        apply(await queryClient.fetchQuery(options));
        return;
      }
      // Stale-while-revalidate: the pinned dashboard stays put while the
      // setting revalidates, so the home button never flickers back to empty.
      await fetchInto(settingQuery(org, SETTING_KEY), { apply, loading: isLoading });
    } catch {
      // A 404 already arrives as `null` from the query; anything else is transient and must not drop the pin.
    } finally {
      if (org === currentOrg.value) {
        isLoading.value = false;
        loadedOrg.value = org;
      }
    }
  };

  // `fallback` is the already-translated "couldn't do X" line for the caller's
  // action — passed in rather than composed here, so each action keeps its own key.
  const errMessage = (e: any, fallback: I18nText) =>
    e?.response?.status === 403 ? t("dashboard.noPermissionHomeDashboard") : fallback;

  const setHomeDashboard = async (org: string, d: HomeDashboard) => {
    if (!org) return; // no org → don't hit the API with an undefined segment
    notePinWrite(org);
    const prev = homeDashboard.value;
    homeDashboard.value = d; // optimistic
    try {
      await settings.setOrgSetting(org, SETTING_KEY, d, SETTING_CATEGORY);
      queryClient.setQueryData(settingKeys.one(org, SETTING_KEY), d);
      analytics.track("home_dashboard_pinned");
    } catch (e: any) {
      homeDashboard.value = prev; // revert
      toast({
        variant: "error",
        message: errMessage(e, t("dashboard.homeDashboardSetFailed")),
      });
    }
  };

  const clearHomeDashboard = async (org: string) => {
    if (!org) return; // no org → don't hit the API with an undefined segment
    notePinWrite(org);
    const prev = homeDashboard.value;
    homeDashboard.value = null; // optimistic
    try {
      await settings.deleteOrgSetting(org, SETTING_KEY);
      queryClient.setQueryData(settingKeys.one(org, SETTING_KEY), null);
    } catch (e: any) {
      // A 404 means the setting is already gone — this is the desired end state,
      // not a failure. The backend now clears home_dashboard itself when the
      // pinned dashboard is deleted, so the client's delete can race and find it
      // already absent. Treat "already cleared" as success: keep the optimistic
      // null, don't revert, don't toast. Only real errors revert.
      if (e?.response?.status === 404) {
        // The cached copy still holds the old pin; without this the next load inside staleTime would revive it.
        queryClient.setQueryData(settingKeys.one(org, SETTING_KEY), null);
        return;
      }
      homeDashboard.value = prev; // revert
      toast({
        variant: "error",
        message: errMessage(e, t("dashboard.homeDashboardRemoveFailed")),
      });
    }
  };

  // Auto-sync the label when the dashboard's live title differs from what we
  // stored (e.g. it was renamed since it was set as home). Update the ref AND
  // persist to the server — otherwise the next load() would restore the stale
  // label. Fire-and-forget: a failed persist just leaves the fresh label for
  // this session and re-attempts on the next rename; never toast for it.
  const updateLabel = (org: string, dashboardId: string, label: string) => {
    if (homeDashboard.value?.dashboardId === dashboardId && homeDashboard.value.label !== label) {
      const updated = { ...homeDashboard.value, label: raw(label) };
      homeDashboard.value = updated;
      if (org) {
        settings
          .setOrgSetting(org, SETTING_KEY, updated, SETTING_CATEGORY, undefined, {
            silentForbidden: true,
          })
          .then(() => queryClient.setQueryData(settingKeys.one(org, SETTING_KEY), updated))
          .catch(() => {
            /* label persist is best-effort; ref already shows the fresh label */
          });
      }
    }
  };

  return {
    homeDashboard,
    isLoading,
    isHome,
    isLoadedFor,
    load,
    setHomeDashboard,
    clearHomeDashboard,
    updateLabel,
  };
}
