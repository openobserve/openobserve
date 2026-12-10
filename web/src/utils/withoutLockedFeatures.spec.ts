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

import { beforeEach, describe, expect, it } from "vitest";
import { withoutLockedFeatures } from "@/utils/withoutLockedFeatures";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import type { FeatureStates } from "@/utils/featureGate";

const oss = { isEnterprise: false, isCloud: false, rbac: true };
const features: FeatureStates = { alerts: "locked", logs: "enabled", rum: "hidden" };

describe("withoutLockedFeatures", () => {
  beforeEach(() => {
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
  });

  it("returns the map untouched when the switch is off", () => {
    expect(withoutLockedFeatures(features, oss)).toBe(features);
  });

  it("turns locked into hidden on OSS when the switch is on", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(withoutLockedFeatures(features, oss)).toEqual({
      alerts: "hidden",
      logs: "enabled",
      rum: "hidden",
    });
  });

  it("leaves Enterprise and Cloud untouched", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(withoutLockedFeatures(features, { ...oss, isEnterprise: true })).toBe(features);
    expect(withoutLockedFeatures(features, { ...oss, isCloud: true })).toBe(features);
  });

  it("passes an absent map through", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(withoutLockedFeatures(undefined, oss)).toBeUndefined();
  });
});
