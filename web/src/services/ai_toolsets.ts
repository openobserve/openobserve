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
export type ToolsetPermission = "list" | "update" | "delete";

export interface ToolsetCreateRequest {
  name: string;
  kind: ToolsetKind;
  description?: string;
  data?: Record<string, any>;
  /** Kept out of super-cluster replication. */
  region_only?: boolean;
}

export interface ToolsetUpdateRequest {
  /** Sent only to rename a toolset whose name collides with another's. */
  name?: string;
  description?: string;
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

export interface SharedOAuthApp {
  preset_id: string;
  label: string;
  configured: boolean;
  client_id?: string;
  /** Always `***` when set. */
  client_secret?: string;
  authorize_url: string;
  token_url: string;
  /** Absent when the app has no scope. */
  scope?: string;
}

export interface SharedOAuthApps {
  allow_org_override: boolean;
  apps: SharedOAuthApp[];
}

/** `client_secret` of `***` keeps the stored one; omitted URLs and scope take the preset's. */
export interface SharedOAuthAppRequest {
  client_id: string;
  client_secret: string;
  authorize_url?: string;
  token_url?: string;
  scope?: string;
}

export interface SharedOAuthAvailable {
  allow_org_override: boolean;
  presets: string[];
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
  /** `_meta` only: the installation's shared OAuth apps, one per shareable preset. */
  sharedApps: (org_identifier: string) => {
    return http().get<SharedOAuthApps>(`/api/${org_identifier}/ai/toolsets/shared_apps`);
  },
  saveSharedApp: (org_identifier: string, presetId: string, body: SharedOAuthAppRequest) => {
    return http().put<SharedOAuthApp>(
      `/api/${org_identifier}/ai/toolsets/shared_apps/${encodeURIComponent(presetId)}`,
      body,
    );
  },
  deleteSharedApp: (org_identifier: string, presetId: string) => {
    return http().delete(
      `/api/${org_identifier}/ai/toolsets/shared_apps/${encodeURIComponent(presetId)}`,
    );
  },
  setSharedAppsSettings: (org_identifier: string, body: { allow_org_override: boolean }) => {
    return http().put<{ allow_org_override: boolean }>(
      `/api/${org_identifier}/ai/toolsets/shared_apps_settings`,
      body,
    );
  },
  /** Any org: which presets have a configured shared app, and whether an org may use its own. */
  sharedAppsAvailable: (org_identifier: string) => {
    return http().get<SharedOAuthAvailable>(
      `/api/${org_identifier}/ai/toolsets/shared_apps/available`,
    );
  },
};

export default aiToolsets;
