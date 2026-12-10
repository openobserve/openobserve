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
import { deniedOrgAdmin, isOrgAdmin, isOrgAdminUser, orgAdminFlag } from "./orgAdmin";

const inOrg = (identifier: string, zoConfig: Record<string, unknown>) => ({
  selectedOrganization: { identifier },
  zoConfig,
});

beforeEach(() => {
  fullConfigLoad.loadedOrg = "";
  fullConfigLoad.failedOrg = "";
});

describe("isOrgAdmin", () => {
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

describe("orgAdminFlag", () => {
  it("reads the explicit org admin flag first, then a root login, else unknown", () => {
    markFullConfigLoaded("o1");
    expect(orgAdminFlag(inOrg("o1", { is_org_admin: true }))).toBe(true);
    expect(
      orgAdminFlag({ ...inOrg("o1", { is_org_admin: false }), userInfo: { role: "root" } }),
    ).toBe(false);
    expect(
      orgAdminFlag({
        selectedOrganization: { identifier: "o1" },
        organizations: [{ identifier: "o1", is_org_admin: true }],
      }),
    ).toBe(true);
    expect(orgAdminFlag({ userInfo: { role: "root" } })).toBe(true);
    expect(orgAdminFlag({ userInfo: { role: "admin" } })).toBeUndefined();
    expect(orgAdminFlag({})).toBeUndefined();
  });
});

describe("isOrgAdminUser", () => {
  it("lets an explicit flag beat the login role", () => {
    markFullConfigLoaded("o1");
    expect(
      isOrgAdminUser({ ...inOrg("o1", { is_org_admin: false }), currentuser: { role: "admin" } }),
    ).toBe(false);
    expect(
      isOrgAdminUser({ ...inOrg("o1", { is_org_admin: true }), currentuser: { role: "member" } }),
    ).toBe(true);
  });

  it("falls back to an admin or root role, case-insensitively, from either user object", () => {
    expect(isOrgAdminUser({ currentuser: { role: "Admin" } })).toBe(true);
    expect(isOrgAdminUser({ userInfo: { role: "root" } })).toBe(true);
    expect(isOrgAdminUser({ userInfo: { role: "member" } })).toBe(false);
  });

  it("is false when nothing is known", () => {
    expect(isOrgAdminUser({})).toBe(false);
    expect(isOrgAdminUser(undefined)).toBe(false);
  });
});
