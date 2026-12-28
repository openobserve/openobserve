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

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "false", isCloud: "false" } }));

import { editionSection, OPEN_SECTION } from "@/utils/sectionAccess";
import type { FeatureAccess } from "@/utils/enterpriseFeatures";
import { raw } from "@/types/i18n";

const allowed: FeatureAccess = {
  allowed: true,
  visible: true,
  message: raw(""),
  ctaRelevant: true,
};
const denied: FeatureAccess = {
  allowed: false,
  visible: true,
  message: raw("upgrade"),
  ctaRelevant: true,
};

describe("OPEN_SECTION", () => {
  it("is visible with no lock fields", () => {
    expect(OPEN_SECTION).toEqual({ visible: true });
  });
});

describe("editionSection", () => {
  it("takes visibility from the caller, not from the edition gate", () => {
    expect(editionSection(allowed, false).visible).toBe(false);
    expect(editionSection(denied, true).visible).toBe(true);
  });

  it("locks only when the edition gate denies, carrying its message", () => {
    expect(editionSection(allowed, true)).toEqual({
      visible: true,
      locked: false,
      lockedMessage: "",
    });
    expect(editionSection(denied, true)).toEqual({
      visible: true,
      locked: true,
      lockedMessage: "upgrade",
    });
  });

  it("leaves licenseLocked off unless the caller passes it, false included", () => {
    expect("licenseLocked" in editionSection(allowed, true)).toBe(false);
    expect(editionSection(allowed, true, false).licenseLocked).toBe(false);
    expect(editionSection(allowed, true, true).licenseLocked).toBe(true);
  });
});
