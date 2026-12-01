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
import { canMoveIncident, canUnmergeIncident } from "./incidentMoves";

describe("incident move permissions", () => {
  it.each([
    ["open", true, true],
    ["mitigated", true, true],
    ["resolved", false, false],
    ["merged_away", false, false],
  ] as const)("guards merge, split, and target unmerge when %s", (phase, move, unmerge) => {
    expect(canMoveIncident({ phase })).toBe(move);
    expect(canUnmergeIncident({ phase: "merged_away" }, { phase })).toBe(unmerge);
  });

  it("shows Unmerge on a merged-away source only while its target is eligible", () => {
    const source = { phase: "merged_away" } as const;
    expect(canUnmergeIncident(source, { phase: "open" })).toBe(true);
    expect(canUnmergeIncident(source, { phase: "mitigated" })).toBe(true);
    expect(canUnmergeIncident(source, undefined)).toBe(false);
    expect(canUnmergeIncident({ phase: "resolved" }, { phase: "open" })).toBe(false);
    expect(canUnmergeIncident({ ...source, archived_at: 1 }, { phase: "open" })).toBe(false);
    expect(canUnmergeIncident(source, { phase: "open", security_case: true })).toBe(false);
    expect(canMoveIncident({ phase: "mitigated", security_case: true })).toBe(false);
  });
});
