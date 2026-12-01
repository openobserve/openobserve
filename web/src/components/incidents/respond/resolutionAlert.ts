import type { IncidentWithAlerts, ResolutionCause } from "@/services/incidents";

export function falseAlarmCause(cause?: ResolutionCause) {
  return (
    cause === "noisy_threshold" ||
    cause === "data_or_ingestion_issue" ||
    cause === "expected_or_maintenance"
  );
}

export function noImpactResolutionCount(incident: IncidentWithAlerts, alertId?: string) {
  const ids = new Set(incident.alerts.map(({ id }) => id));
  return (
    incident.no_impact_resolutions
      ?.filter(({ alert_id }) => ids.has(alert_id) && (!alertId || alert_id === alertId))
      .reduce((total, { count }) => total + count, 0) || undefined
  );
}

export function incidentResolutionAlert(incident: IncidentWithAlerts) {
  const ids = new Set(
    incident.triggers
      .filter(({ alert_kind }) => !alert_kind || alert_kind === "internal")
      .map(({ alert_id }) => alert_id),
  );
  if (ids.size !== 1) return undefined;
  const alert = incident.alerts.find(({ id }) => id && ids.has(id));
  if (!alert?.id) return undefined;
  const folderId = typeof alert.folder_id === "string" ? alert.folder_id : undefined;
  return {
    alertId: alert.id,
    name: alert.name,
    folderId,
    route: {
      name: "alertDetail",
      params: { alert_id: alert.id },
      query: {
        org_identifier: incident.org_id,
        folder: folderId,
      },
    },
  };
}
