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

import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import type {
  Incident,
  IncidentAlert,
  IncidentAlertDefinition,
  IncidentTopology,
} from "@/services/incidents";
import type { UnfoldHistogram, UnfoldTone } from "@/components/autoobserve/unfold.types";
import { formatTimestampInTimezone } from "@/utils/date";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";
import { resolveBrowserTimezone } from "@/utils/timezone";
import { getCronIntervalInMinutes } from "@/utils/queryUtils";
import { isErrorOutcome } from "@/utils/alerts/runOutcome";
import { isFiringNow } from "@/utils/alerts/firingAlerts";

const MINUTE_US = 60_000_000;
const LIVE_CHECKS = 2;
const HISTOGRAM_BUCKETS = 192;
const HISTOGRAM_BUCKET_SIZES: { minutes: number; label: I18nKey }[] = [
  { minutes: 15, label: "alerts.incidents.unfold.bucket.minutes15" },
  { minutes: 30, label: "alerts.incidents.unfold.bucket.minutes30" },
  { minutes: 60, label: "alerts.incidents.unfold.bucket.hour" },
  { minutes: 180, label: "alerts.incidents.unfold.bucket.hours3" },
  { minutes: 360, label: "alerts.incidents.unfold.bucket.hours6" },
  { minutes: 24 * 60, label: "alerts.incidents.unfold.bucket.day" },
];

export interface IncidentUnfoldInput {
  status: Incident["status"];
  /** Timestamps are microseconds, as the incident API sends them. */
  firstAlertAt: number;
  resolvedAt?: number;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  triggers: (Pick<IncidentAlert, "alert_id" | "alert_name" | "alert_fired_at"> &
    Partial<Pick<IncidentAlert, "correlation_reason" | "alert_kind" | "source_url">>)[];
  alerts?: IncidentAlertDefinition[];
  topology?: IncidentTopology | null;
  now: number;
  /** The alert the analysis's root cause names; none names one today. */
  causeAlertId?: string;
  /** The alert list's rows, for each alert's state now. */
  alertRows?: IncidentAlertRow[];
  /** The incident's events; unset while they load. */
  events?: IncidentEventLike[];
  /** Lanes the viewer unfolded; they keep every alert. */
  expandedLanes?: readonly string[];
  /** Number and list formatting; the app's locale when unset. */
  locale?: string;
  /** The app's configured IANA time zone; the browser's when unset. */
  timezone?: string;
}

/** The alert list's fields this page reads; times are microseconds. */
export interface IncidentAlertRow {
  alert_id: string;
  enabled?: boolean;
  last_outcome?: string | null;
  last_outcome_since?: number | null;
  last_satisfied_at?: number | null;
  firing_started_at?: number | null;
  groups_firing?: number | null;
  folder_id?: string;
  folder_name?: string;
  trigger_condition?: {
    frequency?: number;
    frequency_type?: string;
    cron?: string;
    silence?: number;
  } | null;
  is_real_time?: boolean;
}

export interface IncidentEventLike {
  timestamp: number;
  type: string;
  data?: { user_id?: string | null } | null;
}

export type AlertLiveKind = "firing" | "quiet" | "error" | "disabled";

export interface AlertLiveState {
  state: AlertLiveKind;
  firing: boolean;
}

/** How many of the incident's alerts fire now; `unknown` counts alerts the list lacks or can't run. */
export interface IncidentLive {
  firing: number;
  quiet: number;
  unknown: number;
  total: number;
  /** The incident's own latest firing, microseconds. */
  lastFiring?: number;
}

/** One alert of the incident, as the side panel reads it. */
export interface IncidentAlertSummary {
  alertKind?: IncidentAlert["alert_kind"];
  sourceUrl?: string | null;
  alertId: string;
  name: string;
  tone: UnfoldTone;
  tag?: I18nKey;
  count: number;
  first: number;
  last: number;
  /** Fire times in the app zone, dated when not today, up to 8 firings. */
  times?: string[];
  medianInterval?: number;
  longestGap?: number;
  histogram?: UnfoldHistogram;
  groupedBy?: I18nText;
}

/** The app's configured IANA zone, else the browser's. */
export const incidentZone = (timezone?: string) =>
  resolveBrowserTimezone(timezone ?? "") ||
  Intl.DateTimeFormat().resolvedOptions().timeZone ||
  "UTC";
const dateTime = (zone: string, us: number, format = "MMM D, HH:mm:ss") =>
  formatTimestampInTimezone(us, format, zone);
export const incidentTime = (zone: string, us: number) => dateTime(zone, us, "YYYY-MM-DD HH:mm");
export const incidentRangeEnd = (zone: string, first: number, last: number) =>
  dateTime(zone, first, "YYYY-MM-DD") === dateTime(zone, last, "YYYY-MM-DD")
    ? dateTime(zone, last, "HH:mm")
    : incidentTime(zone, last);
/** "2 hours ago" on the header's server clock, which ticks once a minute, so a newer moment never reads "in 20 seconds". */
export const incidentAge = (us: number, nowUs: number) =>
  relativeTimeText(us / 1000, Math.max(us, nowUs) / 1000);

// Spreading a data array into Math.max/min throws RangeError past ~100,000 items.
export const maxOf = (values: readonly number[], initial = -Infinity) =>
  values.reduce((max, value) => (value > max ? value : max), initial);
export const minOf = (values: readonly number[], initial = Infinity) =>
  values.reduce((min, value) => (value < min ? value : min), initial);

/** "45 s", "25 min", "3 h 5 min" or "2 d 4 h", from microseconds. */
export function unfoldDuration(t: TranslateFn, us: number): I18nText {
  const seconds = Math.max(0, Math.round(us / 1_000_000));
  if (seconds < 60) return t("alerts.incidents.unfold.duration.seconds", { count: seconds });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("alerts.incidents.unfold.duration.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest
      ? t("alerts.incidents.unfold.duration.hoursMinutes", { hours, minutes: rest })
      : t("alerts.incidents.unfold.duration.hours", { hours });
  }
  const rest = hours % 24;
  const days = Math.floor(hours / 24);
  return rest
    ? t("alerts.incidents.unfold.duration.daysHours", { days, hours: rest })
    : t("alerts.incidents.unfold.duration.days", { days });
}

// Service discovery reports "unknown" when it found none; that lane falls back to the stream.
export const isNamedService = (service: string) => !!service.trim() && service.trim() !== "unknown";

export const histogramBucketFor = (spanUs: number, limit = HISTOGRAM_BUCKETS) =>
  HISTOGRAM_BUCKET_SIZES.find((b) => Math.ceil(spanUs / (b.minutes * MINUTE_US)) <= limit) ??
  HISTOGRAM_BUCKET_SIZES[HISTOGRAM_BUCKET_SIZES.length - 1];

/** Minutes between checks; a cron alert's from its schedule, else its frequency. */
const checkMinutes = (row: IncidentAlertRow) => {
  const trigger = row.trigger_condition;
  if (row.is_real_time) return 1;
  if (trigger?.frequency_type === "cron" && trigger.cron) {
    try {
      return Math.max(1, getCronIntervalInMinutes(trigger.cron));
    } catch {
      return Math.max(1, trigger.frequency ?? 1);
    }
  }
  return Math.max(1, trigger?.frequency ?? 1);
};

/** Firing now by the alert list's own rule; with no outcome recorded, by 2 checks plus the silence. */
export function alertLiveState(row: IncidentAlertRow, now: number): AlertLiveState {
  if (row.enabled === false) return { state: "disabled", firing: false };
  if (isFiringNow(row)) return { state: "firing", firing: true };
  if (isErrorOutcome(row.last_outcome)) return { state: "error", firing: false };
  const last = row.last_satisfied_at ?? undefined;
  const silence = Math.max(0, row.trigger_condition?.silence ?? 0);
  const window = (LIVE_CHECKS * checkMinutes(row) + silence) * MINUTE_US;
  const firing = !row.last_outcome && last !== undefined && now - last <= window;
  return firing ? { state: "firing", firing } : { state: "quiet", firing };
}

/** The alert list's rows; null when their run state could not be read, since blank is not quiet. */
export const liveRowsOf = <Row extends IncidentAlertRow>(
  page: { list: Row[]; status_unavailable?: boolean } | null | undefined,
) => (page && !page.status_unavailable ? page.list : null);

/** The incident's alerts now; a missing or failing one is unknown. Null with no alert or no rows. */
export function incidentLiveSummary(
  alertIds: readonly string[],
  rows: readonly IncidentAlertRow[] | null,
  now: number,
  lastFiring?: number,
): IncidentLive | null {
  if (!rows || !alertIds.length) return null;
  const live: IncidentLive = { firing: 0, quiet: 0, unknown: 0, total: alertIds.length };
  for (const id of alertIds) {
    const row = rows.find((r) => r.alert_id === id);
    const state = row ? alertLiveState(row, now).state : "error";
    if (state === "firing") live.firing += 1;
    else if (state === "error") live.unknown += 1;
    else live.quiet += 1;
  }
  return lastFiring === undefined ? live : { ...live, lastFiring };
}

/** One sentence for the header chip and the facts row; null when no alert's state is known. */
export function incidentLiveWords(t: TranslateFn, live: IncidentLive, locale: string) {
  const n = (count: number) => count.toLocaleString(locale);
  if (live.firing > 0) {
    return {
      firing: true,
      label: t(
        "alerts.incidents.liveFiring",
        { firing: n(live.firing), total: n(live.total) },
        live.total,
      ),
    };
  }
  if (!live.unknown) return { firing: false, label: t("alerts.incidents.liveQuiet") };
  if (!live.quiet) return null;
  return {
    firing: false,
    label: t(
      "alerts.incidents.liveQuietSome",
      { quiet: n(live.quiet), total: n(live.total) },
      live.total,
    ),
  };
}

/** Distinct firings and alerts; one evaluation can write several trigger rows. */
export function incidentFiringCounts(triggers: IncidentUnfoldInput["triggers"]) {
  const firings = new Set(triggers.map((tr) => `${tr.alert_id}@${tr.alert_fired_at}`));
  return { firings: firings.size, alerts: new Set(triggers.map((tr) => tr.alert_id)).size };
}

const LIVE_WORDS: Record<AlertLiveKind, { label: I18nKey; tone: UnfoldTone; tooltip: I18nKey }> = {
  firing: {
    label: "alerts.incidents.unfold.firingNow",
    tone: "warning",
    tooltip: "alerts.incidents.unfold.liveRule",
  },
  quiet: {
    label: "alerts.incidents.unfold.quietNow",
    tone: "neutral",
    tooltip: "alerts.incidents.unfold.liveRule",
  },
  error: {
    label: "alerts.incidents.unfold.cantRun",
    tone: "danger",
    tooltip: "alerts.incidents.unfold.cantRunWhy",
  },
  disabled: {
    label: "alerts.incidents.unfold.disabled",
    tone: "neutral",
    tooltip: "alerts.incidents.unfold.disabledWhy",
  },
};

/** The alert's state now in words, its tone and why; one rule for card, panel and header. */
export function alertLiveWords(t: TranslateFn, state: AlertLiveState) {
  const words = LIVE_WORDS[state.state];
  return {
    firing: state.firing,
    state: state.state,
    tone: words.tone,
    label: t(words.label),
    tooltip: t(words.tooltip),
  };
}
