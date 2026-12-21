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

import http from "./http";
import analytics from "./product_analytics";
import type { UserListPage } from "@/ts/interfaces";

export interface AllUsersParams {
  search?: string;
  org?: string;
  page: number;
  page_size: number;
}

const users = {
  list: (page_num: number, page_size: number, sort_by: string, desc: boolean, name: string) => {
    return http().get(
      `/api/users?page_num=${page_num}&page_size=${page_size}&sort_by=${sort_by}&desc=${desc}&name=${name}`,
    );
  },
  create: (data: any, org_identifier: string) => {
    return http()
      .post(`/api/${org_identifier}/users`, data)
      .then((res) => {
        analytics.track("user_added", { is_new: true });
        return res;
      });
  },
  update: (data: any, org_identifier: string, user_email: string) => {
    return http().put(`/api/${org_identifier}/users/${user_email}`, data);
  },
  /** One member with their failed-login lockout state. Enterprise only; Root/Admin on the org. */
  get: (org_identifier: string, user_email: string) => {
    return http().get(`/api/${org_identifier}/users/${user_email}`);
  },
  updateexistinguser: (data: any, org_identifier: string, user_email: string) => {
    return http()
      .post(`/api/${org_identifier}/users/${user_email}`, data)
      .then((res) => {
        analytics.track("user_added", { is_new: false });
        return res;
      });
  },
  delete: (org_identifier: string, user_email: string) => {
    return http()
      .delete(`/api/${org_identifier}/users/${user_email}`)
      .then((res) => {
        analytics.track("user_removed", { count: 1 });
        return res;
      });
  },
  bulkDelete: (org_identifier: string, data: any) => {
    return http()
      .delete(`/api/${org_identifier}/users/bulk`, { data })
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track("user_removed", { count });
        return res;
      });
  },
  verifyUser: (email: string) => {
    return http().get(`/api/users/verifyuser/${email}`);
  },
  addNewUser: (data: any) => {
    return http().post(`/api/users/new_user`, data);
  },
  orgUsers: (org_identifier: string) => {
    return http().get(`/api/${org_identifier}/users`);
  },
  getRefreshToken: () => {
    return http().get(`/api/auth/refresh_token`);
  },
  getRoles: (org_identifier: string) => {
    return http().get(`/api/${org_identifier}/users/roles`);
  },
  logout: () => {
    return http().get(`/config/logout`);
  },
  getUserGroups: (orgId: string, userEmail: string) => {
    return http().get(`api/${orgId}/users/${userEmail}/groups`);
  },
  getUserRoles: (orgId: string, userEmail: string) => {
    return http().get(`api/${orgId}/users/${userEmail}/roles`);
  },
  // Roles for every user in the org in a single request. Returns a map of
  // user email -> role list.
  getAllUserRoles: (orgId: string) => {
    return http().get(`api/${orgId}/users/roles/all`, {
      rememberForbidden: `${orgId}/users/roles/all`,
    });
  },
  invitedUsers: (org_identifier: string) => {
    return http().get(`/api/${org_identifier}/invites`);
  },
  getPendingInvites: () => {
    return http().get(`/api/invites`);
  },
  acceptInvite: (inviteId: string) => {
    return http().post(`/api/invites/${inviteId}/accept`);
  },
  rejectInvite: (inviteId: string) => {
    return http().post(`/api/invites/${inviteId}/reject`);
  },
  /** Every non-root user of every organization, one page at a time; served by the meta org only. */
  listAllUsers: (metaOrg: string, params: AllUsersParams) => {
    return http().get<UserListPage>(`/api/${metaOrg}/all_users`, { params });
  },
};

export default users;
