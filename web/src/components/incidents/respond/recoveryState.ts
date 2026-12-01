import type { IncidentDefaultRecoveryCondition, IncidentRecoveryCheck } from "@/services/incidents";
import { raw, type TranslateFn } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";

interface RecoveryStateTime {
  now: number;
  timezone: string;
  dueAt?: number | null;
  failedAt?: number;
  relapsedAt?: number;
}

export function latestRecoverySample(check: IncidentRecoveryCheck) {
  return check.recent_samples?.findLast((sample) => sample.generation === check.generation);
}

export function recoveryCheckState(check: IncidentRecoveryCheck) {
  if (check.state === "checking" || check.state === "soaking") {
    const verdict = latestRecoverySample(check)?.verdict;
    if (verdict === "no_data" || verdict === "error") return "no_data";
    if (verdict === "low_traffic") return "low_traffic";
  }
  return check.state;
}

export function recoveryMeasurement(value: number, unit = "") {
  const separator = unit && unit !== "%" ? " " : "";
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}${separator}${unit}`;
}

export function recoveryDirection(t: TranslateFn, breach: IncidentRecoveryCheck["comparator"]) {
  return t(breach === "lt" ? "alerts.incidents.recovery.over" : "alerts.incidents.recovery.under");
}

export function recoveryConditionText(t: TranslateFn, preview?: IncidentDefaultRecoveryCondition) {
  if (preview?.state !== "ready" || !preview.signal || preview.recover_threshold === undefined) {
    return t("alerts.incidents.recovery.noSignal");
  }
  return t("alerts.incidents.recovery.condition", {
    name: preview.signal.name ?? t(`alerts.incidents.recovery.source.${preview.signal.kind}`),
    comparator: recoveryDirection(t, preview.comparator),
    value: recoveryMeasurement(preview.recover_threshold, preview.unit),
  });
}

export function recoveryDuration(t: TranslateFn, seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!minutes) return t("alerts.incidents.recovery.seconds", { seconds });
  return remainder
    ? t("alerts.incidents.recovery.minutesSeconds", { minutes, seconds: remainder })
    : t("alerts.incidents.v2.minutes", { minutes });
}

export function recoveryStateLine(
  t: TranslateFn,
  check: IncidentRecoveryCheck,
  time: RecoveryStateTime,
) {
  const hidden = recoveryHiddenStreams(t, check);
  const status = hidden ?? recoveryStatusLine(t, check, time);
  const cadence = recoverySampleCadence(t, check);
  if (!cadence) return status;
  if (
    check.state === "held" &&
    !hidden &&
    (!check.attempt_id || (time.relapsedAt === undefined && time.failedAt === undefined))
  ) {
    return t("alerts.incidents.recovery.heldCadence", { cadence });
  }
  return raw(`${status} · ${cadence}`);
}

export function recoverySampleCadence(t: TranslateFn, check: IncidentRecoveryCheck) {
  const interval = check.sample_interval_secs;
  if (!interval) return undefined;
  const duration =
    interval % 60
      ? recoveryDuration(t, interval)
      : t("alerts.incidents.recovery.cadenceMinutes", { minutes: interval / 60 });
  return t(
    check.state === "held"
      ? "alerts.incidents.recovery.watchingCadence"
      : "alerts.incidents.recovery.checkingCadence",
    { duration },
  );
}

export function recoveryHiddenStreams(t: TranslateFn, check: IncidentRecoveryCheck) {
  const streams = check.denied_streams;
  if (streams?.length) {
    return t("alerts.incidents.v2.respond.hidden", { stream: streams.join(", ") });
  }
  return undefined;
}

function recoveryStatusLine(
  t: TranslateFn,
  check: IncidentRecoveryCheck,
  { now, timezone, dueAt, failedAt, relapsedAt }: RecoveryStateTime,
) {
  const time = (at: number) => respondTime(at, timezone);
  const state = recoveryCheckState(check);
  if (!check.attempt_id) return t(`alerts.incidents.recovery.hiddenState.${state}`);
  if (relapsedAt !== undefined) {
    return t("alerts.incidents.recovery.relapsed", { time: time(relapsedAt) });
  }
  if (failedAt !== undefined) {
    return t("alerts.incidents.recovery.failed", { time: time(failedAt) });
  }
  if (state === "no_data") return t("alerts.incidents.recovery.noData");
  if (state === "low_traffic") {
    const volume = latestRecoverySample(check)?.volume_pct;
    return typeof volume !== "number"
      ? t("alerts.incidents.recovery.lowTraffic")
      : t("alerts.incidents.recovery.lowVolume", { value: recoveryMeasurement(volume, "%") });
  }
  if (state === "checking") {
    const parts = [t("alerts.incidents.recovery.checking")];
    const { passes, pass_window_secs: window, expect_effect_secs: effect } = check;
    if (passes !== undefined && window !== undefined) {
      const recent = check.recent_samples?.filter(
        (sample) => sample.generation === check.generation,
      );
      const latest = recent?.at(-1);
      const previous = recent?.at(-2);
      const spacing = latest && previous ? (latest.ts - previous.ts) / 1_000_000 : 0;
      const interval = check.sample_interval_secs || (spacing > 0 ? spacing : 30);
      const total = Math.ceil(window / interval) + 1;
      const duration = recoveryDuration(t, window);
      parts.push(
        total >= passes
          ? t("alerts.incidents.recovery.samples", { passes, total, duration })
          : t("alerts.incidents.recovery.passWindow", { duration }),
      );
    }
    if (effect !== undefined) {
      parts.push(t("alerts.incidents.recovery.expect", { minutes: Math.ceil(effect / 60) }));
    }
    if (typeof dueAt === "number") {
      parts.push(
        t("alerts.incidents.recovery.deadline", {
          time: time(dueAt),
          minutes: remainingMinutes(dueAt, now),
        }),
      );
    }
    return raw(parts.join(" · "));
  }
  if (state === "soaking") {
    const { verified_at: verified, soak_until: ends } = check.timestamps;
    if (verified === null || ends === null) return t("alerts.incidents.recovery.verified");
    return t("alerts.incidents.recovery.soaking", {
      verified: time(verified),
      ends: time(ends),
      minutes: remainingMinutes(ends, now),
    });
  }
  if (state === "denied" || state === "unverified") {
    return t("alerts.incidents.recovery.incomplete");
  }
  return t(`alerts.incidents.recovery.hiddenState.${state}`);
}

function remainingMinutes(at: number, now: number) {
  return Math.max(0, Math.ceil((at / 1_000 - now) / 60_000));
}
