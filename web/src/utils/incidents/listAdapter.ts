import type { Incident, IncidentListParams } from "@/services/incidents";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";

export const incidentListViews = [
  "needs_response",
  "assigned_to_me",
  "my_team",
  "active",
  "resolved",
  "all",
] as const;

export type IncidentListView = (typeof incidentListViews)[number];

export type ListFacets = Pick<
  IncidentListParams,
  "assignedTo" | "ownerTeam" | "service" | "startTime" | "endTime"
>;

type ViewFilters = ListFacets & Pick<IncidentListParams, "status">;

interface ListFacetBinding {
  options: SelectOption[];
  read: (filters: ListFacets) => SelectModelValue;
  write: (value: SelectModelValue) => ListFacets;
}

interface ListWireGaps {
  phaseFilter: false | ViewFilters;
  multiTeamFilter: false | ((teamIds: string[]) => ListFacets | undefined);
  viewCounts: Partial<Record<IncidentListView, number>> | undefined;
  assigneeAnyUser: false | ListFacetBinding;
  aiOutcomeFilter: false | ListFacetBinding;
  sortUpdatedAt: false | string;
  sortImpactStart: false | string;
  defaultNeedsResponseOrder: false | string;
}

export const listWireGaps: ListWireGaps = {
  phaseFilter: false,
  multiTeamFilter: false,
  viewCounts: undefined,
  assigneeAnyUser: false,
  aiOutcomeFilter: false,
  sortUpdatedAt: false,
  sortImpactStart: false,
  defaultNeedsResponseOrder: false,
};

export const listStartedSort = listWireGaps.sortImpactStart || "first_alert_at";
export const listUpdatedSort = listWireGaps.sortUpdatedAt || undefined;

export function isV2ListSort(value?: string): value is string {
  return Boolean(
    value && (value === "severity" || value === listStartedSort || value === listUpdatedSort),
  );
}

export function listTeamFilter(teamIds: string[]): ListFacets | undefined {
  if (teamIds.length === 1) return { ownerTeam: teamIds[0] };
  return listWireGaps.multiTeamFilter ? listWireGaps.multiTeamFilter(teamIds) : undefined;
}

export function listViewFilters(view: IncidentListView, mine?: ListFacets): ViewFilters {
  switch (view) {
    case "needs_response":
      return listWireGaps.phaseFilter || { status: "active" };
    case "active":
      return { status: "active" };
    case "assigned_to_me":
      return { assignedTo: "me" };
    case "my_team":
      return mine ?? {};
    case "resolved":
      return { status: "resolved" };
    case "all":
      return {};
  }
}

export function bulkOwnsAll(rows: readonly Pick<Incident, "assigned_to">[]) {
  return rows.length > 0 && rows.every((row) => !row.assigned_to);
}
