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

import { useMutation } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { Incident, IncidentResolution } from "@/services/incidents";
import { updateIncidentStatusMutation } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";
import { incidentRefusalToast, incidentStatusToast, notAckedToast } from "@/utils/alerts/ackState";
import type { IncidentAnalysisState } from "./useIncidentAnalysis";
import type { useIncidentDetail } from "./useIncidentDetail";
import type { IncidentOnCallView } from "./useIncidentOnCall";

export interface IncidentActionsInput {
  detail: ReturnType<typeof useIncidentDetail>;
  onCall: IncidentOnCallView;
  analysis: IncidentAnalysisState;
}

/** The header's actions: what each one asks first, writes, and refreshes after. */
export function useIncidentActions({ detail, onCall, analysis }: IncidentActionsInput) {
  const { t } = useI18nTyped();
  const store = useStore();
  const { confirm } = useConfirmDialog();
  const org = useOrgId();

  const changeStatus: typeof detail.setStatus = async (to, resolution, options) => {
    if (!(await detail.setStatus(to, resolution, options))) return false;
    // The one ack stopped or restarted the incident's pages.
    void onCall.reload();
    // Reopening may start an automatic run.
    if (to === "open") await analysis.rca.reload();
    return true;
  };

  /** The toast outlives the page's incident, so an undo after leaving writes to the first one. */
  const undoElsewhere = useMutation(() => updateIncidentStatusMutation(org.value));
  const undoAcknowledge = async (id: string, title: string, ackedIn: string) => {
    const shown = detail.incident.value;
    if (shown?.id === id && org.value === ackedIn) {
      if (shown.status === "acknowledged") await changeStatus("open");
      else toast(notAckedToast(title, t));
      return;
    }
    try {
      const { ack } = await undoElsewhere.mutateAsync({
        id,
        status: "open",
        from: "acknowledged",
        org: ackedIn,
      });
      const me = store.state.userInfo?.email;
      toast(
        incidentStatusToast("open", ack, title, me, t) ?? {
          variant: "success",
          message: t("alerts.incidents.statusUpdated"),
        },
      );
    } catch (error) {
      console.error("Failed to undo the acknowledge:", error);
      toast(
        incidentRefusalToast(error, "open", t) ?? {
          variant: "error",
          message: t("alerts.incidents.statusUpdateFailed"),
        },
      );
    }
  };

  /** Asks nothing: the toast's undo takes it back. */
  const acknowledgeIncident = async () => {
    const shown = detail.incident.value;
    if (!shown || detail.updating.value) return;
    const { id } = shown;
    const title = shown.title || id;
    const ackedIn = org.value;
    await changeStatus("acknowledged", undefined, {
      action: {
        label: t("alerts.rowAction.undo"),
        dataTest: "incident-acknowledge-undo",
        handler: () => void undoAcknowledge(id, title, ackedIn),
      },
    });
  };

  /** Asks nothing: the resolution comes from a dialog that already did. */
  const resolveIncident = (resolution: IncidentResolution) => changeStatus("resolved", resolution);

  /** Also the unacknowledge: `setStatus` sends an acknowledged incident through the one ack. */
  const reopenIncident = async () => {
    const unacknowledge = detail.incident.value?.status === "acknowledged";
    const ok = await confirm({
      title: unacknowledge
        ? t("alerts.incidents.v8.header.unacknowledgeTitle")
        : t("alerts.incidents.reopenConfirmTitle"),
      message: unacknowledge
        ? t("alerts.incidents.v8.header.unacknowledgeMessage")
        : t("alerts.incidents.reopenConfirmMessage"),
      confirmLabel: unacknowledge ? t("alerts.ack.unacknowledge") : t("alerts.incidents.reopen"),
      cancelLabel: t("common.cancel"),
      persistent: false,
    });
    if (ok) await changeStatus("open");
  };

  const offerReanalysis = async () => {
    const cost = analysis.creditCosts?.incident_reanalysis;
    const ok = await confirm({
      title: t("alerts.incidents.rerunAnalysisTitle"),
      message: cost
        ? t("alerts.incidents.rerunAnalysisMessageWithCost", { cost }, cost)
        : t("alerts.incidents.rerunAnalysisMessage"),
      confirmLabel: t("alerts.incidents.rerunAnalysisConfirmLabel"),
      cancelLabel: t("alerts.incidents.rerunAnalysisCancelLabel"),
      persistent: false,
    });
    if (ok) await analysis.rca.trigger();
  };

  /** A new severity can change the analysis, so it offers to run it again. */
  const updateSeverity = async (severity: Incident["severity"]) => {
    const saved = await detail.setSeverity(severity);
    if (!saved || saved.analysisInFlight === null) return;
    if (saved.analysisInFlight) {
      toast({
        variant: "info",
        message: t("toastMessages.alerts.aiAnalysisIsAlreadyRunningFor"),
      });
      await analysis.rca.reload();
    } else if (store.state.zoConfig?.incidents_rca_enabled === true) {
      await offerReanalysis();
    }
  };

  return {
    acknowledgeIncident,
    resolveIncident,
    reopenIncident,
    updateSeverity,
  };
}
