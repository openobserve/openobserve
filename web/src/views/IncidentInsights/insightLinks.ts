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

import type { RouteLocationRaw } from "vue-router";
import type { IncidentInsights, IncidentLabelCount } from "@/services/incidentInsights";
import type { Incident, IncidentAiFilter, IncidentSortField } from "@/services/incidents";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";

/** What a number on the Insights page narrows the incident list to. */
export interface IncidentListLink {
  /** `active` is open or acknowledged, which is what every open count here means. */
  status: "active" | "acknowledged" | "resolved";
  severity?: Incident["severity"];
  ai?: IncidentAiFilter;
  owner?: string;
  labels?: Record<string, string[]>;
  /** The alert that opened the incidents, and the name to show for it. */
  alert?: string;
  alert_name?: string;
  /** µs */
  resolved_since?: number;
  sort?: IncidentSortField;
  order?: "asc" | "desc";
  view?: "recurring";
}

/** The list with these filters only: `status` is always sent, so the list never restores older ones. */
export const incidentListRoute = (org: string, link: IncidentListLink): RouteLocationRaw => {
  const { labels, ...rest } = link;
  const filters = Object.fromEntries(
    Object.entries(rest)
      .filter(([, value]) => !!value)
      .map(([key, value]) => [key, String(value)]),
  );
  return {
    name: "incidentList",
    query: {
      org_identifier: org,
      ...filters,
      ...(labels ? { labels: JSON.stringify(labels) } : {}),
    },
  };
};

export const incidentDetailRoute = (org: string, id: string): RouteLocationRaw => ({
  name: "incidentDetail",
  params: { id },
  query: { org_identifier: org },
});

/** The label that holds this cluster on most open incidents, for counts that come without its name. */
export function clusterLabelKey(
  labels: readonly IncidentLabelCount[] | undefined,
  cluster: string,
): string | null {
  const best = (labels ?? [])
    .filter((label) => label.value === cluster && /cluster/i.test(label.key))
    .reduce<IncidentLabelCount | null>(
      (top, label) => (!top || label.count > top.count ? label : top),
      null,
    );
  return best?.key ?? null;
}

export interface RankedRow {
  id: string;
  name: I18nText;
  count: number;
  /** Absent when the list has nothing to find the row by. */
  to?: RouteLocationRaw;
}

export const alertRows = (
  t: TranslateFn,
  org: string,
  open: IncidentInsights["open"],
): RankedRow[] =>
  open.by_alert.map(({ alert_id, alert_name, count }) => {
    const name = alert_name ? raw(alert_name) : t("alerts.incidents.v8.insights.unnamedAlert");
    const link = { status: "active", alert: alert_id, alert_name: name } as const;
    return { id: alert_id, name, count, to: incidentListRoute(org, link) };
  });

export const clusterRows = (
  org: string,
  open: IncidentInsights["open"],
  labels: readonly IncidentLabelCount[] | undefined,
): RankedRow[] =>
  open.by_cluster.map(({ cluster, count, key: sentKey }) => {
    const key = sentKey || clusterLabelKey(labels, cluster);
    return {
      id: cluster,
      name: raw(cluster),
      count,
      to: key
        ? incidentListRoute(org, { status: "active", labels: { [key]: [cluster] } })
        : undefined,
    };
  });
