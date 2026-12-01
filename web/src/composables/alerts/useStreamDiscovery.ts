// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { reactive } from "vue";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import { getIntlLocale } from "@/locales";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import { buildMetricFamilies, type MetricStream } from "@/utils/metrics/metricFamily";
import {
  restoreLogsSelectedStreams,
  restoreMetricsStream,
  restoreTracesStream,
} from "@/utils/streamPersist";

export const DAY_US = 24 * 60 * 60 * 1_000_000;
export const HOUR_US = 60 * 60 * 1_000_000;
const DAY_MS = DAY_US / 1000;
const CACHE_TTL_MS = 5 * 60_000;
const SUGGESTED_MAX = 3;
// Stream stats trail ingestion by up to an hour, so a newer last event is only "in the last hour".
const ACTIVE_US = HOUR_US;
const ACTIVITY_PROBES = 8;
const METRIC_TYPE_KEYS = {
  counter: "metrics.badge.counter",
  gauge: "metrics.badge.gauge",
  histogram: "metrics.badge.histogram",
  summary: "metrics.badge.summary",
} as const;
// The page a prefilled form came from, by alert prefill source id; any other source reads as "the page you came from".
const CONTEXT_REASON_KEYS: Record<string, string> = {
  logs: "alerts.discovery.fromLogs",
  patterns: "alerts.discovery.fromPatterns",
  panel: "alerts.discovery.fromPanel",
  explorer: "alerts.discovery.fromMetrics",
  traces: "alerts.discovery.fromTraces",
};
// The page whose last search fed a suggestion, by stream type.
const SEARCHED_REASON_KEYS: Record<string, string> = {
  logs: "alerts.discovery.searchedInLogs",
  traces: "alerts.discovery.searchedInTraces",
  metrics: "alerts.discovery.searchedInMetrics",
};

export interface DiscoveryStream extends MetricStream {
  is_internal?: boolean;
  stats?: { doc_num?: number; doc_time_min?: number; doc_time_max?: number; created_at?: number };
}

export interface StreamFreshness {
  receiving: boolean;
  agoSeconds?: number;
  /** Total docs over the stream's whole data span: an average, never the current rate. */
  avgPerHour?: number;
  /** A last event inside the stats' own lag, or one a probe found: said as "in the last hour". */
  activeNow?: boolean;
}

export interface ActivityContext {
  org: string;
  streamType: string;
}

export interface StreamOption extends SelectOption {
  value: string;
  /** Second line under the name, sized by `streamRowSize`. Not `subLabel`: that adds OSelect's own second line. */
  detail?: I18nText;
  /** No event in the last 24 hours: listed last. */
  stale?: boolean;
}

export interface StreamSuggestion {
  value: string;
  reason: I18nText;
}

export interface SuggestionSignals {
  /** The stream the form was prefilled with, and the prefill source id it came from. */
  context?: { stream: string; source: string } | null;
  /** Pick times (ms) per stream, already pruned to 30 days. */
  picks?: Record<string, number[]>;
  /** The streams last searched on the Logs, Traces or Metrics page, and that page's stream type. */
  searched?: { streams: string[]; streamType: string };
  /** Alerts per stream: in the folder the alert is created in, and in the whole org. */
  alertCounts?: Map<string, { folder: number; org: number }>;
  nowMs: number;
}

/** The server's flag, not a `_` prefix: a user's own `_myapp` is still a user stream. */
export const isInternalStream = (stream: { is_internal?: boolean }) => stream.is_internal === true;

/** A count for tight spots, as the reader's locale shortens it: "22K", "1.3M". */
const compactNumber = (value: number): I18nText =>
  raw(new Intl.NumberFormat(getIntlLocale(), { notation: "compact" }).format(value));

function compactDuration(seconds: number, t: TranslateFn): I18nText {
  if (seconds >= 86_400)
    return t("alerts.discovery.agoDays", { count: Math.floor(seconds / 86_400) });
  if (seconds >= 3_600)
    return t("alerts.discovery.agoHours", { count: Math.floor(seconds / 3_600) });
  return t("alerts.discovery.agoMinutes", { count: Math.max(1, Math.floor(seconds / 60)) });
}

/** When a stream last received data and how much on average, from the stats its list row already carries. */
export function streamFreshness(
  stats: DiscoveryStream["stats"] | undefined,
  nowUs: number,
): StreamFreshness {
  const last = Number(stats?.doc_time_max ?? 0);
  if (!last || nowUs - last > DAY_US) return { receiving: false };
  const first = Number(stats?.doc_time_min ?? 0) || last;
  const hours = Math.max(1, (last - first) / HOUR_US);
  const avgPerHour = Number(stats?.doc_num ?? 0) / hours;
  return {
    receiving: true,
    agoSeconds: Math.max(0, (nowUs - last) / 1_000_000),
    avgPerHour: avgPerHour >= 1 ? avgPerHour : undefined,
    activeNow: nowUs - last <= ACTIVE_US,
  };
}

export function freshnessText(freshness: StreamFreshness, t: TranslateFn): I18nText {
  if (!freshness.receiving) return t("alerts.discovery.noData24h");
  const rate =
    freshness.avgPerHour === undefined
      ? undefined
      : compactNumber(Math.round(freshness.avgPerHour));
  if (freshness.activeNow) {
    return rate === undefined
      ? t("alerts.discovery.activeNoRate")
      : t("alerts.discovery.active", { rate });
  }
  const ago = compactDuration(freshness.agoSeconds ?? 0, t);
  return rate === undefined
    ? t("alerts.discovery.lastEventNoRate", { ago })
    : t("alerts.discovery.lastEvent", { ago, rate });
}

/** "Counter · seconds · Seconds the CPUs spent in each mode", or nothing without real help text. */
export function metricDescription(
  meta: { type?: string; unit?: string; help?: string } | undefined,
  t: TranslateFn,
): I18nText | undefined {
  if (!meta?.help) return undefined;
  const kind = (meta.type ?? "").toLowerCase() as keyof typeof METRIC_TYPE_KEYS;
  const type = t(METRIC_TYPE_KEYS[kind] ?? "metrics.badge.other");
  const help = raw(meta.help);
  const unit = meta.unit && meta.unit !== "1" ? raw(meta.unit) : undefined;
  return unit
    ? t("alerts.discovery.metricRow", { type, unit, help })
    : t("alerts.discovery.metricRowNoUnit", { type, help });
}

export function recentStreams(org: string, streamType: string): string[] {
  try {
    if (streamType === "logs") return restoreLogsSelectedStreams(org, "logs");
    if (streamType === "traces") return [restoreTracesStream(org)];
    if (streamType === "metrics") return [restoreMetricsStream(org)];
  } catch {
    // Storage may be blocked; there is then simply no searched-stream suggestion.
  }
  return [];
}

/** Alerts per stream of one stream type, in one folder and across the org, from alert list rows. */
export function alertCountsByStream(
  alerts: readonly {
    stream_name?: string | null;
    stream_type?: string | null;
    folder_id?: string;
  }[],
  streamType: string,
  folderId: string,
): Map<string, { folder: number; org: number }> {
  const counts = new Map<string, { folder: number; org: number }>();
  for (const alert of alerts) {
    if (!alert.stream_name || alert.stream_type !== streamType) continue;
    const entry = counts.get(alert.stream_name) ?? { folder: 0, org: 0 };
    entry.org += 1;
    if (alert.folder_id === folderId) entry.folder += 1;
    counts.set(alert.stream_name, entry);
  }
  return counts;
}

function pickReason(times: number[], nowMs: number, t: TranslateFn): I18nText {
  const week = times.filter((at) => nowMs - at <= 7 * DAY_MS).length;
  if (week) return t("alerts.discovery.pickedThisWeek", { count: week }, week);
  if (times.some((at) => nowMs - at <= 14 * DAY_MS)) return t("alerts.discovery.pickedLastWeek");
  return t("alerts.discovery.pickedThisMonth", { count: times.length }, times.length);
}

/**
 * Up to three streams to offer first, each with one reason: the stream the form was opened with,
 * then the user's past picks, then the last search on its page, then streams other alerts use.
 * Only streams in `available` are offered.
 */
export function suggestedStreams(
  available: ReadonlySet<string>,
  signals: SuggestionSignals,
  t: TranslateFn,
): StreamSuggestion[] {
  const { nowMs } = signals;
  const out: StreamSuggestion[] = [];
  const add = (value: string, reason: I18nText) => {
    if (out.length < SUGGESTED_MAX && available.has(value) && !out.some((s) => s.value === value))
      out.push({ value, reason });
  };

  const context = signals.context;
  if (context?.stream)
    add(context.stream, t(CONTEXT_REASON_KEYS[context.source] ?? "alerts.discovery.fromPage"));

  const weekCount = (times: number[]) => times.filter((at) => nowMs - at <= 7 * DAY_MS).length;
  Object.entries(signals.picks ?? {})
    .filter(([, times]) => times.length)
    .sort(
      ([, a], [, b]) =>
        weekCount(b) - weekCount(a) || b.length - a.length || Math.max(...b) - Math.max(...a),
    )
    .forEach(([name, times]) => add(name, pickReason(times, nowMs, t)));

  const searched = signals.searched;
  const searchedKey = searched && SEARCHED_REASON_KEYS[searched.streamType];
  if (searchedKey) searched.streams.forEach((name) => name && add(name, t(searchedKey)));

  [...(signals.alertCounts ?? new Map()).entries()]
    .sort(([, a], [, b]) => b.folder - a.folder || b.org - a.org)
    .forEach(([name, { folder, org }]) =>
      add(
        name,
        folder
          ? t("alerts.discovery.usedInFolder", { count: folder }, folder)
          : t("alerts.discovery.usedInOrg", { count: org }, org),
      ),
    );
  return out;
}

/** Picker row height in px: a name and its detail line get 48px, a group heading a 28px band. */
export function streamRowSize(option: SelectOption): number {
  return option.header ? 28 : 48;
}

/**
 * Picker rows for a stream list: Suggested, Receiving data and No recent data for user streams, then
 * Internal streams; a stream shows once; headings only when more than one group has rows.
 */
export function streamOptions(
  streams: DiscoveryStream[],
  options: {
    t: TranslateFn;
    nowUs: number;
    suggested?: StreamSuggestion[];
    /** Whether a stream the stats call quiet had an event in the last hour; undefined while unknown. */
    activeNow?: (name: string) => boolean | undefined;
  },
): StreamOption[] {
  const { t, nowUs } = options;
  const { familyOfStream } = buildMetricFamilies(
    streams.filter((s) => s.stream_type === "metrics" || s.metrics_meta),
  );
  const named = streams.filter((stream) => stream?.name);
  const internalNames = new Set(named.filter(isInternalStream).map((s) => s.name));
  const live = probedLive(
    named.filter((s) => !internalNames.has(s.name)),
    nowUs,
    options.activeNow,
  );
  const rows = named.map((stream): StreamOption => {
    const freshness = live.has(stream.name)
      ? { receiving: true, activeNow: true }
      : streamFreshness(stream.stats, nowUs);
    const family = familyOfStream.get(stream.name);
    const meta = family
      ? { type: family.familyType, unit: family.unit, help: family.help }
      : undefined;
    const description = freshness.receiving ? metricDescription(meta, t) : undefined;
    return {
      label: raw(stream.name),
      value: stream.name,
      detail: description ?? freshnessText(freshness, t),
      searchText: meta?.help ? meta.help.toLowerCase() : undefined,
      stale: !freshness.receiving,
    };
  });
  const byName = new Map(rows.map((row) => [row.value, row]));
  const suggested = (options.suggested ?? [])
    .filter((s) => byName.has(s.value) && !internalNames.has(s.value))
    .map((s): StreamOption => ({
      ...byName.get(s.value)!,
      detail: s.reason,
    }));
  const taken = new Set(suggested.map((row) => row.value));
  const user = rows.filter((row) => !taken.has(row.value) && !internalNames.has(row.value));
  const groups: [I18nText, StreamOption[]][] = [
    [t("alerts.discovery.groupSuggested"), suggested],
    [t("alerts.discovery.groupReceiving"), user.filter((row) => !row.stale)],
    [t("alerts.discovery.groupNoRecent"), user.filter((row) => row.stale)],
    [t("alerts.discovery.groupInternal"), rows.filter((row) => internalNames.has(row.value))],
  ];
  const filled = groups.filter(([, items]) => items.length);
  if (filled.length < 2) return filled.flatMap(([, items]) => items);
  return filled.flatMap(([label, items]) => [
    { label, value: `\u0000group-${String(label)}`, header: true },
    ...items,
  ]);
}

// The newest user streams the stats do not place in the last hour, asked whether they are live after all.
function probedLive(
  streams: DiscoveryStream[],
  nowUs: number,
  activeNow: ((name: string) => boolean | undefined) | undefined,
): Set<string> {
  if (!activeNow) return new Set();
  const seenAt = (s: DiscoveryStream) =>
    Math.max(Number(s.stats?.doc_time_max ?? 0), Number(s.stats?.created_at ?? 0));
  return new Set(
    streams
      .filter((s) => !streamFreshness(s.stats, nowUs).activeNow)
      .sort((a, b) => seenAt(b) - seenAt(a))
      .slice(0, ACTIVITY_PROBES)
      .filter((s) => activeNow(s.name) === true)
      .map((s) => s.name),
  );
}

// ── Whether a stream had any event in the last hour, from one count per stream while cached ──

const activity = reactive(
  new Map<string, { state: "loading" | "ready" | "failed"; active: boolean; at: number }>(),
);
let streaming: ReturnType<typeof useHttpStreaming> | null = null;

/** True or false once a last-hour count for the stream is in; undefined while it runs or is asked. */
export function recentActivity(ctx: ActivityContext, name: string): boolean | undefined {
  const key = [ctx.org, ctx.streamType, name].join("\u0000");
  const known = activity.get(key);
  if (known && (known.state === "loading" || Date.now() - known.at < CACHE_TTL_MS)) {
    return known.state === "ready" ? known.active : undefined;
  }
  activity.set(key, { state: "loading", active: false, at: Date.now() });
  // The reactive copy, so a template reading the answer re-renders when it lands.
  const entry = activity.get(key)!;
  queueMicrotask(() => {
    const endTime = Date.now() * 1000;
    streaming ??= useHttpStreaming();
    void streaming.fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: b64EncodeUnicode(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}"`),
            start_time: endTime - HOUR_US,
            end_time: endTime,
            from: 0,
            size: 1,
          },
          encoding: "base64",
        },
        type: "search",
        traceId: generateTraceContext().traceId,
        org_id: ctx.org,
        pageType: ctx.streamType,
        searchType: "ui",
      },
      {
        data: (_payload: unknown, response: unknown) => {
          const res = response as {
            type?: string;
            content?: { results?: { hits?: { n?: unknown }[] } };
          } | null;
          if (res?.type !== "search_response_hits") return;
          const hits = res.content?.results?.hits ?? [];
          if (hits.some((hit) => Number(hit?.n ?? 0) > 0)) entry.active = true;
        },
        error: () => Object.assign(entry, { state: "failed", at: Date.now() }),
        complete: () => Object.assign(entry, { state: "ready", at: Date.now() }),
      },
    );
  });
  return undefined;
}
