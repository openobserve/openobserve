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

import { describe, it, expect, vi } from "vitest";

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "false", isCloud: "false" },
}));

import { featureLockedLocation } from "@/utils/enterpriseFeatures";

describe("featureLockedLocation", () => {
  const from = { query: { org_identifier: "acme" } };

  it("targets the top-level locked route without a matched record", () => {
    expect(featureLockedLocation("rbac", from, "nav")).toEqual({
      name: "enterpriseFeatureLocked",
      query: { feature: "rbac", org_identifier: "acme", source: "nav" },
    });
  });

  it("falls back to the top-level route when no matched record names a locked child", () => {
    const location = featureLockedLocation("rbac", { ...from, matched: [{ meta: {} }] });
    expect(location.name).toBe("enterpriseFeatureLocked");
  });

  it("targets the embedded locked route of a section whose rail lists the feature", () => {
    const matched = [
      { meta: { lockedRouteName: "iamFeatureLocked", lockedFeatureKeys: ["rbac"] } },
      { meta: {} },
    ];
    expect(featureLockedLocation("rbac", { ...from, matched }, "rail")).toEqual({
      name: "iamFeatureLocked",
      query: { feature: "rbac", org_identifier: "acme", source: "rail" },
    });
  });

  it("uses the top-level route for a feature the current section does not list", () => {
    const matched = [
      { meta: { lockedRouteName: "settingsFeatureLocked", lockedFeatureKeys: ["nodes"] } },
    ];
    expect(featureLockedLocation("rbac", { ...from, matched }, "nav").name).toBe(
      "enterpriseFeatureLocked",
    );
  });

  it("uses the top-level route when the section declares no feature keys", () => {
    const matched = [{ meta: { lockedRouteName: "aiFeatureLocked" } }];
    expect(featureLockedLocation("rbac", { ...from, matched }).name).toBe(
      "enterpriseFeatureLocked",
    );
  });

  it("drops a view query from the page being left", () => {
    const withView = { ...from, query: { ...from.query, view: "other" } };
    expect(featureLockedLocation("rbac", withView).query).not.toHaveProperty("view");
  });
});
