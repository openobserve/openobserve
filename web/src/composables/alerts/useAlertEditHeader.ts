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

import { computed, onScopeDispose, ref, watch, type ComputedRef } from "vue";
import { useQuery, useMutation } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useOrgId } from "@/composables/query";
import { queryClient } from "@/composables/query/queryClient";
import { useAlertActions, type AlertMuteRef } from "@/composables/alerts/useAlertActions";
import { useDowntimesEnabled } from "@/composables/downtimes/useDowntimesEnabled";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import {
  alertDetailQuery,
  alertHistoryQuery,
  alertsListQuery,
  toggleAlertStateMutation,
} from "@/services/alerts.queries";
import { alertKeys } from "@/services/alerts.querykeys";
import { isAckEventRow } from "@/utils/alerts/ackState";
import { headerOutcome, newestRuns, recentRunsParams, runClock } from "@/utils/alerts/recentRuns";
import { useSiemRuns } from "@/composables/alerts/useSiemRuns";
import alertsService from "@/services/alerts";
import type { ActiveDowntime } from "@/services/downtimes";
import type { EnableAlertResponseBody, TriggerAlertResponseBody } from "@/ts/interfaces/alert";
import { toast } from "@/lib/feedback/Toast/useToast";

// Longer delays overflow setTimeout and fire at once, so a long mute re-checks in steps.
const MAX_TIMER_MS = 2_147_483_647;

export interface AlertEditHeaderInput {
  alertId: () => string;
  name: () => string;
  folderId: () => string | undefined;
  /** A Security detection, whose runs are read from Security's run stream. */
  isSiem?: () => boolean;
  /** Awaited right before the on/off write, while the stored alert still is what it was. */
  onEnabledSaving?: () => Promise<void>;
  /** Called with the state the server saved, so the open form does not send the old one back. */
  onEnabledSaved?: (enabled: boolean) => void | Promise<void>;
}

interface AlertListRow {
  alert_id?: string;
  id?: string;
  enabled?: boolean;
  last_outcome?: string | null;
  /** When `last_outcome` was recorded, in microseconds. */
  last_outcome_at?: number | null;
  is_real_time?: boolean;
  /** The server could not read run state, so its blank live fields are unknown. */
  status_unavailable?: boolean;
  /** When a real-time match last fired it, in microseconds. */
  last_satisfied_at?: number | null;
  active_downtime?: (ActiveDowntime & { version?: number }) | null;
}

/** What the state chip shows: a run outcome, a disabled alert, no run yet, or a real-time alert's last fire. */
export type AlertEditState =
  | { kind: "outcome"; value: string }
  | { kind: "disabled" }
  | { kind: "notRun" }
  | { kind: "realtime"; firedUs: number | null };

export interface AlertEditHeader {
  muteEnabled: ComputedRef<boolean>;
  muted: ComputedRef<AlertMuteRef | null>;
  mutedUntilText: ComputedRef<I18nText>;
  enabled: ComputedRef<boolean>;
  /** Null while the reads that would say it are pending or failed. */
  state: ComputedRef<AlertEditState | null>;
  pending: ComputedRef<boolean>;
  /** The "Fire now" confirmation is open; shared so a trigger in a closing menu can still open it. */
  fireOpen: ComputedRef<boolean>;
  setFireOpen: (open: boolean) => void;
  muteFor: (seconds: number) => Promise<boolean>;
  unmute: () => Promise<boolean>;
  fireNow: () => Promise<void>;
  toggleEnabled: () => Promise<void>;
  exportDefinition: () => Promise<Record<string, unknown> | null>;
  clone: (name: string) => Promise<boolean>;
  refresh: () => void;
}

const serverMessage = (error: unknown): string => {
  const message = (error as { response?: { data?: { message?: unknown } } } | null)?.response?.data
    ?.message;
  return typeof message === "string" ? message : "";
};

/** State and actions for the edit page's header, through the same services the alert list uses. */
export function useAlertEditHeader(input: AlertEditHeaderInput): AlertEditHeader {
  const { t } = useI18nTyped();
  const orgId = useOrgId();
  const zone = useViewerTimezone();
  const actions = useAlertActions();
  const muteEnabled = useDowntimesEnabled();
  const toggleWrite = useMutation(() => toggleAlertStateMutation(orgId.value));
  const busy = ref(false);

  // The list row is found by folder; without one the alert's own read still knows its saved state.
  const rowFound = ref(false);
  const detailQuery = useQuery(() =>
    Object.assign(alertDetailQuery(orgId.value, input.alertId()), {
      enabled: !!orgId.value && !!input.alertId() && !rowFound.value,
    }),
  );
  const detail = computed(
    () =>
      detailQuery.data.value as
        { enabled?: boolean; folder_id?: string; is_real_time?: boolean } | undefined,
  );

  // The alert GET carries no run state or mute, so the header reads the alert's list row, as AlertDetail does.
  const listQuery = useQuery(() =>
    Object.assign(
      alertsListQuery(orgId.value, input.folderId() || detail.value?.folder_id || "", input.name()),
      { enabled: !!orgId.value && !!input.alertId() && !!input.name() },
    ),
  );
  const row = computed<AlertListRow | null>(
    () =>
      ((listQuery.data.value as AlertListRow[] | undefined) ?? []).find(
        (r) => (r.alert_id ?? r.id) === input.alertId(),
      ) ?? null,
  );
  watch(row, (r) => (rowFound.value = !!r), { immediate: true });

  // The header chips the checks Recent checks lists; a real-time alert records no outcome on its row at all.
  const historyEnd = Date.now() * 1000;
  const { mode: siemMode } = useSiemRuns(() => input.isSiem?.() ?? false);
  const historyQuery = useQuery(() =>
    Object.assign(
      alertHistoryQuery(orgId.value, {
        ...recentRunsParams(input.alertId(), historyEnd),
        ...(siemMode.value === "siem" ? { siem: true } : {}),
      }),
      {
        enabled:
          !!orgId.value &&
          !!input.alertId() &&
          listQuery.isSuccess.value &&
          (siemMode.value === "plain" || siemMode.value === "siem"),
      },
    ),
  );
  const newestCheck = computed(() =>
    newestRuns(historyQuery.data.value).find((r) => !isAckEventRow(r)),
  );

  // undefined = the list row decides; an action here holds only until a list read started after it lands.
  const localMute = ref<AlertMuteRef | null | undefined>(undefined);
  const localEnabled = ref<boolean | undefined>(undefined);
  let localGen = 0;
  let readGen = -1;
  const holdLocal = () => {
    localGen += 1;
  };
  watch(
    () => listQuery.isFetching.value,
    (fetching) => {
      if (fetching) {
        readGen = localGen;
      } else if (readGen === localGen && listQuery.isSuccess.value) {
        localMute.value = undefined;
        localEnabled.value = undefined;
      }
    },
    { flush: "sync" },
  );

  const activeMute = computed<AlertMuteRef | null>(() => {
    if (localMute.value !== undefined) return localMute.value;
    const downtime = row.value?.active_downtime;
    // A group mute is ended from its group's row, so it does not mute the whole alert here.
    if (!downtime || downtime.alert_groups?.length) return null;
    return { id: downtime.id, ends_at: downtime.ends_at, version: downtime.version };
  });

  const now = ref(Date.now());
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  watch(
    [activeMute, now],
    ([mute]) => {
      clearTimeout(expiryTimer);
      if (!mute) return;
      const endsMs = mute.ends_at / 1000;
      const left = endsMs - Date.now();
      if (left > 0) {
        expiryTimer = setTimeout(() => (now.value = Date.now()), Math.min(left, MAX_TIMER_MS));
      } else if (now.value < endsMs) {
        now.value = Date.now();
      }
    },
    { immediate: true },
  );
  onScopeDispose(() => clearTimeout(expiryTimer));

  const muted = computed<AlertMuteRef | null>(() => {
    const mute = activeMute.value;
    return mute && mute.ends_at / 1000 > now.value ? mute : null;
  });

  const mutedUntilText = computed<I18nText>(() => {
    if (!muted.value) return raw("");
    const downtime = row.value?.active_downtime;
    // Its end time is only the longest it may last.
    if (downtime?.end_on_clear && downtime.id === muted.value.id)
      return t("alerts.downtimes.mute.mutedUntilClear");
    return t("alerts.editMode.mutedUntil", {
      time: runClock(muted.value.ends_at / 1000, zone.value, now.value),
    });
  });

  const enabled = computed(
    () => localEnabled.value ?? row.value?.enabled ?? detail.value?.enabled ?? true,
  );

  const state = computed<AlertEditState | null>(() => {
    if (!enabled.value) return { kind: "disabled" };
    if (row.value?.is_real_time ?? detail.value?.is_real_time) {
      const fired = row.value?.last_satisfied_at ?? newestCheck.value?.timestamp ?? null;
      if (!fired && !row.value && !historyQuery.isSuccess.value) return null;
      return { kind: "realtime", firedUs: fired };
    }
    const outcome = headerOutcome(row.value, newestCheck.value);
    if (outcome) return { kind: "outcome", value: outcome };
    // A read still on its way, or a failed one, knows nothing about past runs.
    return historyQuery.isSuccess.value && !row.value?.status_unavailable
      ? { kind: "notRun" }
      : null;
  });

  const target = () => ({
    alertId: input.alertId(),
    name: input.name(),
    folderId: input.folderId(),
  });

  const muteFor = async (seconds: number): Promise<boolean> => {
    const result = await actions.createMute(target(), { minutes: seconds / 60 });
    if (!result) return false;
    holdLocal();
    localMute.value = { id: result.downtime_id, ends_at: result.ends_at, version: result.version };
    return true;
  };

  const unmute = async (): Promise<boolean> => {
    const current = muted.value;
    if (!current) return false;
    const ok = (await actions.endMute(target(), current)) === "ok";
    if (ok) {
      holdLocal();
      localMute.value = null;
    }
    return ok;
  };

  const fireNow = async () => {
    busy.value = true;
    try {
      const res = await alertsService.trigger_alert(orgId.value, input.alertId(), input.folderId());
      const data = res?.data as TriggerAlertResponseBody | undefined;
      // A lost claim or an ineligible alert means nothing ran, so success would mislead.
      toast(
        data?.claim_lost === true
          ? { variant: "warning", message: t("alerts.anomaly.detectionAlreadyRunning") }
          : data?.ineligible === true
            ? {
                variant: "warning",
                message: raw(data.message ?? "") || t("alerts.messages.triggerAlertFailed"),
              }
            : data?.warning
              ? { variant: "warning", message: raw(data.warning) }
              : { variant: "success", message: t("alerts.alertTriggeredSuccess") },
      );
    } catch (error: unknown) {
      toast({
        variant: "error",
        message: raw(serverMessage(error)) || t("alerts.messages.triggerAlertFailed"),
      });
    } finally {
      busy.value = false;
    }
  };

  // The list keeps its rows for a minute; the next page to show them has to read them again.
  const markListsStale = () =>
    void queryClient.invalidateQueries({
      queryKey: alertKeys.all(orgId.value),
      refetchType: "none",
    });

  const toggleEnabled = async () => {
    if (busy.value) return;
    const next = !enabled.value;
    busy.value = true;
    try {
      await input.onEnabledSaving?.();
      const res = await toggleWrite.mutateAsync({
        alertId: input.alertId(),
        enabled: next,
        folderId: input.folderId(),
      });
      holdLocal();
      localEnabled.value = (res?.data as EnableAlertResponseBody | undefined)?.enabled ?? next;
      markListsStale();
      const settled = input.onEnabledSaved?.(localEnabled.value);
      toast({
        variant: "success",
        message: localEnabled.value
          ? t("toastMessages.alerts.alertResumedSuccessfully")
          : t("toastMessages.alerts.alertPausedSuccessfully"),
      });
      // A second click must not compare versions before this save's own version is read.
      await settled;
    } catch {
      // The mutation's central handler already toasts the failure.
    } finally {
      busy.value = false;
    }
  };

  const exportDefinition = async (): Promise<Record<string, unknown> | null> => {
    try {
      const res = await alertsService.export_by_id(orgId.value, input.alertId());
      const data = res.data;
      if (!data) throw new Error("empty export payload");
      // An id belongs to the alert that was exported, not to the one this definition will create.
      if (Object.prototype.hasOwnProperty.call(data, "id")) delete data.id;
      return data;
    } catch (error: unknown) {
      toast({
        variant: "error",
        message:
          raw(serverMessage(error)) || t("toastMessages.alerts.errorExportingAlertsPleaseTryAgain"),
      });
      return null;
    }
  };

  const clone = async (name: string): Promise<boolean> => {
    const folder = input.folderId() || "default";
    try {
      await alertsService.clone_by_id(
        orgId.value,
        input.alertId(),
        { name, folder_id: folder },
        folder,
      );
      markListsStale();
      toast({ variant: "success", message: t("alerts.editMode.cloneDone", { name: raw(name) }) });
      return true;
    } catch (error: unknown) {
      toast({
        variant: "error",
        message: raw(serverMessage(error)) || t("alerts.editMode.cloneFailed"),
      });
      return false;
    }
  };

  const pending = computed(
    () => busy.value || actions.pending.value || toggleWrite.isPending.value,
  );

  const fireOpen = ref(false);

  return {
    muteEnabled,
    muted,
    mutedUntilText,
    enabled,
    state,
    pending,
    fireOpen: computed(() => fireOpen.value),
    setFireOpen: (open) => {
      fireOpen.value = open;
    },
    muteFor,
    unmute,
    fireNow,
    toggleEnabled,
    exportDefinition,
    clone,
    refresh: () => void listQuery.refetch(),
  };
}
