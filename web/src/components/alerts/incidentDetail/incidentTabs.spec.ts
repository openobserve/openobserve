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

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_INCIDENT_TABS,
  isCorrelationTab,
  loadIncidentTabOrder,
  reorderIncidentTabs,
  resolveTabParam,
  saveIncidentTabOrder,
} from "./incidentTabs";

const KEY = "o2_incident_detail_tab_order";

describe("incidentTabs", () => {
  beforeEach(() => localStorage.clear());

  it("opens on Overview when no order was saved", () => {
    expect(loadIncidentTabOrder()).toEqual([
      "overview",
      "incidentAnalysis",
      "alertTriggers",
      "activity",
      "serviceGraph",
      "logs",
      "metrics",
      "traces",
    ]);
  });

  it("keeps an order saved before the Report tab became a view", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([
        "incidentAnalysis",
        "report",
        "overview",
        "activity",
        "serviceGraph",
        "alertTriggers",
        "logs",
        "metrics",
        "traces",
      ]),
    );
    expect(loadIncidentTabOrder()).toEqual([
      "incidentAnalysis",
      "overview",
      "activity",
      "serviceGraph",
      "alertTriggers",
      "logs",
      "metrics",
      "traces",
    ]);
  });

  it("puts a tab the saved order lacks after its default neighbour, and Overview first", () => {
    localStorage.setItem(KEY, JSON.stringify(["traces", "traces", "incidentAnalysis", "gone", 4]));
    expect(loadIncidentTabOrder()).toEqual([
      "overview",
      "traces",
      "incidentAnalysis",
      "alertTriggers",
      "activity",
      "serviceGraph",
      "logs",
      "metrics",
    ]);
  });

  it("falls back to the default order when the saved one cannot be read", () => {
    localStorage.setItem(KEY, "{oops");
    expect(loadIncidentTabOrder()).toEqual([...DEFAULT_INCIDENT_TABS]);
    localStorage.setItem(KEY, '{"a":1}');
    expect(loadIncidentTabOrder()).toEqual([...DEFAULT_INCIDENT_TABS]);
  });

  it("reads back the order it saved, and survives storage that refuses", () => {
    const order = [...DEFAULT_INCIDENT_TABS].reverse();
    saveIncidentTabOrder(order);
    expect(loadIncidentTabOrder()).toEqual(order);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    expect(() => saveIncidentTabOrder(order)).not.toThrow();
    setItem.mockRestore();
  });

  it("moves a tab before or after the one it was dropped on", () => {
    const order = [...DEFAULT_INCIDENT_TABS];
    expect(reorderIncidentTabs(order, { from: "logs", to: "overview" })?.[0]).toBe("logs");
    expect(
      reorderIncidentTabs(order, { from: "overview", to: "traces", before: false })?.at(-1),
    ).toBe("overview");
    expect(reorderIncidentTabs(order, { from: "logs", to: "logs" })).toBeNull();
    expect(reorderIncidentTabs(order, { from: "logs", to: "gone" })).toBeNull();
    expect(reorderIncidentTabs(order, { from: "gone", to: "logs" })).toBeNull();
  });

  it("resolves a tab link, and an old Report link to the analysis in Report view", () => {
    expect(resolveTabParam("logs")).toEqual({ tab: "logs" });
    expect(resolveTabParam("report")).toEqual({ tab: "incidentAnalysis", view: "report" });
    expect(resolveTabParam("nope")).toBeNull();
    expect(resolveTabParam(["logs"])).toBeNull();
    expect(resolveTabParam(undefined)).toBeNull();
  });

  it("names the three correlation tabs", () => {
    expect(DEFAULT_INCIDENT_TABS.filter(isCorrelationTab)).toEqual(["logs", "metrics", "traces"]);
  });
});
