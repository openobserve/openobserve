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

import { describe, expect, it } from "vitest";
import { dependenciesOf } from "./dependencies";
import { FIXTURES } from "./__fixtures__/apiObjects";

const objectOf = (type: string, index = 0) =>
  FIXTURES[type][index].detail ?? FIXTURES[type][index].row;

describe("dependenciesOf", () => {
  it("alert: destinations, template and folder", () => {
    expect(
      dependenciesOf("alert", objectOf("alert"), { id: "x", name: "x", folder: "team_alerts" }),
    ).toEqual([
      { type: "alert_destination", id: "slack-platform" },
      { type: "alert_destination", id: "oncall-email" },
      { type: "alert_template", id: "slack" },
      { type: "folder", id: "alerts/team_alerts" },
    ]);
  });

  it("alert: an SLO alert also needs its SLO, and the default folder is never a dependency", () => {
    const deps = dependenciesOf("alert", objectOf("alert", 2), {
      id: "x",
      name: "x",
      folder: "default",
    });
    expect(deps).toContainEqual({ type: "slo", id: "slo0001" });
    expect(deps.some((d) => d.type === "folder")).toBe(false);
  });

  it("composite_alert: member alerts", () => {
    const deps = dependenciesOf("composite_alert", objectOf("composite_alert"), {
      id: "c",
      name: "c",
    });
    expect(deps).toContainEqual({ type: "alert", id: "2fXkZ8QlmNbYcV1pR3sT" });
    expect(deps).toContainEqual({ type: "alert", id: "3gYlA9RmnOcZdW2qS4tU" });
  });

  it("dashboard: its folder; destination: its template", () => {
    expect(
      dependenciesOf("dashboard", { folder_id: "7123abcdef" }, { id: "d", name: "d" }),
    ).toEqual([{ type: "folder", id: "dashboards/7123abcdef" }]);
    expect(
      dependenciesOf("alert_destination", objectOf("alert_destination"), { id: "s", name: "s" }),
    ).toEqual([{ type: "alert_template", id: "slack" }]);
  });

  it("pipeline: functions and pipeline destinations", () => {
    expect(dependenciesOf("pipeline", objectOf("pipeline"), { id: "p", name: "p" })).toEqual([
      { type: "function", id: "redact_email" },
      { type: "pipeline_destination", id: "splunk" },
    ]);
  });

  it("a type that references nothing has no dependencies", () => {
    expect(
      dependenciesOf("regex_pattern", objectOf("regex_pattern"), { id: "r", name: "r" }),
    ).toEqual([]);
  });
});
