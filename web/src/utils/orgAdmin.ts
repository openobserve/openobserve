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

import { fullConfigLoad } from "@/composables/useFullConfigLoad";

/** Whether the user is an admin of the selected org, from the server's explicit flag or a root login; undefined when unknown. */
export const orgAdminFlag = (state: any): boolean | undefined => {
  const selected = state?.selectedOrganization?.identifier;
  const org = (state?.organizations ?? []).find((o: any) => o?.identifier === selected);
  // The store keeps the previous org's config until the selected org's load lands.
  const configLoaded = !!selected && fullConfigLoad.loadedOrg === selected;
  const explicit = [
    configLoaded ? state?.zoConfig?.is_org_admin : undefined,
    state?.selectedOrganization?.is_org_admin,
    org?.is_org_admin,
    state?.userInfo?.is_org_admin,
  ].find((flag) => typeof flag === "boolean");
  if (explicit !== undefined) return explicit;
  const loginRole = String(state?.userInfo?.role ?? state?.currentuser?.role ?? "").toLowerCase();
  return loginRole === "root" ? true : undefined;
};

/** True only when the user is known to be an org admin; an unknown role counts as not admin. */
export const isOrgAdmin = (state: any): boolean => orgAdminFlag(state) === true;

/** True for a known non-admin, or when the selected org's config failed to load, so admin pages can redirect. */
export const deniedOrgAdmin = (state: any): boolean => {
  const flag = orgAdminFlag(state);
  if (flag !== undefined) return !flag;
  const selected = state?.selectedOrganization?.identifier;
  return (
    !!selected && fullConfigLoad.failedOrg === selected && fullConfigLoad.loadedOrg !== selected
  );
};

/** Visibility only (the server is the gate): the explicit admin flag wins over the login role. */
export const isOrgAdminUser = (state: any): boolean => {
  const role = String(state?.currentuser?.role ?? state?.userInfo?.role ?? "");
  return orgAdminFlag(state) ?? ["admin", "root"].includes(role.toLowerCase());
};
