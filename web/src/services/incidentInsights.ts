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

import http from "./http";
import {
  incidentFilterParams,
  type Incident,
  type IncidentAiFilter,
  type IncidentListFilters,
  type IncidentRecordedCause,
  type IncidentSortField,
} from "./incidents";

/** One label the filter can offer, with how many incidents carry it. */
export interface IncidentLabelCount {
  key: string;
  value: string;
  count: number;
}

export interface IncidentLabelsResponse {
  labels: IncidentLabelCount[];
  /** Only a capped number of alerts was read, so labels may be missing. */
  cut: boolean;
}

/** Incidents that the same alert opened on the same target. */
export interface RecurringIncidentGroup {
  /** The newest of them. */
  incident: Incident;
  count: number;
  opening_alert_id: string;
  last_cause: IncidentRecordedCause | null;
}

export interface RecurringIncidentsResponse {
  groups: RecurringIncidentGroup[];
  total: number;
  /** Groups by their newest incident's severity; a server without it takes no `sort` either. */
  severity_counts?: Partial<Record<Incident["severity"], number>>;
  /** Only a capped number of alerts was read for the label filter, so groups may be missing. */
  labels_cut?: boolean;
}

export interface RecurringIncidentsQuery extends IncidentListFilters {
  /** Of the newest incidents; the groups with most incidents come first without it. */
  sort?: IncidentSortField;
  order?: "asc" | "desc";
  days?: number;
  limit?: number;
  offset?: number;
}

export type IncidentInsightsDays = 7 | 30 | 90;

/** `GET …/incidents/insights`. Times are µs. */
export interface IncidentInsights {
  from: number;
  to: number;
  open: {
    total: number;
    unowned: number;
    acknowledged: number;
    by_severity: Partial<Record<Incident["severity"], number>>;
    by_ai: Record<IncidentAiFilter, number>;
    by_alert: { alert_id: string; alert_name: string | null; count: number }[];
    /** `key` is the label that holds the cluster, when the server says it. */
    by_cluster: { cluster: string; count: number; key?: string }[];
    /** Only the newest open incidents were read for their cluster. */
    by_cluster_cut?: boolean;
    longest: {
      id: string;
      title: string | null;
      severity: Incident["severity"];
      created_at: number;
    }[];
  };
  new_per_day: { day_start: number; count: number }[];
  /** `total` is the other three together. */
  resolved: { total: number; automatic: number; by_person: number; not_recorded: number };
}

const base = (org: string) => `/api/v2/${org}/alerts/incidents`;

const incidentInsights = {
  /** The labels carried by incidents in these statuses; none asks for every status. */
  labels: (org_identifier: string, status: Incident["status"][] = []) =>
    http().get<IncidentLabelsResponse>(`${base(org_identifier)}/labels`, {
      params: status.length ? { status: status.join(",") } : {},
    }),

  recurring: (org_identifier: string, query: RecurringIncidentsQuery = {}) =>
    http().get<RecurringIncidentsResponse>(`${base(org_identifier)}/recurring`, {
      params: {
        ...incidentFilterParams(query),
        ...(query.sort && { sort: query.sort, order: query.order }),
        days: query.days ?? 30,
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
      },
    }),

  insights: (org_identifier: string, days: IncidentInsightsDays = 30) =>
    http().get<IncidentInsights>(`${base(org_identifier)}/insights`, { params: { days } }),
};

export default incidentInsights;
