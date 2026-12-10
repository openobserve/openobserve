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

const routeGuard = vi.hoisted(() => vi.fn());
vi.mock("@/utils/zincutils", () => ({ routeGuard }));

import { embeddedLockedRoute } from "./embeddedLockedRoute";

describe("embeddedLockedRoute", () => {
  it("is a lazy `locked` child with the given name and the locked-page title", () => {
    const route = embeddedLockedRoute("settingsFeatureLocked");
    expect(route.path).toBe("locked");
    expect(route.name).toBe("settingsFeatureLocked");
    expect(route.meta.titleKey).toBe("enterpriseFeature.lockedTitle");
    expect(typeof route.component).toBe("function");
  });

  it("runs the shared route guard on entry", () => {
    const next = vi.fn();
    const to = { query: {} };
    embeddedLockedRoute("x").beforeEnter(to, {}, next);
    expect(routeGuard).toHaveBeenCalledWith(to, {}, next);
  });
});
