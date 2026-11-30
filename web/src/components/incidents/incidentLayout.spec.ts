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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { incidentLayoutKey, readIncidentLayout, saveIncidentLayout } from "./incidentLayout";

describe("incident layouts", () => {
  const key = (incident: number, user = "viewer") =>
    incidentLayoutKey("org", user, String(incident));

  beforeEach(() => {
    window.sessionStorage.clear();
    vi.spyOn(window, "localStorage", "get").mockReturnValue(window.sessionStorage);
  });

  afterEach(() => vi.restoreAllMocks());

  it("keeps 50 layouts and evicts the least recently used one", () => {
    for (let incident = 0; incident < 50; incident++) {
      saveIncidentLayout(key(incident), { impact: "line" });
    }
    expect(readIncidentLayout(key(0))).toEqual({ impact: "line" });
    saveIncidentLayout(key(50), { impact: "expanded" });

    const storage = window.sessionStorage;
    expect(storage.getItem(key(0))).toBeTruthy();
    expect(storage.getItem(key(1))).toBeNull();
    expect(storage.getItem(key(2))).toBeTruthy();
    expect(storage.getItem(key(50))).toBeTruthy();
    const index: unknown = JSON.parse(storage.getItem("o2_incident_layout_index") ?? "[]");
    expect(index).toHaveLength(50);
  });

  it("isolates viewers and removes an override on reset", () => {
    saveIncidentLayout(key(1), { impact: "line" });
    expect(readIncidentLayout(key(1, "another-viewer"))).toEqual({});
    saveIncidentLayout(key(1), {});
    expect(readIncidentLayout(key(1))).toEqual({});
  });

  it("uses the default layout when storage is blocked", () => {
    const storage = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    try {
      expect(readIncidentLayout(key(1))).toEqual({});
      expect(() => saveIncidentLayout(key(1), { impact: "expanded" })).not.toThrow();
    } finally {
      storage.mockRestore();
    }
  });
});
