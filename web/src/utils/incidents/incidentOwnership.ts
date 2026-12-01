import type { Incident, IncidentAckState, ProblemAckRequest } from "@/services/incidents";

export function needsOwnership(incident: Incident) {
  return (
    incident.status !== "resolved" &&
    incident.phase !== "merged_away" &&
    (incident.status !== "acknowledged" || !incident.assigned_to)
  );
}

export function ownershipSnapshot(incident: Incident): IncidentAckState {
  return {
    acked: incident.acknowledged_by ?? null,
    assigned_to: incident.assigned_to ?? null,
  };
}

export function ownershipBody(state: IncidentAckState, takeOver = false): ProblemAckRequest {
  return {
    assign_self: takeOver || !state.assigned_to,
    ...(takeOver ? { take_over: true } : {}),
    expected_holder: state.acked,
    expected_lead: state.assigned_to,
  };
}
