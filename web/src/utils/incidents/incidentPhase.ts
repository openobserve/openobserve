import type { Incident } from "@/services/incidents";
import type { RespondStatusLine } from "./respondRules.types";
import { currentFailure } from "./respondRules";

export function incidentPhase(incident?: Incident | null, status?: RespondStatusLine["kind"]) {
  if (!incident) return "open";
  if (status === "relapse") return incident.fix_attempt_id ? "fixApplied" : "open";
  if (incident.phase !== "open") return incident.phase;
  if (typeof incident.mitigated_at === "number") return "open";
  if (
    status === "notRecovering" ||
    currentFailure({
      phase: incident.phase,
      fixApplied: incident.fix_attempt_id,
      mitigatedAt: incident.mitigated_at,
      notRecoveringAt: incident.not_recovering_at,
    }) !== undefined
  )
    return "notRecovering";
  if (incident.fix_attempt_id) return "fixApplied";
  return "open";
}
