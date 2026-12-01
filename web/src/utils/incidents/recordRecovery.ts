import { isAxiosError } from "axios";
import type {
  ChangeRow,
  Incident,
  IncidentAckState,
  IncidentCurrentAttempt,
  IncidentEvent,
  IncidentRecoveryCheck,
  IncidentWatchBudget,
} from "@/services/incidents";
import type { TranslateFn } from "@/types/i18n";
import type { NextActionOption, RollbackOptionTarget } from "./nextActions";
import { eventText } from "./respondAdapter";
import type { RecoveryState } from "./respondRules.types";

export function mitigationConflict(error: unknown) {
  if (!isAxiosError(error) || error.response?.status !== 409) return;
  const body: unknown = error.response.data;
  if (!body || typeof body !== "object") return;
  if ("attempt_id" in body && (body.attempt_id === null || typeof body.attempt_id === "string")) {
    return { kind: "attempt", attempt: body as IncidentCurrentAttempt } as const;
  }
  if ("current_change" in body) {
    return { kind: "change", change: body.current_change as ChangeRow | null } as const;
  }
  if ("acked" in body && "assigned_to" in body) {
    return { kind: "ownership", state: body as IncidentAckState } as const;
  }
  return undefined;
}

export function revivalWatchBudget(error: unknown): IncidentWatchBudget | undefined {
  if (!isAxiosError(error) || error.response?.status !== 409) return;
  const body: unknown = error.response.data;
  if (!body || typeof body !== "object") return;
  const budget = readWatchBudget(body);
  if (
    budget.watch_cap !== undefined ||
    budget.watch_limit !== undefined ||
    ("message" in body &&
      body.message === "Recovery check capacity is unavailable for the superseded attempt")
  ) {
    return budget;
  }
  return undefined;
}

export function readWatchBudget(data: object): IncidentWatchBudget {
  const cap = "watch_cap" in data ? data.watch_cap : undefined;
  const limit = "watch_limit" in data ? data.watch_limit : undefined;
  return {
    watch_cap: typeof cap === "number" ? cap : undefined,
    watch_limit: limit === "attempt" || limit === "org" ? limit : undefined,
  };
}

export function watchBudgetLabel(t: TranslateFn, { watch_cap, watch_limit }: IncidentWatchBudget) {
  if (watch_limit === "attempt") {
    return watch_cap === undefined
      ? t("alerts.incidents.recovery.watchLimitAttempt")
      : t("alerts.incidents.recovery.watchLimitAttemptCap", { cap: watch_cap });
  }
  return watch_cap === undefined
    ? t("alerts.incidents.recovery.watchLimitOrg")
    : t("alerts.incidents.recovery.watchLimitOrgCap", { cap: watch_cap });
}

export function retractEligible(
  incident: Incident,
  checks: readonly IncidentRecoveryCheck[] | undefined,
  events: readonly IncidentEvent[] | undefined,
  viewer?: string,
  admin = false,
) {
  const attempt = incident.fix_attempt_id;
  if (
    incident.phase !== "open" ||
    incident.security_case ||
    !attempt ||
    incident.not_recovering_at != null ||
    !events ||
    !checks ||
    !(admin || (viewer && [incident.assigned_to, incident.fix_applied_by].includes(viewer)))
  )
    return false;
  const applied = events.find(
    (event) => event.type === "FixApplied" && eventText(event, "attempt_id") === attempt,
  );
  const observed = events.some(
    (event) => event.type === "RollbackObserved" && eventText(event, "attempt_id") === attempt,
  );
  return Boolean(
    applied &&
    !eventText(applied, "observed_ref") &&
    !observed &&
    !events.some(
      (event) => event.type === "RecoveryVerified" && event.timestamp >= applied.timestamp,
    ) &&
    !checks.some(
      (check) =>
        (check.attempt_id === attempt ||
          (!check.attempt_id && check.timestamps.trigger_at === incident.fix_applied_at)) &&
        check.timestamps.verified_at != null,
    ),
  );
}

export function currentRecoveryChecks(
  incident: Incident | undefined,
  checks: readonly IncidentRecoveryCheck[],
  relapsedAt?: number,
) {
  const triggerAt =
    incident?.fix_applied_at ??
    checks.find((check) => check.attempt_id && check.attempt_id === incident?.fix_attempt_id)
      ?.timestamps.trigger_at;
  return checks.filter((check) => {
    if (check.state === "superseded") return false;
    if (incident?.fix_attempt_id) {
      if (check.attempt_id) return check.attempt_id === incident.fix_attempt_id;
      return (
        check.timestamps.trigger_at === triggerAt ||
        (incident.mitigated_at != null && check.timestamps.verified_at === incident.mitigated_at)
      );
    }
    return (
      relapsedAt !== undefined &&
      check.timestamps.trigger_at <= relapsedAt &&
      check.timestamps.updated_at >= relapsedAt
    );
  });
}

export function recoveryStatusState(checks: readonly IncidentRecoveryCheck[]): RecoveryState {
  if (checks.some((check) => ["unverified", "denied"].includes(check.state))) return "incomplete";
  if (
    checks.length > 0 &&
    checks.every((check) => check.state === "cancelled") &&
    checks.some((check) => check.timestamps.verified_at != null)
  )
    return "incomplete";
  if (checks.some((check) => check.state === "expired")) return "expired";
  const latest = checks
    .filter((check) => check.state === "checking" || check.state === "soaking")
    .map(
      (check) =>
        check.recent_samples?.findLast((sample) => sample.generation === check.generation)?.verdict,
    );
  if (latest.includes("no_data") || latest.includes("error")) return "nodata";
  if (latest.includes("low_traffic")) return "low";
  if (checks.some((check) => check.state === "soaking")) return "verified";
  if (checks.some((check) => check.state === "held")) return "held";
  return checks.some((check) => check.state === "checking") ? "checking" : "none";
}

export type MitigationKind = "rollback" | "failover" | "restart" | "scale_up" | "fix";

export function mitigationKind(kind?: string): MitigationKind {
  switch (kind) {
    case "rollback":
    case "failover":
    case "restart":
    case "scale_up":
      return kind;
    case "scale":
      return "scale_up";
    default:
      return "fix";
  }
}

export function canEditRecoveryCheck(check: IncidentRecoveryCheck) {
  return Boolean(check.attempt_id && ["checking", "soaking", "held"].includes(check.state));
}

// Match only keys an older observed confirmation could have recorded.
export function legacyObservedRolloutKey(target: RollbackOptionTarget) {
  const key = `deploy:${target.service}:${target.ref}`;
  return !target.service.includes(":") && [...key].length <= 64 ? key : undefined;
}

export function mitigationOptionKey(option: NextActionOption) {
  const target = option.rollbackTarget;
  return target ? rollbackOptionKey(target) : option.key;
}

function rollbackOptionKey(target: RollbackOptionTarget) {
  return `deploy-scope:${rollbackIdentity(target)}`;
}

function rollbackIdentity(target: RollbackOptionTarget) {
  return JSON.stringify([target.service, target.ref, target.env ?? null, target.region ?? null]);
}

function hashedOptionKey(identity: string) {
  let hash = 0xcbf29ce484222325n;
  for (const char of identity) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0) ?? 0)) * 0x100000001b3n);
  }
  return `option:${hash.toString(16)}`;
}

function legacyHashedOptionKey(option: NextActionOption) {
  const target = option.rollbackTarget;
  if (!target) return hashedOptionKey(option.key);
  if ([...rollbackOptionKey(target)].length > 64) {
    return hashedOptionKey(rollbackIdentity(target));
  }
  return undefined;
}

export function appliedMitigationOption(options: readonly NextActionOption[], key?: string) {
  if (!key) return;
  const exact = options.find((option) => mitigationOptionKey(option) === key);
  if (exact) return exact;
  const legacy = options.filter(
    (option) =>
      legacyHashedOptionKey(option) === key ||
      (option.rollbackTarget && legacyObservedRolloutKey(option.rollbackTarget) === key),
  );
  return legacy.length === 1 ? legacy[0] : undefined;
}

export function activeFixClaims(
  events: readonly IncidentEvent[],
  option: NextActionOption,
  nowUs: number,
  legacyRecordKey?: string,
) {
  const optionKey = mitigationOptionKey(option);
  const hashedKey = legacyHashedOptionKey(option);
  const claims = new Map<string, { actor: string; at: number }>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    const key = eventText(event, "option_key");
    const matched = key !== undefined && (key === optionKey || key === hashedKey);
    if (event.type === "FixApplied" && (matched || (key && key === legacyRecordKey))) break;
    if (!matched) continue;
    if (event.type !== "FixClaimed") continue;
    const actor = eventText(event, "actor");
    const expires = event.data?.expires_at;
    if (actor && typeof expires === "number" && expires > nowUs && !claims.has(actor)) {
      claims.set(actor, { actor, at: event.timestamp });
    }
  }
  return [...claims.values()];
}
