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

import { escapeSingleQuotes } from "@/utils/zincutils";
import { serviceNamesSql } from "@/utils/serviceCount";
import { NO_ENV, NO_ENV_LITERALS } from "@/services/service_versions.envs";

/**
 * Payload emitted by ServiceGraph / ServicesCatalog `view-traces`. Every field
 * is optional: the graph sends the richest form (operation, pod, caller,
 * duration bounds), the catalog often sends only a service name.
 */
export interface ViewTracesPayload {
  serviceName?: string;
  /** Every raw spelling a folded catalog row covers; absent means serviceName alone. */
  serviceNames?: string[];
  serviceType?: string;
  /** SQL expression that names the node when it is not `infer_service_name` (GenAI nodes). */
  identityExpr?: string;
  serviceSystem?: string | null;
  operationName?: string;
  nodeName?: string;
  podName?: string;
  callerService?: string;
  /** The panel's place (`o2_service_where`); absent or empty means every place. */
  serviceWhere?: string;
  /** The catalog's picked env (`o2_service_env`), NO_ENV for "No env"; absent or empty means every env. */
  serviceEnv?: string;
  resourceFilter?: { value?: string; field?: string; fields?: string[] };
  errorsOnly?: boolean;
  minDurationMicros?: number;
  maxDurationMicros?: number;
  mode?: string;
  stream?: string;
  timeRange?: { startTime: number; endTime: number };
}

/** The `o2_service_env` condition for a catalog env pick; NO_ENV matches spans that report none. */
export function serviceEnvSql(env: string, alias = ""): string {
  const col = `${alias}o2_service_env`;
  if (env !== NO_ENV) return `${col} = '${escapeSingleQuotes(env)}'`;
  const literals = NO_ENV_LITERALS.map((v) => `'${v}'`).join(",");
  return `(${col} IS NULL OR ${col} = '' OR lower(trim(${col})) IN (${literals}))`;
}

/**
 * Build the traces search-bar filter (a bare WHERE condition — no SELECT/ORDER
 * BY, since the traces editor is not in SQL mode) from a `view-traces` payload.
 *
 * Shared by the embedded Service Graph and Services Catalog tabs so both build
 * the same filter before returning to the traces search view.
 *
 * @returns the filter string, or "" when the payload names no service (there is
 *          nothing to filter on without one).
 */
export function buildViewTracesFilter(data: ViewTracesPayload): string {
  if (!data.serviceName) return "";

  let filterQuery = data.serviceType
    ? `${data.identityExpr || "infer_service_name"} = '${escapeSingleQuotes(data.serviceName)}'`
    : serviceNamesSql(
        "service_name",
        data.serviceNames?.length ? data.serviceNames : [data.serviceName],
      );

  if (data.serviceType && Object.prototype.hasOwnProperty.call(data, "serviceSystem")) {
    filterQuery += ` AND infer_service_type = '${escapeSingleQuotes(data.serviceType)}'`;
    if (data.serviceSystem) {
      filterQuery += ` AND infer_service_system = '${escapeSingleQuotes(data.serviceSystem)}'`;
    } else {
      filterQuery += " AND (infer_service_system IS NULL OR infer_service_system = '')";
    }
  }

  if (data.operationName) {
    filterQuery += ` AND operation_name = '${escapeSingleQuotes(data.operationName)}'`;
  }
  if (data.nodeName) {
    filterQuery += ` AND service_k8s_node_name = '${escapeSingleQuotes(data.nodeName)}'`;
  }
  if (data.podName) {
    filterQuery += ` AND service_k8s_pod_name = '${escapeSingleQuotes(data.podName)}'`;
  }
  if (data.callerService) {
    filterQuery += ` AND service_name = '${escapeSingleQuotes(data.callerService)}'`;
  }
  if (data.serviceWhere) {
    filterQuery += ` AND o2_service_where = '${escapeSingleQuotes(data.serviceWhere)}'`;
  }
  if (data.serviceEnv) filterQuery += ` AND ${serviceEnvSql(data.serviceEnv)}`;
  if (data.resourceFilter?.value) {
    const escapedValue = escapeSingleQuotes(data.resourceFilter.value);
    if (data.resourceFilter.fields?.length) {
      // Fallback chain: (field1 = 'val' OR field2 = 'val')
      const clauses = data.resourceFilter.fields
        .map((f: string) => `${f} = '${escapedValue}'`)
        .join(" OR ");
      filterQuery += ` AND (${clauses})`;
    } else if (data.resourceFilter.field) {
      filterQuery += ` AND ${data.resourceFilter.field} = '${escapedValue}'`;
    }
  }
  if (data.errorsOnly) {
    filterQuery += ` AND span_status = 'ERROR'`;
  }
  if (data.minDurationMicros && data.minDurationMicros > 0) {
    filterQuery += ` AND duration >= ${data.minDurationMicros}`;
  }
  if (data.maxDurationMicros && data.maxDurationMicros > 0) {
    filterQuery += ` AND duration <= ${data.maxDurationMicros}`;
  }
  return filterQuery;
}

/**
 * Normalize a `view-traces` payload. The catalog emits a plain service-name
 * string in its legacy path; everything else emits an object.
 */
export function normalizeViewTracesPayload(data: string | ViewTracesPayload): ViewTracesPayload {
  return typeof data === "string" ? { serviceName: data, mode: "traces" } : data;
}
