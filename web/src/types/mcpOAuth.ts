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

/** `unverified_local` is open registration; `domain_verified` is a metadata-document client. */
export type McpClientLabel = "unverified_local" | "domain_verified";

export type McpAppClass = "local" | "web";

/** `read` reaches only read-only tools; `role` reaches what the person's role allows. */
export type McpAccess = "read" | "role";

export interface McpClientView {
  name: string;
  label: McpClientLabel;
  domain: string;
}

export interface McpOrgView {
  id: string;
  name: string;
}

/** The `POST /oauth/requests` body: a picker (`orgs`) or one screen with its signed `req`. */
export interface McpConsentView {
  mode?: "full" | "continue";
  client: McpClientView;
  redirect: { host: string; class: McpAppClass };
  account: { email: string; name: string };
  org?: McpOrgView;
  orgs?: McpOrgView[];
  /** Pre-selected on a `full` screen; kept as-is by a `continue`. */
  access: McpAccess;
  /** The role can't write through MCP, so there is no choice to offer. */
  role_read_only?: boolean;
  /** An admin's limit on this person's apps, which leaves no choice either. */
  admin_read_only?: boolean;
  lasts: string;
  offer_remote_machine?: boolean;
  remote_machine_seen?: boolean;
  warning?: "hosted_redirect";
  req?: string;
}

export interface McpGrantRow {
  id: string;
  user_id: string;
  email: string;
  name: string;
  client_name: string;
  client_domain: string;
  label: McpClientLabel;
  app_class: McpAppClass;
  access: McpAccess;
  /** An admin limited this person's apps to read only; older servers omit it. */
  admin_read_only?: boolean;
  /** Microseconds. */
  consented_at: number;
  /** Microseconds; 0 when never used. */
  last_used_at: number;
}

/** Another region of a super cluster; `web_url` is `{web_url}{base_uri}` with no trailing slash. */
export interface McpOtherRegion {
  name: string;
  web_url: string | null;
}

/** This region and the others, sorted by name; null outside a super cluster. */
export interface McpRegionNote {
  name: string;
  others: McpOtherRegion[];
}

export interface McpGrantPage {
  grants: McpGrantRow[];
  next_cursor: string | null;
  /** The same on every page. */
  region: McpRegionNote | null;
}

export interface McpPolicySwitches {
  mcp: boolean;
  local_apps: boolean;
  web_apps: boolean;
}

export type McpPolicySwitch = keyof McpPolicySwitches;
