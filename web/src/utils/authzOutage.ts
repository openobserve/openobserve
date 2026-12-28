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

// Dependency-free so the query client, which must not pull UI modules, can use it too.
interface RejectedRequest {
  response?: { status?: number; headers?: Record<string, unknown>; data?: unknown };
}

/** Whether a 503 came from the permission service being down, not from an overloaded or missing node. */
export const isAuthzOutage = (status: unknown, authzHeader: unknown, body: unknown): boolean =>
  status === 503 &&
  (String(authzHeader ?? "").toLowerCase() === "unavailable" ||
    (typeof body === "object" &&
      body !== null &&
      "error_code" in body &&
      body.error_code === "authz_unavailable"));

/** `isAuthzOutage` for a rejected axios request. */
export const isAuthzOutageError = (error: RejectedRequest | null | undefined): boolean =>
  isAuthzOutage(
    error?.response?.status,
    error?.response?.headers?.["x-o2-authz"],
    error?.response?.data,
  );
