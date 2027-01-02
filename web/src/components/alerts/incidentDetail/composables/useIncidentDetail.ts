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

import { ref, watch, type Ref } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { useStore } from "vuex";
import incidentsService, {
  type Incident,
  type IncidentAlert,
  type IncidentAlertDefinition,
  type IncidentResolution,
  type IncidentWithAlerts,
} from "@/services/incidents";
import {
  assignIncidentMutation,
  updateIncidentMutation,
  updateIncidentStatusMutation,
} from "@/services/incidents.queries";
import serviceStreamsApi, { type FieldAlias } from "@/services/service_streams";
import type { ToastAction } from "@/lib/feedback/Toast/OToast.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  causeNotSavedToast,
  incidentRefusalToast,
  incidentStatusToast,
} from "@/utils/alerts/ackState";
import { licenseDeniedFeatures } from "@/utils/featureGate";
import { apiErrorMessage, apiErrorStatus } from "@/utils/oncall";

/** Why no incident shows: it does not exist, the user may not read it, or the read failed. */
export type IncidentLoadError = "not-found" | "no-access" | "error";

const loadErrorOf = (error: unknown): IncidentLoadError => {
  switch (apiErrorStatus(error)) {
    case 404:
      return "not-found";
    case 401:
    case 403:
      return "no-access";
    default:
      return "error";
  }
};

/** One incident with its firings and alerts, and every write the page can make on it. */
export function useIncidentDetail(org: Ref<string>, id: Ref<string>) {
  const { t } = useI18nTyped();
  const store = useStore();
  const statusWrite = useMutation(() => updateIncidentStatusMutation(org.value));
  const fieldWrite = useMutation(() => updateIncidentMutation(org.value));
  const ownerWrite = useMutation(() => assignIncidentMutation(org.value));

  const incident = ref<IncidentWithAlerts | null>(null);
  const triggers = ref<IncidentAlert[]>([]);
  /** Alert definitions; a composite has no row among `alerts`, so it is added from its own list. */
  const alerts = ref<IncidentAlertDefinition[]>([]);
  const semanticGroups = ref<FieldAlias[]>([]);
  const loading = ref(false);
  const loadError = ref<IncidentLoadError | null>(null);
  const licenseDenied = ref<string[] | null>(null);
  const updating = ref(false);
  /** Goes up with every saved write, for the views that list what happened. */
  const revision = ref(0);

  // Only the newest load may write: the answer for an earlier incident or org can arrive last.
  let generation = 0;

  const loadSemanticGroups = async (orgId: string): Promise<FieldAlias[]> => {
    try {
      return (await serviceStreamsApi.getSemanticGroups(orgId)).data ?? [];
    } catch (error) {
      console.warn("Failed to load semantic groups:", error);
      return [];
    }
  };

  const clear = () => {
    incident.value = null;
    triggers.value = [];
    alerts.value = [];
  };

  const load = async () => {
    const current = ++generation;
    const orgId = org.value;
    const incidentId = id.value;
    loadError.value = null;
    licenseDenied.value = null;
    if (!orgId || !incidentId) {
      loading.value = false;
      return;
    }
    // A reload keeps the incident on screen; only the first read shows the spinner.
    loading.value = !incident.value;
    try {
      const { data } = await incidentsService.get(orgId, incidentId);
      if (current !== generation) return;
      incident.value = data;
      triggers.value = data.triggers ?? [];
      alerts.value = [...(data.alerts ?? []), ...(data.composite_alerts ?? [])];
      const groups = await loadSemanticGroups(orgId);
      if (current === generation) semanticGroups.value = groups;
    } catch (error) {
      if (current !== generation) return;
      console.error("Failed to load incident details:", error);
      if (incident.value) {
        toast({
          variant: "error",
          message: t("toastMessages.alerts.failedToLoadIncidentDetails"),
        });
        return;
      }
      licenseDenied.value = licenseDeniedFeatures(error);
      loadError.value = loadErrorOf(error);
    } finally {
      if (current === generation) loading.value = false;
    }
  };

  /** Reads the incident again without a spinner or a toast, so what others did shows. */
  const refresh = async () => {
    const shown = incident.value;
    if (!shown || loading.value || updating.value) return;
    const before = [generation, revision.value];
    try {
      const { data } = await incidentsService.get(org.value, shown.id);
      // The page moved on or saved something meanwhile, so this answer is already old.
      if (updating.value || generation !== before[0] || revision.value !== before[1]) return;
      // The analysis's own stream can be ahead of this read.
      const streamed = shown.rca;
      const rca =
        streamed && (data.rca?.updated_at ?? 0) < streamed.updated_at ? streamed : data.rca;
      // In place: a write still in flight holds this same object. The server leaves empty fields out.
      for (const key of Object.keys(shown) as (keyof IncidentWithAlerts)[])
        if (!(key in data)) delete shown[key];
      Object.assign(shown, data, { rca: rca ?? null });
      triggers.value = data.triggers ?? [];
      alerts.value = [...(data.alerts ?? []), ...(data.composite_alerts ?? [])];
    } catch (error) {
      console.warn("Failed to refresh the incident:", error);
    }
  };

  watch(
    [org, id],
    () => {
      clear();
      void load();
    },
    { immediate: true },
  );

  /** A write answers with the whole incident, so what others changed meanwhile shows too. */
  const adopt = (shown: IncidentWithAlerts, updated: Incident) => {
    shown.status = updated.status ?? shown.status;
    shown.severity = updated.severity ?? shown.severity;
    // The server leaves an empty field out, so a missing one is cleared.
    shown.assigned_to = updated.assigned_to;
    shown.acknowledged_by = updated.acknowledged_by;
    shown.acknowledged_at = updated.acknowledged_at;
    shown.resolved_at = updated.resolved_at ?? undefined;
    shown.resolved_by = updated.resolved_by;
    shown.resolve_cause = updated.resolve_cause;
    shown.resolve_note = updated.resolve_note;
    shown.updated_at = updated.updated_at || Date.now() * 1000;
  };

  const saved = () => {
    revision.value++;
    // The list repaints from this flag when the user goes back to it.
    void store.dispatch("incidents/setShouldRefresh", true);
  };

  const failed = (error: unknown, fallback: Parameters<typeof t>[0]) => {
    console.error("Failed to update the incident:", error);
    const message = apiErrorMessage(error);
    toast({ variant: "error", message: message ? raw(message) : t(fallback) });
  };

  const setStatus = async (
    to: Incident["status"],
    resolution?: IncidentResolution,
    /** `action` goes on the success toast, when the write changed something. */
    options?: { action?: ToastAction },
  ): Promise<boolean> => {
    const shown = incident.value;
    if (!shown) return false;
    updating.value = true;
    try {
      const response = await statusWrite.mutateAsync({
        id: shown.id,
        status: to,
        from: shown.status,
        ...(resolution && { resolution }),
      });
      if (response.data) adopt(shown, response.data);
      // The write stood but its read-back failed: read the incident again.
      else void load();
      const message = causeNotSavedToast(resolution, response.data, t) ??
        incidentStatusToast(
          to,
          response.ack,
          shown.title || shown.id,
          store.state.userInfo?.email,
          t,
        ) ?? { variant: "success" as const, message: t("alerts.incidents.statusUpdated") };
      const action = response.ack?.changed === false ? undefined : options?.action;
      toast(action ? { ...message, action } : message);
      saved();
      return true;
    } catch (error) {
      console.error("Failed to update the incident's status:", error);
      toast(
        incidentRefusalToast(error, to, t) ?? {
          variant: "error",
          message: t("alerts.incidents.statusUpdateFailed"),
        },
      );
      return false;
    } finally {
      updating.value = false;
    }
  };

  /** Null when it was not saved; `analysisInFlight` is null when the server did not say. */
  const setSeverity = async (
    severity: Incident["severity"],
  ): Promise<{ analysisInFlight: boolean | null } | null> => {
    const shown = incident.value;
    if (!shown || updating.value) return null;
    updating.value = true;
    try {
      const { data } = await fieldWrite.mutateAsync({ id: shown.id, updates: { severity } });
      adopt(shown, data);
      toast({
        variant: "success",
        message: t("toastMessages.alerts.incidentSeverityUpdatedTo", { severity: data.severity }),
      });
      saved();
      return { analysisInFlight: "analysis_in_flight" in data ? data.analysis_in_flight : null };
    } catch (error) {
      failed(error, "alerts.incidents.severityUpdateFailed");
      return null;
    } finally {
      updating.value = false;
    }
  };

  const setTitle = async (value: string): Promise<boolean> => {
    const shown = incident.value;
    const title = value.trim();
    if (!shown || !title || title === shown.title) return false;
    try {
      const { data } = await fieldWrite.mutateAsync({ id: shown.id, updates: { title } });
      adopt(shown, data);
      shown.title = data.title;
      toast({ variant: "success", message: t("alerts.incidents.incidentTitleUpdatedSuccess") });
      saved();
      return true;
    } catch (error) {
      failed(error, "alerts.incidents.titleUpdateFailed");
      return false;
    }
  };

  /** Makes `email` the owner; an empty email leaves the incident without one. */
  const setOwner = async (email: string): Promise<boolean> => {
    const shown = incident.value;
    if (!shown) return false;
    updating.value = true;
    try {
      const { data } = await ownerWrite.mutateAsync({ id: shown.id, email });
      adopt(shown, data);
      toast({
        variant: "success",
        message: email
          ? t("alerts.incidents.v8.header.ownerAssigned", { owner: email })
          : t("alerts.incidents.v8.header.ownerRemoved"),
      });
      saved();
      return true;
    } catch (error) {
      failed(error, "alerts.incidents.v8.header.ownerUpdateFailed");
      return false;
    } finally {
      updating.value = false;
    }
  };

  return {
    incident,
    triggers,
    alerts,
    semanticGroups,
    loading,
    loadError,
    licenseDenied,
    updating,
    revision,
    setStatus,
    setSeverity,
    setTitle,
    setOwner,
    reload: load,
    refresh,
  };
}
