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

import { carriedInviteProof } from "@/utils/inviteProof";
import http from "./http";

const auth = {
  sign_in_user: (payload: any) => {
    return http().post(`/auth/login`, payload);
  },

  get_dex_login: async () => {
    // An invited first sign-up then needs no second email: the invitation email proved it.
    const carried = carriedInviteProof();
    const res = carried
      ? await http().get("/config/dex_login", { headers: { "o2-invite-proof": carried } })
      : await http().get("/config/dex_login");
    return res.data;
  },
  refresh_token: async () => {
    const res = await http().get("/config/dex_refresh");
    return res.data;
  },
};

export default auth;
