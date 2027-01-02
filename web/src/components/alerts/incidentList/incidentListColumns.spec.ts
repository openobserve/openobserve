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

import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import {
  TABLE_ID,
  headerSort,
  incidentColumns,
  severityRail,
  showLockedColumns,
  type ColumnOptions,
} from "./incidentListColumns";

const t = i18n.global.t as TranslateFn;
const columns = (options: Partial<ColumnOptions> = {}) =>
  incidentColumns(t, {
    view: "active",
    panelOpen: false,
    calibration: true,
    autoResolve: false,
    ...options,
  });
const ids = (options?: Partial<ColumnOptions>) => columns(options).map((column) => column.id);

describe("incidentColumns", () => {
  it("shows each view its own columns", () => {
    expect(ids()).toEqual([
      "title",
      "severity",
      "status",
      "ai_analysis",
      "owner",
      "firings",
      "dimensions",
      "actions",
    ]);
    expect(ids({ view: "acknowledged" })).toEqual(ids());
    expect(ids({ view: "resolved" })).toEqual(expect.arrayContaining(["reason", "resolved"]));
    expect(ids({ view: "recurring" })).toEqual(
      expect.arrayContaining(["incidents", "last_cause", "calibration", "last_firing"]),
    );
  });

  it("leaves calibration out when it is off or refused", () => {
    expect(ids({ view: "recurring", calibration: false })).not.toContain("calibration");
  });

  it("keeps four columns beside the open panel", () => {
    expect(ids({ view: "resolved", panelOpen: true })).toEqual([
      "title",
      "severity",
      "ai_analysis",
      "actions",
    ]);
  });

  it("never offers to hide Incident, Severity or Actions", () => {
    const locked = columns()
      .filter((column) => !column.hideable)
      .map((column) => column.id);
    expect(locked).toEqual(["title", "severity", "actions"]);
  });

  it("sizes the actions for the triage button and sorts nothing in Recurring", () => {
    const actions = columns({ autoResolve: true }).find((column) => column.id === "actions");
    expect(actions?.meta?.actionCount).toBe(3);
    expect(columns({ view: "recurring" }).some((column) => column.sortable)).toBe(false);
  });
});

describe("headerSort", () => {
  it("starts in the field's natural direction, flips, then returns to the default", () => {
    const first = headerSort({ field: "severity", order: "asc" }, "last_alert");
    const second = headerSort(first, "");
    const third = headerSort(second, "last_alert");

    expect(first).toEqual({ field: "last_alert", order: "desc" });
    expect(second).toEqual({ field: "last_alert", order: "asc" });
    expect(third).toEqual({ field: "severity", order: "asc" });
  });

  it("flips the default severity sort", () => {
    expect(headerSort({ field: "severity", order: "asc" }, "severity")).toEqual({
      field: "severity",
      order: "desc",
    });
  });
});

describe("severityRail", () => {
  it("is green once resolved, else the severity's colour", () => {
    expect(severityRail({ severity: "P1", status: "resolved" }).boxShadow).toContain("success");
    expect(severityRail({ severity: "P1", status: "open" }).boxShadow).toContain("error");
    expect(severityRail({ severity: "P4", status: "open" }).boxShadow).toContain("blue");
  });
});

describe("showLockedColumns", () => {
  const KEY = "o2-tables-column-state-v1";
  const saved = () => JSON.parse(localStorage.getItem(KEY) ?? "{}")[TABLE_ID];
  afterEach(() => localStorage.removeItem(KEY));

  it("brings back a column that can no longer be hidden and keeps the other choices", () => {
    const table = { sizes: { title: 300 }, visibility: { title: false, status: false } };
    localStorage.setItem(KEY, JSON.stringify({ [TABLE_ID]: table }));

    showLockedColumns();

    expect(saved()).toEqual({ sizes: { title: 300 }, visibility: { status: false } });
  });

  it("writes nothing when there is nothing to repair", () => {
    showLockedColumns();
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
