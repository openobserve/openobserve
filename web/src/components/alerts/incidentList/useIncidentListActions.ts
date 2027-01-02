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

import { ref, type Ref } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { Incident, IncidentResolution } from "@/services/incidents";
import { updateIncidentStatusMutation } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";
import {
  causeNotSavedToast,
  incidentRefusalToast,
  incidentStatusToast,
} from "@/utils/alerts/ackState";

type Status = Incident["status"];

/** Acknowledge, resolve and reopen from a row; the write itself makes the list read again. */
export function useIncidentListActions(org: Ref<string>) {
  const { t } = useI18nTyped();
  const store = useStore();
  const { confirm } = useConfirmDialog();
  const statusWrite = useMutation(() => updateIncidentStatusMutation(org.value));

  const write = async (
    incident: Incident,
    status: Status,
    from: Status,
    resolution?: IncidentResolution,
    writtenIn = org.value,
  ): Promise<boolean> => {
    try {
      const { ack, data } = await statusWrite.mutateAsync({
        id: incident.id,
        status,
        from,
        resolution,
        org: writtenIn,
      });
      const result = causeNotSavedToast(resolution, data, t) ??
        incidentStatusToast(
          status,
          ack,
          incident.title || incident.id,
          store.state.userInfo?.email,
          t,
        ) ?? { variant: "success" as const, message: t("alerts.incidents.statusUpdated") };
      // Somebody else's acknowledge is not this reader's to take back.
      const undoable = status === "acknowledged" && result.variant === "success";
      toast(
        undoable
          ? {
              ...result,
              action: {
                label: t("alerts.incidents.v8.list.undo"),
                dataTest: "incident-ack-undo-btn",
                handler: () => void write(incident, "open", "acknowledged", undefined, writtenIn),
              },
            }
          : result,
      );
      return true;
    } catch (error: unknown) {
      toast(
        incidentRefusalToast(error, status, t) ?? {
          variant: "error",
          message: t("alerts.incidents.statusUpdateFailed"),
        },
      );
      console.error("Failed to update incident status:", error);
      return false;
    }
  };

  const acknowledge = async (incident: Incident) => {
    const ok = await confirm({
      title: t("alerts.incidents.acknowledgeConfirmTitle"),
      message: t("alerts.incidents.acknowledgeConfirmMessage"),
      confirmLabel: t("alerts.incidents.acknowledgeConfirmLabel"),
      cancelLabel: t("alerts.incidents.acknowledgeConfirmCancelLabel"),
      persistent: false,
    });
    if (ok) await write(incident, "acknowledged", incident.status);
  };

  const reopen = async (incident: Incident) => {
    const ok = await confirm({
      title: t("alerts.incidents.reopenConfirmTitle"),
      message: t("alerts.incidents.reopenConfirmMessage"),
      confirmLabel: t("alerts.incidents.reopen"),
      cancelLabel: t("common.cancel"),
      persistent: false,
    });
    if (ok) await write(incident, "open", incident.status);
  };

  /** The incident the resolve dialog is open for. */
  const resolving = ref<Incident | null>(null);
  const submitting = ref(false);
  const askResolve = (incident: Incident) => (resolving.value = incident);
  const cancelResolve = () => {
    if (!submitting.value) resolving.value = null;
  };
  const submitResolve = async (resolution: IncidentResolution) => {
    const incident = resolving.value;
    if (!incident || submitting.value) return;
    submitting.value = true;
    try {
      // A refused resolve keeps the dialog open, so the cause is not typed again.
      if (await write(incident, "resolved", incident.status, resolution)) resolving.value = null;
    } finally {
      submitting.value = false;
    }
  };

  return {
    acknowledge,
    reopen,
    resolving,
    submitting,
    askResolve,
    cancelResolve,
    submitResolve,
  };
}
