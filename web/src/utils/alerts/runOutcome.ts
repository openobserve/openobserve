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

/**
 * Alert run-outcome classification — the single source of truth for the
 * frontend.
 *
 * The backend writes `RunOutcome` (see Part III of alerts.md):
 *   firing | normal | succeeded | error | notify_failed | skipped
 *
 * History rows written before that rename carry the legacy vocabulary
 * (`completed`, `condition_not_satisfied`, `failed`) and are still in the
 * triggers stream until they age out of its retention window, so both are
 * handled here. The legacy entries can be deleted once that window has passed.
 *
 * This previously lived duplicated across AlertHistoryTimeline, AlertHistoryDrawer
 * and OverviewTab, which is how the three ended up disagreeing about `completed`.
 */

/**
 * Coarse bucket used for colouring and counting.
 *
 * `error` is its own bucket, not a flavour of "other", because it is a
 * first-class backend outcome (`RunOutcome::Error`): the evaluation ran and
 * failed. It is neither a firing (the alert did not trigger) nor healthy.
 *
 * `pending` is likewise its own bucket, not "other": it's a first-class
 * outcome (`RunOutcome::Pending`) meaning the condition matched but hasn't
 * held for the alert's configured pending period yet — distinct from both a
 * confirmed firing and a skipped/unknown row.
 */
export type OutcomeBucket = "firing" | "ok" | "error" | "pending" | "other";

const normalize = (s: unknown): string =>
  String(s ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s._-]+/g, "");

/**
 * Outcomes meaning "the alert triggered".
 *
 * `notify_failed` counts: the condition matched and only delivery failed.
 * Excluding it would undercount firings every time a destination is down.
 * `completed` is the legacy spelling of `firing` for condition-bearing modules.
 */
const FIRING = new Set(["firing", "anomaly", "notifyfailed", "completed"]);

/** Outcomes meaning "evaluated, nothing to alert on". */
const OK = new Set(["normal", "succeeded", "ok", "success", "conditionnotsatisfied"]);

/**
 * Outcomes meaning "the evaluation itself failed" — `RunOutcome::Error`.
 * `failed` is the legacy spelling.
 *
 * Note this is NOT `notify_failed`, which is a firing state: there the
 * condition matched and only delivery failed.
 */
const ERROR = new Set(["error", "failed"]);

/** The condition matched but hasn't held for the pending period yet — not a
 *  confirmed firing, not healthy. */
const PENDING = new Set(["pending"]);

export function isFiringOutcome(status: unknown): boolean {
  return FIRING.has(normalize(status));
}

export function isOkOutcome(status: unknown): boolean {
  return OK.has(normalize(status));
}

export function isErrorOutcome(status: unknown): boolean {
  return ERROR.has(normalize(status));
}

export function isNotifyFailedOutcome(status: unknown): boolean {
  return normalize(status) === "notifyfailed";
}

export function isPendingOutcome(status: unknown): boolean {
  return PENDING.has(normalize(status));
}

export function outcomeBucket(status: unknown): OutcomeBucket {
  if (isFiringOutcome(status)) return "firing";
  if (isOkOutcome(status)) return "ok";
  if (isErrorOutcome(status)) return "error";
  if (isPendingOutcome(status)) return "pending";
  return "other";
}

/**
 * Human label for a raw outcome value. Every label is caller-supplied so callers
 * can localise or use domain wording; the English defaults cover non-i18n callers.
 */
export function outcomeLabel(
  status: unknown,
  firingLabel = "Firing",
  okLabel = "Ok",
  errorLabel = "Error",
  skippedLabel = "Skipped",
  unknownLabel = "Unknown",
  pendingLabel = "Pending",
): string {
  const v = normalize(status);
  if (FIRING.has(v)) return firingLabel;
  if (OK.has(v)) return okLabel;
  if (ERROR.has(v)) return errorLabel;
  if (PENDING.has(v)) return pendingLabel;
  if (v === "skipped") return skippedLabel;
  return String(status ?? "").replace(/_/g, " ") || unknownLabel;
}

/**
 * Whether a run-outcome badge should be shown for an alert at all.
 *
 * A disabled alert keeps whatever outcome it last recorded, so rendering it
 * would show "Firing" forever on an alert that is not even running. See the
 * semantics table in Part IV of alerts.md.
 */
export function shouldShowRunOutcome(
  enabled: boolean | undefined,
  lastOutcome: string | null | undefined,
): boolean {
  return Boolean(enabled) && Boolean(lastOutcome);
}

/** Two decimals, or three significant digits below 1, so a small ratio does not read as 0. */
const shortNumber = (n: number): number =>
  Number(Math.abs(n) >= 1 ? n.toFixed(2) : n.toPrecision(3));

/**
 * T-10 condition summary for a history row: `"112 >= 100"`.
 *
 * Normal rows carry no matched threshold (only the observed value), so they
 * render `"112"` alone; rows written before the value-context fields existed
 * render `"—"`. Zero-safe: an actual value of 0 is a real observation.
 */
export function conditionSummary(row: {
  actual_value?: unknown;
  rule_value?: string;
  threshold_value?: unknown;
  threshold_operator?: unknown;
  value_is_lower_bound?: unknown;
}): string {
  const fmt = (v: unknown): string => {
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : String(v);
  };
  if (row.rule_value !== undefined && row.rule_value !== null) {
    const sample = parseFloat(row.rule_value);
    // NaN and the infinities are kept as PromQL writes them.
    return Number.isFinite(sample) ? String(shortNumber(sample)) : row.rule_value;
  }
  if (row.actual_value === undefined || row.actual_value === null) return "—";
  // §7.5: a legacy capped count fetch records min(true_count, fetch_size) —
  // the backend flags it and the value renders as a lower bound, not exact.
  const prefix = row.value_is_lower_bound === true ? "≥" : "";
  const actual = Number(row.actual_value);
  const short = shortNumber(actual);
  const limit = Number(row.threshold_value);
  // 85.001 must not read as "85 > 85", nor 85.004 as "85 > 85.001".
  const misleads = Math.sign(short - limit) !== Math.sign(actual - limit) && !Number.isNaN(limit);
  const shown = Number.isFinite(actual) && !misleads ? short : row.actual_value;
  const parts = [prefix + fmt(shown)];
  if (row.threshold_value !== undefined && row.threshold_value !== null && row.threshold_operator) {
    parts.push(String(row.threshold_operator), fmt(row.threshold_value));
  }
  return parts.join(" ");
}
