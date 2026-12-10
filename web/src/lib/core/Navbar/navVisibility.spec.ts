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
import { visibleNavChildren } from "./navVisibility";
import type { NavGateContext, SubnavChild } from "./ONavbar.types";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";

const oss = { isEnterprise: false, isCloud: false, rbac: true };
const context = {
  hiddenMenus: new Set<string>(),
  features: { workflows: "locked" },
} as unknown as NavGateContext;
const children: SubnavChild[] = [
  { titleKey: "menu.workflows", icon: "schema", name: "workflows", feature: "workflows" },
  { titleKey: "menu.streams", icon: "table", name: "logstreams" },
];
const visible = (featureContext = oss) =>
  visibleNavChildren(children, context, featureContext, () => true);

describe("visibleNavChildren license locks", () => {
  beforeEach(() => {
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
  });

  it("keeps a license-locked child with its lock while the switch is off", () => {
    expect(visible().map((c) => [c.name, c.licenseLocked])).toEqual([
      ["workflows", true],
      ["logstreams", undefined],
    ]);
  });

  it("drops a license-locked child on OSS while the switch is on", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(visible().map((c) => c.name)).toEqual(["logstreams"]);
  });

  it("keeps the lock on Enterprise and Cloud with the switch on", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(visible({ ...oss, isEnterprise: true })[0]).toMatchObject({ licenseLocked: true });
    expect(visible({ ...oss, isCloud: true })[0]).toMatchObject({ licenseLocked: true });
  });
});
