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
import { traceWindows } from "./traceWindows";

const HOUR = 3_600_000_000;
const whole = { startTime: 0, endTime: 10 * HOUR };
const firing = (fired_at: number) => ({ alert_id: "a", fired_at, labels: {} });

describe("traceWindows", () => {
  it("offers only the whole incident without a firing", () => {
    expect([...traceWindows([], whole).keys()]).toEqual(["whole"]);
  });

  it("offers an hour around the first and the last firing, once when they are one", () => {
    expect([...traceWindows([firing(5 * HOUR)], whole).keys()]).toEqual(["whole", "first"]);
    const windows = traceWindows([firing(8 * HOUR), firing(2 * HOUR)], whole);
    expect(windows.get("first")).toEqual({ startTime: HOUR, endTime: 3 * HOUR });
    expect(windows.get("last")).toEqual({ startTime: 7 * HOUR, endTime: 9 * HOUR });
  });
});
