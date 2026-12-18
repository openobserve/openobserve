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

import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ model: 0 }));
vi.mock("@/utils/rum/productAnalyticsModel", async (importOriginal) => {
  loads.model++;
  return await importOriginal();
});

// The imports pull in large modules, which can outlast the default limit on a busy runner.
describe("productAnalyticsFilterFields", { timeout: 30000 }, () => {
  it("lets the shared filter bar validate without loading the analytics model", async () => {
    const { FILTER_PROFILES } = await import("@/components/filterBar/filterProfiles");
    expect(FILTER_PROFILES).toBeTruthy();
    await import("@/components/rum/productAnalytics/AppSettings.schema");
    expect(loads.model).toBe(0);
  });

  it("is the same code the analytics model exports", async () => {
    const fields = await import("./productAnalyticsFilterFields");
    const model = await import("./productAnalyticsModel");
    expect(model.regexProblem).toBe(fields.regexProblem);
    expect(model.isFilterColumn).toBe(fields.isFilterColumn);
    expect(model.FILTER_FIELDS).toBe(fields.FILTER_FIELDS);
    expect(model.MAX_KEY_LENGTH).toBe(1024);
    expect(model.MAX_REGEX_LENGTH).toBe(256);
    expect(fields.isFilterColumn("http_status")).toBe(true);
    expect(fields.isFilterColumn("env")).toBe(false);
    expect(fields.regexProblem("(?=a)")).toBe("unsupported");
    expect(loads.model).toBe(1);
  });
});
