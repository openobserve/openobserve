import type { Incident, IncidentListParams } from "@/services/incidents";

export const incidentListViews = [
  "needs_response",
  "assigned_to_me",
  "my_team",
  "active",
  "resolved",
  "all",
  "archived",
] as const;

export type IncidentListView = (typeof incidentListViews)[number];

export type ListFacets = Pick<
  IncidentListParams,
  "assignedTo" | "ownerTeam" | "service" | "startTime" | "endTime" | "aiOutcome" | "type" | "fields"
>;

type ViewFilters = Pick<IncidentListParams, "phase" | "assignedTo" | "ownerTeam" | "archived">;

const activePhase = "open,mitigated";
const viewFilters: Record<IncidentListView, ViewFilters> = {
  needs_response: { phase: "open" },
  assigned_to_me: { phase: activePhase, assignedTo: "me" },
  my_team: { phase: activePhase, ownerTeam: "mine" },
  active: { phase: activePhase },
  resolved: { phase: "resolved" },
  all: {},
  archived: { archived: "only" },
};

export const listStartedSort = "impact_start_at";
export const listUpdatedSort = "updated_at";

export function isV2ListSort(value?: string): value is string {
  return value === "severity" || value === listStartedSort || value === listUpdatedSort;
}

export function listViewParams(
  view: IncidentListView,
  sortBy?: string,
  order: "asc" | "desc" = "asc",
): ViewFilters & Pick<IncidentListParams, "sort" | "viewCounts"> {
  const params = { ...viewFilters[view], viewCounts: true };
  if (isV2ListSort(sortBy)) return { ...params, sort: `${sortBy}:${order}` };
  if (view === "needs_response") return { ...params, sort: "needs_response" };
  return params;
}

export function listNewRows<T extends Pick<Incident, "id">>(
  rows: readonly T[],
  previousIds: readonly string[] = [],
): T[] {
  const seen = new Set(previousIds);
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

export function bulkOwnsAll(rows: readonly Pick<Incident, "assigned_to">[]) {
  return rows.length > 0 && rows.every((row) => !row.assigned_to);
}
