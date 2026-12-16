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

import {
  fullConfigLoad,
  markFullConfigFailed,
  markFullConfigLoaded,
} from "@/composables/useFullConfigLoad";
import { deniedOrgAdmin, isOrgAdmin, orgAdminFlag } from "./orgAdmin";

const inOrg = (identifier: string, zoConfig: Record<string, unknown>) => ({
  selectedOrganization: { identifier },
  zoConfig,
});

describe("isOrgAdmin", () => {
  beforeEach(() => {
    fullConfigLoad.loadedOrg = "";
    fullConfigLoad.failedOrg = "";
  });

  it("is true only for a known org admin, false for a member or an unknown role", () => {
    markFullConfigLoaded("b");
    expect(isOrgAdmin(inOrg("b", { is_org_admin: true }))).toBe(true);
    expect(isOrgAdmin(inOrg("b", { is_org_admin: false }))).toBe(false);
    expect(isOrgAdmin(inOrg("b", {}))).toBe(false);
    expect(isOrgAdmin(undefined)).toBe(false);
  });

  it("keeps the unknown state apart, so callers can wait for the config before redirecting", () => {
    expect(orgAdminFlag({ zoConfig: {} })).toBeUndefined();
    expect(orgAdminFlag({ userInfo: { role: "root" } })).toBe(true);
  });

  it("ignores the config's flag until the selected org's full config has loaded", () => {
    const state = inOrg("b", { is_org_admin: false });
    expect(orgAdminFlag(state)).toBeUndefined();
    markFullConfigLoaded("a");
    expect(orgAdminFlag(state)).toBeUndefined();
    expect(isOrgAdmin(inOrg("b", { is_org_admin: true }))).toBe(false);
    markFullConfigLoaded("b");
    expect(orgAdminFlag(state)).toBe(false);
  });

  it("denies the admin pages to a known member or when the selected org's config failed", () => {
    const unknown = inOrg("b", {});
    expect(deniedOrgAdmin(unknown)).toBe(false);
    markFullConfigFailed("a");
    expect(deniedOrgAdmin(unknown)).toBe(false);
    markFullConfigFailed("b");
    expect(deniedOrgAdmin(unknown)).toBe(true);
    expect(deniedOrgAdmin({ ...unknown, userInfo: { role: "root" } })).toBe(false);
    markFullConfigLoaded("b");
    expect(deniedOrgAdmin(inOrg("b", { is_org_admin: false }))).toBe(true);
    expect(deniedOrgAdmin(inOrg("b", { is_org_admin: true }))).toBe(false);
  });
});
