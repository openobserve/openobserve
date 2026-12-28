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

/** The incident page's tabs, in the order the page shows them until the user drags one. */
export const DEFAULT_INCIDENT_TABS = [
  "overview",
  "incidentAnalysis",
  "alertTriggers",
  "activity",
  "serviceGraph",
  "logs",
  "metrics",
  "traces",
] as const;

export type IncidentTab = (typeof DEFAULT_INCIDENT_TABS)[number];
export type CorrelationTab = Extract<IncidentTab, "logs" | "metrics" | "traces">;

/** The two views of the AI analysis tab. */
export type AnalysisView = "analysis" | "report";

export interface IncidentTabTarget {
  tab: IncidentTab;
  view?: AnalysisView;
}

/** What `OTabs` sends when a tab is dropped next to another. */
export interface IncidentTabMove {
  from: string | number;
  to: string | number;
  before?: boolean;
}

export const TAB_TEST_IDS: Record<IncidentTab, string> = {
  overview: "incident-overview-tab",
  incidentAnalysis: "incident-analysis-tab",
  alertTriggers: "incident-alert-triggers-tab",
  activity: "incident-activity-tab",
  serviceGraph: "incident-service-map-tab",
  logs: "incident-logs-tab",
  metrics: "incident-metrics-tab",
  traces: "incident-traces-tab",
};

const TAB_ORDER_STORAGE_KEY = "o2_incident_detail_tab_order";

export const isIncidentTab = (name: unknown): name is IncidentTab =>
  DEFAULT_INCIDENT_TABS.some((tab) => tab === name);

export const isCorrelationTab = (name: unknown): name is CorrelationTab =>
  name === "logs" || name === "metrics" || name === "traces";

/** The tab a `?tab=` value opens. The Report tab became a view, so its old links still land on it. */
export const resolveTabParam = (value: unknown): IncidentTabTarget | null => {
  if (value === "report") return { tab: "incidentAnalysis", view: "report" };
  return isIncidentTab(value) ? { tab: value } : null;
};

/** The `?tab=` value that opens this tab again; the inverse of `resolveTabParam`. */
export const tabParamOf = (tab: IncidentTab, view: AnalysisView): string =>
  tab === "incidentAnalysis" && view === "report" ? "report" : tab;

/** The saved order minus unknown names; a tab added since sits after its default neighbour, or first. */
export const loadIncidentTabOrder = (): IncidentTab[] => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TAB_ORDER_STORAGE_KEY) ?? "[]");
    if (Array.isArray(saved)) {
      const order = [...new Set(saved.filter(isIncidentTab))];
      DEFAULT_INCIDENT_TABS.forEach((tab, i) => {
        if (order.includes(tab)) return;
        const after = i > 0 ? order.indexOf(DEFAULT_INCIDENT_TABS[i - 1]) : -1;
        order.splice(i === 0 ? 0 : after < 0 ? order.length : after + 1, 0, tab);
      });
      return order;
    }
  } catch {
    // Unreadable: the default order stands.
  }
  return [...DEFAULT_INCIDENT_TABS];
};

export const saveIncidentTabOrder = (order: IncidentTab[]): void => {
  try {
    localStorage.setItem(TAB_ORDER_STORAGE_KEY, JSON.stringify(order));
  } catch {
    // Storage is unavailable: the order still applies until reload.
  }
};

/** The order after a drop, or null when the drop changes nothing. */
export const reorderIncidentTabs = (
  order: IncidentTab[],
  { from, to, before = true }: IncidentTabMove,
): IncidentTab[] | null => {
  if (from === to || !isIncidentTab(from)) return null;
  const next = order.filter((tab) => tab !== from);
  const target = next.findIndex((tab) => tab === to);
  if (target === -1) return null;
  next.splice(before ? target : target + 1, 0, from);
  return next;
};
