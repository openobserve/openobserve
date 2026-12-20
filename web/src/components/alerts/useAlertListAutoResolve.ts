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

import { computed, reactive, ref } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import config from "@/aws-exports";
import { useOrgId } from "@/composables/query/useOrgId";
import { autoresolveErrorStatus, type AutoResolveSaved } from "@/services/autoresolve";
import { autoresolveSavedQuietListQuery } from "@/services/autoresolve.queries";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { savedByAlert } from "@/utils/autoresolve/alertAutoResolve";
import { andList } from "@/utils/autoresolve/autoresolveText";

/** What the alert list's AutoResolve mounts read of one of its rows. */
export interface AlertListAutoResolveRow {
  alert_id: string;
  name: string;
  alert_type?: string;
  /** True for a real-time alert; the list also marks anomaly and composite rows through it. */
  is_real_time?: boolean | string;
  folder_name?: { id?: string };
}

/** The drawer the wrench and the count chip open, as `AlertAutoResolveDrawer` takes it. */
export interface AlertListAutoResolveDrawer {
  open: boolean;
  alert: { id: string; name: string; folderId?: string; unsupported: boolean };
  canAct: boolean;
}

const NONE: readonly AutoResolveSaved[] = [];

/**
 * The alert list's AutoResolve state: one read of every saved AutoResolve grouped by alert,
 * and the drawer for one row. `locked` is the list's own rule for a locked Edit.
 */
export function useAlertListAutoResolve(
  locked: (row: AlertListAutoResolveRow) => boolean,
  lockedReason: { readonly value: I18nText },
) {
  const { t } = useI18nTyped();
  const store = useStore();
  const orgId = useOrgId();

  // The gate of the incident drawer's AutoResolve section.
  const enabled = computed(
    () => config.isEnterprise == "true" && store.state.zoConfig?.autoresolve_enabled === true,
  );
  const list = useQuery(() =>
    Object.assign(autoresolveSavedQuietListQuery(orgId.value), {
      enabled: enabled.value && !!orgId.value,
    }),
  );
  // No access to AutoResolve, or a server without it: the list draws nothing of it. The wrench
  // waits for the answer, so it does not show and then leave for a person without access.
  const refused = computed(() => [403, 404].includes(autoresolveErrorStatus(list.error.value)));
  const shown = computed(() => enabled.value && !list.isPending.value && !refused.value);
  const byAlert = computed(() => savedByAlert(shown.value ? (list.data.value ?? []) : NONE));

  const unsupported = (row: AlertListAutoResolveRow) =>
    !!row.is_real_time || row.alert_type === "Composite";

  const drawer = ref<AlertListAutoResolveDrawer | null>(null);

  const namesOf = (alertId: string | undefined) =>
    (alertId ? (byAlert.value.get(alertId) ?? NONE) : NONE).map((saved) => saved.name);

  return reactive({
    /** AutoResolve is on for this build and org, whatever the list answered. */
    enabled,
    refused,
    shown,
    /** The list was read, so a saved AutoResolve absent from it is not linked. */
    loaded: computed(() => shown.value && list.data.value !== undefined),
    drawer,
    /** Every saved AutoResolve of the org; none while the list draws nothing of them. */
    listed: computed(() => (shown.value ? (list.data.value ?? NONE) : NONE)),
    savedFor: (alertId: string) => byAlert.value.get(alertId) ?? NONE,
    /** The props of `AlertListAutoResolveAction` for a row. */
    action: (row: AlertListAutoResolveRow) => ({
      name: row.name,
      unsupported: unsupported(row),
      lockedReason: locked(row) ? lockedReason.value : undefined,
    }),
    open: (row: AlertListAutoResolveRow) => {
      drawer.value = {
        open: true,
        alert: {
          id: row.alert_id,
          name: row.name,
          folderId: row.folder_name?.id || undefined,
          unsupported: unsupported(row),
        },
        canAct: !locked(row),
      };
    },
    setOpen: (open: boolean) => {
      if (drawer.value) drawer.value = { ...drawer.value, open };
    },
    /** The delete dialog's warning for an alert that starts AutoResolves; none without any. */
    deleteWarning: (row: Pick<AlertListAutoResolveRow, "alert_id"> | null | undefined) => {
      const names = namesOf(row?.alert_id);
      return names.length
        ? t(
            "alerts.autoresolve.deleteWarning",
            { count: names.length, names: andList(names, t) },
            names.length,
          )
        : undefined;
    },
  });
}
