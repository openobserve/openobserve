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

import axios from "axios";
import http from "./http";
import store from "@/stores";
import type {
  McpAccess,
  McpConsentView,
  McpGrantPage,
  McpPolicySwitch,
  McpPolicySwitches,
} from "@/types/mcpOAuth";

// Every MCP OAuth call is refused without it (the server's CSRF check).
const CSRF = { "X-O2-CSRF": "1" };

const base = (org: string) => `/api/${encodeURIComponent(org)}/mcp_oauth`;

const page = (cursor?: string, q?: string) => ({
  ...(cursor ? { cursor } : {}),
  ...(q ? { q } : {}),
});

/** Root of the OAuth routes, which sit outside `/api`. */
export const oauthBase = (): string => String(store.state.API_ENDPOINT ?? "").replace(/\/$/, "");

const mcpOAuth = {
  // No shared interceptors: the view refreshes once, then a 401 goes back to login, never a reload loop.
  readRequest: (body: Record<string, string>) =>
    axios.post<McpConsentView>(`${oauthBase()}/oauth/requests`, body, {
      withCredentials: true,
      headers: { ...CSRF, "Content-Type": "application/json" },
    }),

  listMyGrants: (org: string, cursor?: string) =>
    http({ headers: CSRF }).get<McpGrantPage>(`${base(org)}/grants/me`, {
      params: page(cursor),
    }),

  revokeMyGrant: (org: string, grantId: string) =>
    http({ headers: CSRF }).delete(`${base(org)}/grants/me/${encodeURIComponent(grantId)}`),

  listGrants: (org: string, cursor?: string, q?: string) =>
    http({ headers: CSRF }).get<McpGrantPage>(`${base(org)}/grants`, {
      params: page(cursor, q),
      silentForbidden: true,
    }),

  /** Only ever narrows: the server accepts `read` alone. */
  narrowMyGrant: (org: string, grantId: string) =>
    http({ headers: CSRF }).patch(`${base(org)}/grants/me/${encodeURIComponent(grantId)}`, {
      access: "read",
    }),

  /** Limits every app of the connection's owner to reading; `role` lifts that limit. */
  setGrantAccess: (org: string, userId: string, grantId: string, access: McpAccess) =>
    http({ headers: CSRF }).patch(
      `${base(org)}/grants/${encodeURIComponent(userId)}/${encodeURIComponent(grantId)}`,
      { access },
    ),

  revokeGrant: (org: string, userId: string, grantId: string) =>
    http({ headers: CSRF }).delete(
      `${base(org)}/grants/${encodeURIComponent(userId)}/${encodeURIComponent(grantId)}`,
    ),

  revokeUserGrants: (org: string, userId: string) =>
    http({ headers: CSRF }).delete(`${base(org)}/users/${encodeURIComponent(userId)}/grants`),

  revokeAllGrants: (org: string) => http({ headers: CSRF }).delete(`${base(org)}/grants`),

  getPolicy: (org: string) =>
    http({ headers: CSRF }).get<McpPolicySwitches>(`${base(org)}/policy`, {
      silentForbidden: true,
    }),

  /** Sends only the toggled switch, so two admins editing different switches keep both changes. */
  putPolicySwitch: (org: string, name: McpPolicySwitch, on: boolean) =>
    http({ headers: CSRF }).put<McpPolicySwitches>(`${base(org)}/policy`, { [name]: on }),
};

export default mcpOAuth;
