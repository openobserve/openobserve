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

// Shapes mirror the enterprise `secret_store::handlers` types; no response carries a value.

export type SecretSource = "local" | "pointer";
export type BackendProvider = "aws" | "gcp" | "azure";
export type AzureCloud = "public" | "usgov" | "china";
/** `mapped` is an AWS role the node assumes with the backend's server-generated ExternalId. */
export type BackendAuthMode = "static" | "mapped";

export interface SecretUsedBy {
  names: string[];
  others: number;
}

export interface SecretItem {
  id: string;
  name: string;
  description: string;
  source: SecretSource;
  backend_id: string;
  locator: string;
  version: string;
  json_key: string;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
  has_value: boolean;
  used_by: SecretUsedBy;
  /** Whether the caller may put this secret in a ref; listing it needs a different right. */
  can_use: boolean;
  /** Absent from an older server; treated as false, so the row hides the action. */
  can_update?: boolean;
  can_delete?: boolean;
}

export interface SecretListResponse {
  secrets: SecretItem[];
  /** Whether the caller may create a secret; absent means yes. */
  can_create?: boolean;
}

export interface CreateSecretRequest {
  name: string;
  description: string;
  local?: { value: string };
  pointer?: { backend_id: string; locator: string; version: string; json_key: string };
}

/** Absent keys keep their value; name, source and backend_id are never sent. */
export interface UpdateSecretRequest {
  description?: string;
  value?: string;
  locator?: string;
  version?: string;
  json_key?: string;
}

export interface SecretBackend {
  id: string;
  name: string;
  provider: BackendProvider;
  auth_mode: BackendAuthMode;
  config: Record<string, string>;
  has_credential: boolean;
  /** The `sts:ExternalId` a mapped role must require; `""` for other backends. */
  external_id: string;
  /** OpenObserve's AWS principal for the trust policy; `""` unless mapped and known. */
  principal_arn: string;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}

export interface CreateBackendRequest {
  name: string;
  provider: BackendProvider;
  auth_mode: BackendAuthMode;
  config: Record<string, string>;
  credential: Record<string, string>;
}

/** The credential map must carry every key of the provider when sent. */
export interface UpdateBackendRequest {
  config?: Record<string, string>;
  credential?: Record<string, string>;
}

export interface BackendTestResult {
  ok: boolean;
  error_class?: string;
}

export interface SecretErrorBody {
  code: string;
  message: string;
  used_by?: SecretUsedBy;
}

const base = (org: string) => `/api/${encodeURIComponent(org)}/secrets`;
const one = (org: string, id: string) => `${base(org)}/${encodeURIComponent(id)}`;
const backends = (org: string) => `${base(org)}/backends`;
const backend = (org: string, id: string) => `${backends(org)}/${encodeURIComponent(id)}`;

// Every store call renders its own 403, so the app-wide access boundary stays out of it.
const quiet = { silentForbidden: true };

const secrets = {
  list: (org: string) => http().get<SecretListResponse>(base(org), quiet),
  create: (org: string, body: CreateSecretRequest) => http().post(base(org), body, quiet),
  update: (org: string, id: string, body: UpdateSecretRequest) =>
    http().put(one(org, id), body, quiet),
  remove: (org: string, id: string) => http().delete(one(org, id), quiet),
  listBackends: (org: string) => http().get<{ backends: SecretBackend[] }>(backends(org), quiet),
  createBackend: (org: string, body: CreateBackendRequest) =>
    http().post<SecretBackend>(backends(org), body, quiet),
  updateBackend: (org: string, id: string, body: UpdateBackendRequest) =>
    http().put(backend(org, id), body, quiet),
  removeBackend: (org: string, id: string) => http().delete(backend(org, id), quiet),
  testBackend: (org: string, id: string) =>
    http().post<BackendTestResult>(`${backend(org, id)}/test`, undefined, quiet),
};

export default secrets;
