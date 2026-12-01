// Copyright 2026 OpenObserve Inc.

const STORAGE_KEYS = {
  logs: (orgId: string) => `oo_selected_stream_logs_${orgId}`,
  traces: (orgId: string) => `oo_selected_stream_traces_${orgId}`,
  metrics: (orgId: string) => `oo_selected_stream_metrics_${orgId}`,
  logsStreamType: (orgId: string) => `oo_logs_stream_type_${orgId}`,
};

const DASHBOARD_STREAM_TYPES = ["logs", "metrics", "traces", "enrichment_tables"];

const DASHBOARD_KEYS = {
  streamType: (orgId: string) => `oo_dashboard_panel_stream_type_${orgId}`,
  stream: (orgId: string, streamType: string) => `oo_dashboard_panel_stream_${streamType}_${orgId}`,
};

// Namespaced to the Logs page: the plain per-type name would collide with the Traces and Metrics string keys.
const logsSelectionKey = (orgId: string, streamType: string) =>
  `oo_logs_selected_stream_${streamType || "logs"}_${orgId}`;

function readStreamArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function restoreLogsStream(orgId: string): string[] {
  return readStreamArray(STORAGE_KEYS.logs(orgId));
}

export function saveLogsSelectedStreams(
  orgId: string,
  streamType: string,
  streams: string[],
): void {
  if (!orgId || !streams.length) return;
  localStorage.setItem(logsSelectionKey(orgId, streamType), JSON.stringify(streams));
}

export function restoreLogsSelectedStreams(orgId: string, streamType: string): string[] {
  if (!orgId) return [];
  const saved = readStreamArray(logsSelectionKey(orgId, streamType));
  if (saved.length || (streamType || "logs") !== "logs") return saved;
  return restoreLogsStream(orgId);
}

export function saveTracesStream(orgId: string, stream: string): void {
  if (!orgId || !stream) return;
  localStorage.setItem(STORAGE_KEYS.traces(orgId), stream);
}

export function restoreTracesStream(orgId: string): string {
  return localStorage.getItem(STORAGE_KEYS.traces(orgId)) || "";
}

export function saveMetricsStream(orgId: string, stream: string): void {
  if (!orgId || !stream) return;
  localStorage.setItem(STORAGE_KEYS.metrics(orgId), stream);
}

export function restoreMetricsStream(orgId: string): string {
  return localStorage.getItem(STORAGE_KEYS.metrics(orgId)) || "";
}

export function saveLogsStreamType(orgId: string, streamType: string): void {
  if (!orgId || !streamType) return;
  localStorage.setItem(STORAGE_KEYS.logsStreamType(orgId), streamType);
}

export function restoreLogsStreamType(orgId: string): string {
  return localStorage.getItem(STORAGE_KEYS.logsStreamType(orgId)) || "logs";
}

const readStorage = (key: string): string => {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
};

/** Remembers the stream a dashboard panel was saved with, per org and stream type. */
export function saveDashboardPanelStream(orgId: string, streamType: string, stream: string): void {
  if (!orgId || !stream || !DASHBOARD_STREAM_TYPES.includes(streamType)) return;
  try {
    localStorage.setItem(DASHBOARD_KEYS.streamType(orgId), streamType);
    localStorage.setItem(DASHBOARD_KEYS.stream(orgId, streamType), stream);
  } catch {
    // Storage can be full or disabled; the next panel then falls back to the first stream.
  }
}

export function restoreDashboardPanelStreamType(orgId: string): string {
  const streamType = readStorage(DASHBOARD_KEYS.streamType(orgId));
  return DASHBOARD_STREAM_TYPES.includes(streamType) ? streamType : "";
}

const lastStreamsOfType = (orgId: string, streamType: string): string[] => {
  const dashboardStream = readStorage(DASHBOARD_KEYS.stream(orgId, streamType));
  let explored: string[] = [];
  try {
    if (streamType === "logs") explored = restoreLogsSelectedStreams(orgId, "logs");
    if (streamType === "traces") explored = [restoreTracesStream(orgId)];
    if (streamType === "metrics") explored = [restoreMetricsStream(orgId)];
  } catch {
    explored = [];
  }
  return [dashboardStream, ...explored].filter(Boolean);
};

export interface DashboardStreamOption {
  name: string;
  stats?: { doc_num?: number; doc_time_max?: number };
}

const hasData = (stream: DashboardStreamOption) =>
  (stream.stats?.doc_num ?? 0) > 0 || (stream.stats?.doc_time_max ?? 0) > 0;

/**
 * Default stream for a new dashboard panel: last saved panel stream, then the last explored
 * stream, then the most recently ingested non-internal stream, then the first one.
 */
export function pickDashboardPanelStream(
  orgId: string,
  streamType: string,
  available: Array<string | DashboardStreamOption>,
): string {
  const streams = available.map((stream) =>
    typeof stream === "string" ? { name: stream } : stream,
  );
  const names = streams.map((stream) => stream.name);
  const remembered = lastStreamsOfType(orgId, streamType).find((name) => names.includes(name));
  if (remembered) return remembered;
  // Underscore-prefixed streams are internal (e.g. _agent_signals) and usually empty for the user.
  const userStreams = streams.filter((stream) => !stream.name.startsWith("_"));
  const freshest = userStreams
    .filter(hasData)
    .sort((a, b) => (b.stats?.doc_time_max ?? 0) - (a.stats?.doc_time_max ?? 0))[0];
  return freshest?.name ?? userStreams[0]?.name ?? names[0] ?? "";
}

const PICK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const alertPicksKey = (orgId: string, streamType: string) =>
  `oo_alert_stream_picks_${streamType}_${orgId}`;

/** Times (ms) each stream was picked in the alert form, per org and stream type; entries older than 30 days dropped. */
export function prunePicks(picks: unknown, nowMs: number): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  if (!picks || typeof picks !== "object") return out;
  for (const [name, times] of Object.entries(picks as Record<string, unknown>)) {
    if (!Array.isArray(times)) continue;
    const kept = times.filter((at) => typeof at === "number" && nowMs - at <= PICK_TTL_MS);
    if (kept.length) out[name] = kept;
  }
  return out;
}

export function restoreAlertStreamPicks(
  orgId: string,
  streamType: string,
  nowMs: number,
): Record<string, number[]> {
  try {
    return prunePicks(JSON.parse(readStorage(alertPicksKey(orgId, streamType)) || "{}"), nowMs);
  } catch {
    return {};
  }
}

export function saveAlertStreamPick(
  orgId: string,
  streamType: string,
  stream: string,
  nowMs: number,
): void {
  if (!orgId || !streamType || !stream) return;
  const picks = restoreAlertStreamPicks(orgId, streamType, nowMs);
  picks[stream] = [...(picks[stream] ?? []), nowMs];
  try {
    localStorage.setItem(alertPicksKey(orgId, streamType), JSON.stringify(picks));
  } catch {
    // Storage can be full or disabled; the picker then just has no pick-based suggestions.
  }
}

const alertDestinationPicksKey = (orgId: string) => `oo_alert_destination_picks_${orgId}`;

/** Times (ms) each destination was picked in the alert form, per org; entries older than 30 days dropped. */
export function restoreAlertDestinationPicks(
  orgId: string,
  nowMs: number,
): Record<string, number[]> {
  try {
    return prunePicks(JSON.parse(readStorage(alertDestinationPicksKey(orgId)) || "{}"), nowMs);
  } catch {
    return {};
  }
}

export function saveAlertDestinationPicks(orgId: string, names: string[], nowMs: number): void {
  if (!orgId || !names.length) return;
  const picks = restoreAlertDestinationPicks(orgId, nowMs);
  for (const name of names) picks[name] = [...(picks[name] ?? []), nowMs];
  try {
    localStorage.setItem(alertDestinationPicksKey(orgId), JSON.stringify(picks));
  } catch {
    // Storage can be full or disabled; the picker then just has no pick-based suggestions.
  }
}
