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

import { isAiFactoryLicensed } from "./licence";

describe("isAiFactoryLicensed", () => {
  it("is true only when the backend reports the feature enabled", () => {
    expect(isAiFactoryLicensed({ ai_factory: "enabled" })).toBe(true);
  });

  it("is false when locked, hidden or not named at all", () => {
    expect(isAiFactoryLicensed({ ai_factory: "locked" })).toBe(false);
    expect(isAiFactoryLicensed({ ai_factory: "hidden" })).toBe(false);
    expect(isAiFactoryLicensed({})).toBe(false);
    expect(isAiFactoryLicensed(undefined)).toBe(false);
  });
});
