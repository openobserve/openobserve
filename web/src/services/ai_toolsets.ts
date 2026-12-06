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

export type ToolsetKind = "mcp" | "skill" | "generic";

/** What the caller must hold on a toolset for the list to include it; `update` also means approve through it. */
export type ToolsetPermission = "list" | "update";

export interface ToolsetCreateRequest {
  name: string;
  kind: ToolsetKind;
  description?: string;
  automation_allowed?: boolean;
  data?: Record<string, any>;
  /** Kept out of super-cluster replication. */
  region_only?: boolean;
}

export interface ToolsetUpdateRequest {
  description?: string;
  automation_allowed?: boolean;
  data?: Record<string, any>;
  region_only?: boolean;
}

export interface ToolsetMcpConfig {
  url: string;
  headers: Record<string, string>;
  timeout_seconds: number;
  /** OAuth client credentials or authorization code; left out for headers only. */
  auth?: Record<string, any>;
}

/** An unsaved MCP config, or a saved toolset with unsaved changes (its `***` values are kept). */
export type ToolsetDiscoverRequest =
  ToolsetMcpConfig | { id: string; overrides?: Partial<ToolsetMcpConfig> };

export interface ToolsetOAuthExchangeRequest {
  code: string;
  state: string;
}

const aiToolsets = {
  list: (
    org_identifier: string,
    params?: { name?: string; kind?: string; limit?: number; permission?: ToolsetPermission },
  ) => {
    return http().get(`/api/${org_identifier}/ai/toolsets`, { params });
  },
  get: (org_identifier: string, id: string) => {
    return http().get(`/api/${org_identifier}/ai/toolsets/${id}`);
  },
  create: (org_identifier: string, data: ToolsetCreateRequest) => {
    return http()
      .post(`/api/${org_identifier}/ai/toolsets`, data)
      .then((res) => {
        analytics.track("ai_toolset_created", { kind: data.kind });
        return res;
      });
  },
  update: (org_identifier: string, id: string, data: ToolsetUpdateRequest) => {
    return http().put(`/api/${org_identifier}/ai/toolsets/${id}`, data);
  },
  prebuilt: (org_identifier: string) => {
    return http().get(`/api/${org_identifier}/ai/toolsets/prebuilt`);
  },
  discover: (org_identifier: string, body: ToolsetDiscoverRequest) => {
    return http().post(`/api/${org_identifier}/ai/toolsets/_discover`, body);
  },
  /** Re-sends the org's replicated toolsets and recent deletes to the other regions. */
  resync: (org_identifier: string) => {
    return http().post<{ published: number }>(`/api/${org_identifier}/ai/toolsets/_resync`);
  },
  /** The callback URL to register with the vendor; it is the region's, and needs no saved toolset. */
  oauthRedirectUri: (org_identifier: string) => {
    return http().get<{ redirect_uri: string }>(
      `/api/${org_identifier}/ai/toolsets/oauth/redirect_uri`,
    );
  },
  oauthStart: (org_identifier: string, id: string) => {
    return http().post<{ authorize_url: string }>(
      `/api/${org_identifier}/ai/toolsets/${id}/oauth/start`,
    );
  },
  oauthExchange: (org_identifier: string, id: string, body: ToolsetOAuthExchangeRequest) => {
    return http().post<{ connected_as: string | null }>(
      `/api/${org_identifier}/ai/toolsets/${id}/oauth/exchange`,
      body,
    );
  },
  /** Clears the connection in the current region only. */
  oauthDisconnect: (org_identifier: string, id: string) => {
    return http().post(`/api/${org_identifier}/ai/toolsets/${id}/oauth/disconnect`);
  },
  delete: (org_identifier: string, id: string) => {
    return http().delete(`/api/${org_identifier}/ai/toolsets/${id}`);
  },
};

export default aiToolsets;
