//  Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { reactive, ref } from "vue";
import type { LocationQuery, LocationQueryRaw, Router } from "vue-router";
import { b64DecodeUnicodeSafe, b64EncodeUnicode } from "@/utils/formatters";
import { decodeFtScan } from "@/utils/logs/freeTextScan";
import {
  isLeavingRoute,
  resetPendingNavigationForTests,
  trackPendingNavigation,
} from "@/utils/pendingNavigation";
import type {
  ExecutedRecordedEvent,
  PersistSurface,
  TimeSelection,
} from "@/composables/useLogs/useAutoRun";

export const ROWS_PER_PAGE_OPTIONS = [10, 25, 50, 100];

export const DEFAULT_ROWS_PER_PAGE = 50;

export const MAX_SHARED_PAGE = 1000;

export const LINE_LINK_PARAMS = ["log_stream", "log_ts", "log_id", "log_fp"];

export const VIEW_STATE_PARAMS = new Set([
  "refresh",
  "show_histogram",
  "columns",
  "rows",
  "page",
  "timezone",
  "visualization_data",
  "build_data",
  "logs_visualize_toggle",
  "drilldown_dims",
  "drilldown_sel",
  "drilldown_preset",
  "drilldown_custom",
  "drilldown_baseline",
  "cmp_pin",
  ...LINE_LINK_PARAMS,
]);

const IGNORED_PARAMS = new Set(["type"]);

const SURFACES: PersistSurface[] = ["logs", "patterns", "visualize", "build"];

export const shownSearch = reactive<Record<PersistSurface, ShownEntry | null>>({
  logs: null,
  patterns: null,
  visualize: null,
  build: null,
});

export const sharedPage = ref<number | null>(null);

export const sharedPageNotice = ref<{ page: number; lastPage: number | null } | null>(null);

let boundRouter: Router | null = null;

let inFlightQuery: LocationQueryRaw | null = null;

const guardedRouters = new WeakSet<Router>();

let arrivalPending = false;

let historyStateProvider: () => LogsHistoryState = () => ({
  zoomStack: [],
  returnPreset: null,
  stackId: null,
  level: 0,
});

export type LogsUrlMode = "push" | "replace";

export interface ShownInputs {
  streams: string[];
  streamType: string;
  query: string;
  sqlMode: boolean;
  functionContent: string | null;
  quickMode: boolean;
  regions: string[];
  clusters: string[];
  definedSchemas: string;
  freeTextScan: Record<string, unknown> | undefined;
}

export interface ShownEntry {
  generation: number | null;
  inputs: ShownInputs;
  period: TimeSelection;
  bounds: { start_time: number; end_time: number } | null;
  page: number;
  rows: number | null;
}

export interface ShownLiveContext {
  selectedStreams?: string[];
  resolvedWindow?: { startTime: number; endTime: number } | null;
}

interface LogsHistoryState {
  zoomStack: unknown[];
  returnPreset: string | null;
  stackId: string | null;
  level: number;
}

export function bindLogsUrlRouter(router: Router | null | undefined): void {
  if (!router) return;
  boundRouter = router;
  trackLogsArrival(router);
}

export function resetShownSearch(): void {
  for (const surface of SURFACES) shownSearch[surface] = null;
}

export function shownEntryFor(surface: PersistSurface): ShownEntry | null {
  return shownSearch[surface] ?? shownSearch.logs;
}

export function pageFromRequest(req: unknown): { page: number; rows: number | null } {
  const query = (req as { query?: { from?: unknown; size?: unknown } } | null)?.query;
  const size = numberOr(query?.size, null);
  const from = numberOr(query?.from, 0) ?? 0;
  if (size === null || size <= 0) return { page: 1, rows: null };
  let rows: number | null = null;
  if (ROWS_PER_PAGE_OPTIONS.includes(size)) rows = size;
  else if (ROWS_PER_PAGE_OPTIONS.includes(size - 1)) rows = size - 1;
  return { page: rows === null ? 1 : Math.floor(from / rows) + 1, rows };
}

export function recordShownSearch(
  event: ExecutedRecordedEvent,
  live: ShownLiveContext = {},
): boolean {
  const surface = event.surface;
  const previous = shownSearch[surface];
  const signature = event.signature;
  const liveStreams = live.selectedStreams ?? [];
  const isGrid = surface === "logs";
  const fromReq = isGrid ? pageFromRequest(event.req) : { page: 1, rows: null };
  shownSearch[surface] = {
    generation: event.generation,
    inputs: {
      streams: sameMembers(liveStreams, signature.streams) ? [...liveStreams] : signature.streams,
      streamType: signature.streamType,
      query: signature.query,
      sqlMode: signature.sqlMode,
      functionContent: signature.transform,
      quickMode: signature.quickMode,
      regions: [...signature.regions],
      clusters: [...signature.clusters],
      definedSchemas: signature.definedSchemas,
      freeTextScan: signature.freeTextScan,
    },
    period: JSON.parse(JSON.stringify(signature.time)),
    bounds:
      (isGrid ? boundsFromRequest(event.req) : null) ??
      boundsFromTime(signature.time, live.resolvedWindow),
    page: fromReq.page,
    rows: fromReq.rows,
  };
  return previous !== null && event.generation !== null && previous.generation === event.generation;
}

export function initShownSearchFromUrl(query: LocationQuery | Record<string, unknown>): void {
  resetShownSearch();
  const stream = firstString(query.stream);
  if (!stream && firstString(query.sql_mode) !== "true") return;
  const period = firstString(query.period);
  const from = numberOr(firstString(query.from), null);
  const to = numberOr(firstString(query.to), null);
  const time: TimeSelection = period
    ? { type: "relative", period }
    : { type: "absolute", startUs: from ?? 0, endUs: to ?? 0 };
  const encodedQuery = firstString(query.query);
  const decodedQuery = encodedQuery
    ? b64DecodeUnicodeSafe(encodedQuery.replace(/ /g, "+"), "")
    : "";
  const fn = firstString(query.functionContent);
  const page = parseSharedPage(query.page);
  shownSearch.logs = {
    generation: null,
    inputs: {
      streams: stream ? stream.split(",") : [],
      streamType: firstString(query.stream_type) || "logs",
      query: decodedQuery.trim(),
      // The restore turns SQL mode off for a query it cannot read; the snapshot must agree.
      sqlMode: firstString(query.sql_mode) === "true" && !(encodedQuery && decodedQuery === ""),
      functionContent: fn ? b64DecodeUnicodeSafe(fn, "") || null : null,
      quickMode: firstString(query.quick_mode) !== "false",
      regions: (firstString(query.regions) ?? "").split(",").filter(Boolean),
      clusters: (firstString(query.clusters) ?? "").split(",").filter(Boolean),
      definedSchemas: firstString(query.defined_schemas) ?? "",
      freeTextScan: (() => {
        const scan = decodeFtScan(firstString(query.ft_scan));
        return Object.keys(scan).length ? scan : undefined;
      })(),
    },
    period: time,
    bounds: from !== null && to !== null ? { start_time: from, end_time: to } : null,
    page: page ?? 1,
    rows: parseRowsParam(query.rows),
  };
}

export function parseSharedPage(value: unknown): number | null {
  const raw = firstString(value);
  if (!raw || !/^\d{1,4}$/.test(raw)) return null;
  const page = Number(raw);
  return page >= 1 && page <= MAX_SHARED_PAGE ? page : null;
}

export function parseRowsParam(value: unknown): number | null {
  const raw = firstString(value);
  if (!raw || !/^\d{1,3}$/.test(raw)) return null;
  const rows = Number(raw);
  return ROWS_PER_PAGE_OPTIONS.includes(rows) ? rows : null;
}

export function encodeColumns(fields: string[]): string {
  return b64EncodeUnicode(JSON.stringify(fields)) ?? "";
}

export function decodeColumns(value: unknown): string[] | null {
  const raw = firstString(value);
  if (raw === undefined || raw === "") return null;
  try {
    const parsed = JSON.parse(b64DecodeUnicodeSafe(raw, "null"));
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return null;
    return [...new Set(parsed as string[])];
  } catch {
    return null;
  }
}

export function changedParams(
  current: LocationQuery | Record<string, unknown>,
  next: LocationQueryRaw | Record<string, unknown>,
): string[] {
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
  return [...keys].filter(
    (key) =>
      !IGNORED_PARAMS.has(key) &&
      normalized((current as Record<string, unknown>)[key]) !==
        normalized((next as Record<string, unknown>)[key]),
  );
}

export function urlWriteMode(
  current: LocationQuery | Record<string, unknown>,
  next: LocationQueryRaw | Record<string, unknown>,
): LogsUrlMode {
  // The first search write after entering Logs only normalizes the link it arrived on; pushing it would trap Back on Logs.
  if (arrivalPending) {
    arrivalPending = false;
    return "replace";
  }
  return changedParams(current, next).every((key) => VIEW_STATE_PARAMS.has(key))
    ? "replace"
    : "push";
}

/** A history step re-applies a search the URL already holds, so the run's first URL write must not push and wipe Forward. */
export function replaceNextLogsWrite(): void {
  arrivalPending = true;
}

/** Called when the Logs landing runs no search, so the user's first deliberate search keeps its own history entry. */
export function endLogsArrival(): void {
  arrivalPending = false;
}

export function writeLogsUrl(mode: LogsUrlMode, query: LocationQueryRaw): Promise<unknown> {
  const router = boundRouter;
  if (!router) return Promise.resolve();
  // A relative write while leaving Logs supersedes that navigation and keeps the user on Logs.
  if (isLeavingRoute("logs")) return Promise.resolve();
  if (changedParams(currentLogsQuery(), query).length === 0) return Promise.resolve();
  const target = { query, state: { ...historyStateProvider() } as Record<string, any> };
  const pending = { ...query };
  inFlightQuery = pending;
  const navigation = mode === "replace" ? router.replace(target) : router.push(target);
  const settle = () => {
    if (inFlightQuery === pending) inFlightQuery = null;
  };
  Promise.resolve(navigation).then(settle, settle);
  return navigation;
}

export function dropLineLinkParams(): Promise<unknown> {
  const query: LocationQueryRaw = { ...currentLogsQuery() };
  let changed = false;
  for (const key of LINE_LINK_PARAMS) {
    if (key in query) {
      delete query[key];
      changed = true;
    }
  }
  return changed ? writeLogsUrl("replace", query) : Promise.resolve();
}

export function routeHasLineLink(query: LocationQuery | Record<string, unknown>): boolean {
  return LINE_LINK_PARAMS.some((key) => (query as Record<string, unknown>)[key] !== undefined);
}

export function resetLogsUrlForTests(): void {
  boundRouter = null;
  inFlightQuery = null;
  resetPendingNavigationForTests();
  arrivalPending = false;
  resetShownSearch();
  sharedPage.value = null;
  sharedPageNotice.value = null;
  historyStateProvider = () => ({ zoomStack: [], returnPreset: null, stackId: null, level: 0 });
}

function trackLogsArrival(router: Router): void {
  trackPendingNavigation(router);
  if (guardedRouters.has(router) || typeof router.beforeEach !== "function") return;
  guardedRouters.add(router);
  arrivalPending = router.currentRoute.value?.name === "logs";
  router.afterEach((to, from, failure) => {
    if (!failure && to.name !== from.name) arrivalPending = to.name === "logs";
  });
}

function sameMembers(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

function numberOr(value: unknown, fallback: number | null): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boundsFromRequest(req: unknown): ShownEntry["bounds"] {
  const query = (req as { query?: { start_time?: unknown; end_time?: unknown } } | null)?.query;
  const start = numberOr(query?.start_time, null);
  const end = numberOr(query?.end_time, null);
  return start === null || end === null ? null : { start_time: start, end_time: end };
}

function boundsFromTime(
  time: TimeSelection,
  resolved: ShownLiveContext["resolvedWindow"],
): ShownEntry["bounds"] {
  if (time.type === "absolute") return { start_time: time.startUs, end_time: time.endUs };
  if (!resolved) return null;
  const start = numberOr(resolved.startTime, null);
  const end = numberOr(resolved.endTime, null);
  return start === null || end === null ? null : { start_time: start, end_time: end };
}

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) return firstString(value[0]);
  return typeof value === "string" ? value : undefined;
}

function normalized(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => String(item ?? "")).join(",");
  return value === undefined || value === null ? "" : String(value);
}

/** The address bar's query, or the one a Logs write is still navigating to, so a later write never builds on a stale route. */
export function currentLogsQuery(): LocationQuery | LocationQueryRaw {
  return inFlightQuery ?? boundRouter?.currentRoute.value?.query ?? {};
}
