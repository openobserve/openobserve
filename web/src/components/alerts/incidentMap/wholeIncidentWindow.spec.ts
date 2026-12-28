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
import { wholeIncidentWindow } from "./wholeIncidentWindow";

const MIN = 60_000_000;

describe("wholeIncidentWindow", () => {
  it("runs from the first firing to now while the incident is not resolved", () => {
    expect(
      wholeIncidentWindow({ status: "acknowledged", first_alert_at: 10 * MIN }, 70 * MIN),
    ).toEqual({ startTime: 10 * MIN, endTime: 70 * MIN });
  });

  it("stops where the incident was resolved", () => {
    const resolved = { status: "resolved", first_alert_at: 10 * MIN, resolved_at: 40 * MIN };
    expect(wholeIncidentWindow(resolved, 999 * MIN).endTime).toBe(40 * MIN);
  });

  it("is never shorter than the map's own window", () => {
    const short = { status: "resolved", first_alert_at: 10 * MIN, resolved_at: 11 * MIN };
    expect(wholeIncidentWindow(short, 999 * MIN).endTime).toBe(25 * MIN);
    expect(
      wholeIncidentWindow({ status: "resolved", first_alert_at: 10 * MIN }, 999 * MIN).endTime,
    ).toBe(25 * MIN);
  });
});
