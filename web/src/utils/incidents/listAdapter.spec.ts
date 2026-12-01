import { describe, expect, it } from "vitest";
import { listNewRows, listViewParams, type IncidentListView } from "./listAdapter";

describe("incident list wire parameters", () => {
  it.each<[IncidentListView, ReturnType<typeof listViewParams>]>([
    ["needs_response", { phase: "open", sort: "needs_response", viewCounts: true }],
    ["assigned_to_me", { phase: "open,mitigated", assignedTo: "me", viewCounts: true }],
    ["my_team", { phase: "open,mitigated", ownerTeam: "mine", viewCounts: true }],
    ["active", { phase: "open,mitigated", viewCounts: true }],
    ["resolved", { phase: "resolved", viewCounts: true }],
    ["all", { viewCounts: true }],
  ])("uses server view filters for %s", (view, params) => {
    expect(listViewParams(view)).toEqual(params);
  });

  it.each(["impact_start_at", "updated_at"])("sorts by %s on the server", (column) => {
    expect(listViewParams("needs_response", column, "desc").sort).toBe(`${column}:desc`);
    expect(listViewParams("all", column, "asc").sort).toBe(`${column}:asc`);
  });

  it("keeps the first appearance of each id across cursor pages", () => {
    const first = [{ id: "a", title: "Original" }];
    const next = [
      { id: "a", title: "Updated" },
      { id: "b", title: "Second" },
      { id: "b", title: "Another duplicate" },
      { id: "c", title: "Third" },
    ];

    expect(
      listNewRows(
        next,
        first.map((row) => row.id),
      ),
    ).toEqual([next[1], next[3]]);
    expect(listNewRows([first[0], ...next])).toEqual([first[0], next[1], next[3]]);
  });
});
