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

import type { LocationQuery, LocationQueryRaw } from "vue-router";
import type {
  Incident,
  IncidentAiFilter,
  IncidentListFilters,
  IncidentListQuery,
  IncidentSortField,
} from "@/services/incidents";
import type { RecurringIncidentsQuery } from "@/services/incidentInsights";
import type { I18nKey } from "@/types/i18n";
import { filterKeysToQuery, readFilterKeys } from "@/utils/filterKeys";

export type IncidentSeverity = Incident["severity"];
/** Active is open or acknowledged; Recurring groups the last 30 days by alert and target. */
export type IncidentStatusView = "active" | "open" | "acknowledged" | "resolved" | "all";
export type IncidentView = IncidentStatusView | "recurring";
export type SortOrder = "asc" | "desc";

/** `incidents` is Recurring's own order, which the server applies when no sort is sent. */
export type IncidentListSortField = IncidentSortField | "incidents";

export interface IncidentListSort {
  field: IncidentListSortField;
  order: SortOrder;
}

/** What the reader narrowed the list by. */
export interface IncidentListState {
  view: IncidentView;
  severity: IncidentSeverity[];
  ai: IncidentAiFilter[];
  /** `me`, `none`, an email, or empty for everybody. */
  owner: string;
  labels: Record<string, string[]>;
  /** The alert that opened the incident; its name is only for the reader. */
  alert: { id: string; name: string } | null;
  /** Only incidents resolved at or after it, µs; the Resolved view alone can hold it. */
  resolvedSince: number | null;
  q: string;
  sort: IncidentListSort;
}

export const RECURRING_DAYS = 30;
export const SEVERITIES: readonly IncidentSeverity[] = ["P1", "P2", "P3", "P4"];
export const AI_FILTERS: readonly IncidentAiFilter[] = [
  "root_cause",
  "inconclusive",
  "failed",
  "running",
  "not_run",
];
const STATUS_VIEWS: readonly IncidentStatusView[] = [
  "active",
  "open",
  "acknowledged",
  "resolved",
  "all",
];

const VIEW_STATUSES: Record<IncidentStatusView, Incident["status"][]> = {
  active: ["open", "acknowledged"],
  open: ["open"],
  acknowledged: ["acknowledged"],
  resolved: ["resolved"],
  all: [],
};

/** The statuses a view asks for; none is every status. */
export const viewStatuses = (view: IncidentView): Incident["status"][] =>
  view === "recurring" ? [] : VIEW_STATUSES[view];

// ── Sorting ─────────────────────────────────────────────────────────────────

/** The server breaks severity ties by the latest firing. */
export const DEFAULT_SORT: IncidentListSort = { field: "severity", order: "asc" };
const MOST_INCIDENTS: IncidentListSort = { field: "incidents", order: "desc" };

export const defaultSort = (view: IncidentView): IncidentListSort => ({
  ...(view === "recurring" ? MOST_INCIDENTS : DEFAULT_SORT),
});

/** The direction a field starts in when it is picked from the menu. */
export const FIRST_ORDER: Record<IncidentListSortField, SortOrder> = {
  severity: "asc",
  last_alert: "desc",
  opened: "asc",
  resolved: "desc",
  firings: "desc",
  incidents: "desc",
};

const VIEW_SORTS: Record<IncidentView, IncidentListSortField[]> = {
  active: ["severity", "last_alert", "opened", "firings"],
  open: ["severity", "last_alert", "opened", "firings"],
  acknowledged: ["severity", "last_alert", "opened", "firings"],
  resolved: ["severity", "resolved", "last_alert", "firings"],
  all: ["severity", "last_alert", "opened", "firings"],
  recurring: ["incidents", "severity", "last_alert"],
};

export const sortKey = (sort: IncidentListSort) => `${sort.field}:${sort.order}`;
export const isDefaultSort = (sort: IncidentListSort, view: IncidentView) =>
  sortKey(sort) === sortKey(defaultSort(view));

const SORT_LABEL: Record<string, I18nKey> = {
  "severity:asc": "alerts.incidents.v8.list.sort.severity",
  "severity:desc": "alerts.incidents.v8.list.sort.severityLowest",
  "last_alert:desc": "alerts.incidents.v8.list.sort.latestFiring",
  "last_alert:asc": "alerts.incidents.v8.list.sort.oldestFiring",
  "opened:asc": "alerts.incidents.v8.list.sort.openLongest",
  "opened:desc": "alerts.incidents.v8.list.sort.newest",
  "resolved:desc": "alerts.incidents.v8.list.sort.latestResolved",
  "resolved:asc": "alerts.incidents.v8.list.sort.oldestResolved",
  "firings:desc": "alerts.incidents.v8.list.sort.mostFirings",
  "firings:asc": "alerts.incidents.v8.list.sort.fewestFirings",
  "incidents:desc": "alerts.incidents.v8.list.sort.mostIncidents",
};

/** In All the oldest incident may be resolved, so it is not "open the longest". */
export const sortLabelKey = (sort: IncidentListSort, view: IncidentView): I18nKey =>
  view === "all" && sortKey(sort) === "opened:asc"
    ? "alerts.incidents.v8.list.sort.oldest"
    : SORT_LABEL[sortKey(sort)];

/** The menu of a view, plus the current sort when a column header chose a direction it lacks. */
export function sortChoices(view: IncidentView, current: IncidentListSort): IncidentListSort[] {
  const choices = VIEW_SORTS[view].map((field) => ({ field, order: FIRST_ORDER[field] }));
  const listed = choices.some((choice) => sortKey(choice) === sortKey(current));
  return listed ? choices : [...choices, current];
}

export const parseSortKey = (key: string): IncidentListSort | null => {
  const [field, order] = key.split(":");
  return isSortField(field) && isOrder(order) ? { field, order } : null;
};

const isSortField = (value: unknown): value is IncidentListSortField =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(FIRST_ORDER, value);
const isOrder = (value: unknown): value is SortOrder => value === "asc" || value === "desc";

/** A sort the view cannot show falls back to the default; "most incidents" has no other direction. */
const sortFor = (view: IncidentView, sort: IncidentListSort): IncidentListSort =>
  VIEW_SORTS[view].includes(sort.field) && sort.field !== "incidents" ? sort : defaultSort(view);

// ── State ───────────────────────────────────────────────────────────────────

export const defaultListState = (): IncidentListState => ({
  view: "active",
  severity: [],
  ai: [],
  owner: "",
  labels: {},
  alert: null,
  resolvedSince: null,
  q: "",
  sort: { ...DEFAULT_SORT },
});

/** Applies a change and drops what the new view cannot hold. */
export function changeListState(
  state: IncidentListState,
  patch: Partial<IncidentListState>,
): IncidentListState {
  const next = { ...state, ...patch };
  if (next.view !== "resolved") next.resolvedSince = null;
  // A view the reader sorted nothing in starts on its own default.
  const untouched = !patch.sort && isDefaultSort(state.sort, state.view);
  return { ...next, sort: untouched ? defaultSort(next.view) : sortFor(next.view, next.sort) };
}

/** The filters "Clear" removes; the search text is not one of them. */
export const CLEARED_FILTERS: Omit<IncidentListState, "view" | "q" | "sort"> = {
  severity: [],
  ai: [],
  owner: "",
  labels: {},
  alert: null,
  resolvedSince: null,
};

export const hasFilters = (state: IncidentListState) =>
  state.severity.length > 0 ||
  state.ai.length > 0 ||
  !!state.owner ||
  !!state.alert ||
  state.resolvedSince !== null ||
  Object.keys(state.labels).length > 0;

/** An older server knows only one status at a time, so nothing else may look applied. */
export const legacyListState = (state: IncidentListState): IncidentListState => ({
  ...defaultListState(),
  view: state.view !== "recurring" && VIEW_STATUSES[state.view].length === 1 ? state.view : "all",
  sort: { field: "last_alert", order: "desc" },
});

// ── URL ─────────────────────────────────────────────────────────────────────

export const LIST_PARAMS = [
  "status",
  "view",
  "severity",
  "ai",
  "owner",
  "labels",
  "alert",
  "alert_name",
  "resolved_since",
  "q",
  "sort",
  "order",
] as const;

export const hasListParams = (query: LocationQuery) =>
  LIST_PARAMS.some((param) => query[param] !== undefined);

const textOf = (value: LocationQuery[string] | undefined) => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first.trim() : "";
};

/** `{"key":["value"]}`; anything else in it is ignored. */
export function parseLabels(text: string): Record<string, string[]> {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const labels: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const values = (Array.isArray(value) ? value : [value]).filter(
      (each): each is string => typeof each === "string" && each !== "",
    );
    if (values.length) labels[key] = [...new Set(values)];
  }
  return labels;
}

const microsOf = (text: string) => (/^[1-9]\d{0,15}$/.test(text) ? Number(text) : null);

/** Reads the filters of a link; values this build does not know are ignored. */
export function parseListQuery(query: LocationQuery): IncidentListState {
  const status = textOf(query.status);
  const statusView = STATUS_VIEWS.find((view) => view === status) ?? "active";
  const view = textOf(query.view) === "recurring" ? "recurring" : statusView;
  const field = textOf(query.sort);
  const order = textOf(query.order);
  const sort = isSortField(field)
    ? { field, order: isOrder(order) ? order : FIRST_ORDER[field] }
    : defaultSort(view);
  const alert = textOf(query.alert);
  return changeListState(defaultListState(), {
    view,
    severity: readFilterKeys(query.severity, (key): key is IncidentSeverity =>
      SEVERITIES.some((severity) => severity === key),
    ),
    ai: readFilterKeys(query.ai, (key): key is IncidentAiFilter =>
      AI_FILTERS.some((filter) => filter === key),
    ),
    owner: textOf(query.owner),
    labels: parseLabels(textOf(query.labels)),
    alert: alert ? { id: alert, name: textOf(query.alert_name) || alert } : null,
    resolvedSince: microsOf(textOf(query.resolved_since)),
    q: textOf(query.q),
    sort,
  });
}

/** The state as URL params; defaults are left out, so a plain list keeps a plain URL. */
export function listStateToQuery(state: IncidentListState): Record<string, string> {
  const query: Record<string, string | undefined> = {
    status: ["active", "recurring"].includes(state.view) ? undefined : state.view,
    view: state.view === "recurring" ? "recurring" : undefined,
    severity: filterKeysToQuery(state.severity),
    ai: filterKeysToQuery(state.ai),
    owner: state.owner || undefined,
    labels: Object.keys(state.labels).length ? JSON.stringify(state.labels) : undefined,
    alert: state.alert?.id,
    alert_name: state.alert?.name,
    resolved_since: state.resolvedSince === null ? undefined : String(state.resolvedSince),
    q: state.q.trim() || undefined,
    ...(!isDefaultSort(state.sort, state.view) && {
      sort: state.sort.field,
      order: state.sort.order,
    }),
  };
  return Object.fromEntries(
    Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** Two states with the same signature show the same rows. */
export const listSignature = (state: IncidentListState) => JSON.stringify(listStateToQuery(state));

/** Puts the state in a query that may hold other pages' params, replacing any older filters. */
export function withListQuery(query: LocationQuery, state: IncidentListState): LocationQueryRaw {
  const others = Object.fromEntries(
    Object.entries(query).filter(([key]) => !LIST_PARAMS.some((param) => param === key)),
  );
  return { ...others, ...listStateToQuery(state) };
}

// ── Requests ────────────────────────────────────────────────────────────────

export interface IncidentListPage {
  page: number;
  pageSize: number;
}

const filtersOf = (state: IncidentListState): IncidentListFilters => ({
  ...(state.severity.length && { severity: state.severity }),
  ...(state.ai.length && { ai: state.ai }),
  ...(state.owner && { owner: state.owner }),
  ...(Object.keys(state.labels).length && { labels: state.labels }),
  ...(state.alert && { openingAlert: state.alert.id }),
  ...(state.resolvedSince !== null && { resolvedSince: state.resolvedSince }),
  ...(state.q.trim() && { q: state.q.trim() }),
});

const windowOf = ({ page, pageSize }: IncidentListPage) => ({
  limit: pageSize,
  offset: (page - 1) * pageSize,
});

/** The order to ask the server for; none for Recurring's own. */
const sortParams = ({ sort: { field, order } }: IncidentListState) =>
  field === "incidents" ? {} : { sort: field, order };

export function listRequest(
  state: IncidentListState,
  page: IncidentListPage,
  legacy = false,
): IncidentListQuery {
  const status = viewStatuses(state.view);
  const statusFilter = status.length ? { status } : {};
  if (legacy) return { ...statusFilter, ...windowOf(page) };
  return {
    ...statusFilter,
    ...filtersOf(state),
    ...sortParams(state),
    ...windowOf(page),
  };
}

export const recurringRequest = (
  state: IncidentListState,
  page: IncidentListPage,
): RecurringIncidentsQuery => ({
  ...filtersOf(state),
  ...(state.view === "recurring" && sortParams(state)),
  days: RECURRING_DAYS,
  ...windowOf(page),
});
