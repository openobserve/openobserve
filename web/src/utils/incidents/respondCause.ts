import type {
  RcaBand,
  RcaEvidenceEntry,
  RcaOpenQuestion,
  RcaRunFeedback,
  RcaRunSummary,
  RcaSummary,
  RcaSummaryHypothesis,
} from "@/services/incidents";
import { respondMessage } from "./respondRules";

export type CauseState =
  | "gathering"
  | "theory"
  | "needs_input"
  | "verdict"
  | "inconclusive"
  | "blocked"
  | "busy"
  | "wrong"
  | "failed"
  | "off";

export interface RespondCauseCard {
  state: CauseState;
  run?: RcaSummary | null;
  summary?: RcaRunSummary | null;
  wrong?: RcaRunFeedback;
  offReason?: string | null;
  question?: RcaOpenQuestion | null;
  canSteer?: boolean;
  resumeRunId?: string | null;
  loading?: boolean;
  error?: boolean;
}

export function causeState(input: {
  run?: RcaSummary | null;
  summary?: RcaRunSummary | null;
  wrong?: RcaRunFeedback;
  offReason?: string | null;
}): CauseState {
  const { run, summary, wrong, offReason } = input;
  if (!run) return offReason === "turn_limit" ? "busy" : "off";
  if (run.current_run?.error?.code === "turn_limit") return "busy";
  if (run.state === "waiting_input") return "needs_input";
  if (run.state === "running") return summary?.card.leading ? "theory" : "gathering";
  if (run.state === "failed" || run.state === "cancelled") return "failed";
  if (wrong) return "wrong";
  const outcome = summary?.card.outcome ?? run.outcome;
  if (outcome === "blocked") return "blocked";
  if (!outcome || outcome === "inconclusive") return "inconclusive";
  return "verdict";
}

export function causeLabel(state: CauseState, band?: RcaBand | null) {
  return state === "verdict" && band
    ? respondMessage("cause.verdict", { params: { band: respondMessage(`cause.band.${band}`) } })
    : respondMessage(`cause.state.${state}`);
}

export function causeCapabilityKey(capability: string) {
  switch (capability) {
    case "service_versions":
      return "alerts.incidents.v2.respond.cause.capability.serviceVersions";
    case "service_streams":
      return "alerts.incidents.v2.respond.cause.capability.serviceStreams";
    case "incident_events":
      return "alerts.incidents.v2.respond.cause.capability.incidentEvents";
    case "service_graph_edge_trend":
      return "alerts.incidents.v2.respond.cause.capability.serviceGraphEdgeTrend";
    default:
      return undefined;
  }
}

export function strongestDoubt(
  lead: RcaSummaryHypothesis | undefined,
  evidence: readonly RcaEvidenceEntry[],
) {
  const failed = lead?.checks?.find((check) => check.result === "fail");
  if (failed)
    return respondMessage("cause.failedCheck", {
      params: { check: respondMessage(`cause.checks.${failed.check}`) },
    });
  const contradiction = evidence
    .flatMap((entry) => entry.citations)
    .find((item) => item.hypothesis_id === lead?.id && item.polarity === "contradicts");
  if (contradiction)
    return respondMessage("summary.value", { params: { value: contradiction.observation } });
  const unchecked = lead?.checks?.find((check) => check.result === "unchecked");
  if (unchecked)
    return respondMessage("cause.unchecked", {
      params: { check: respondMessage(`cause.checks.${unchecked.check}`) },
    });
  return respondMessage("cause.none");
}

function hasNextPage(cursor: unknown): boolean {
  if (cursor == null) return false;
  if (typeof cursor === "string" || Array.isArray(cursor)) return cursor.length > 0;
  if (typeof cursor === "object") return Object.keys(cursor).length > 0;
  return true;
}

export function completeRuleOut(
  hypothesis: RcaSummaryHypothesis,
  evidence: readonly RcaEvidenceEntry[],
) {
  return evidence.some(({ number, coverage, citations }) => {
    if (
      !hypothesis.evidence_numbers.includes(number) ||
      !coverage ||
      coverage.is_partial ||
      coverage.has_more ||
      coverage.insufficient ||
      hasNextPage(coverage.next_after) ||
      (coverage.page_offset ?? 0) !== 0 ||
      !citations.some(
        (citation) => citation.hypothesis_id === hypothesis.id && citation.polarity === "rules_out",
      )
    )
      return false;
    const requested = coverage.requested_window;
    const effective = coverage.effective_window;
    if (!requested) return coverage.is_partial === false;
    return (
      effective !== undefined &&
      (requested.start_us === undefined || effective.start <= requested.start_us) &&
      (requested.end_us === undefined || effective.end >= requested.end_us)
    );
  });
}
