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

import { getCurrentScope, onScopeDispose, ref, shallowRef } from "vue";

import { queryClient } from "@/composables/query/queryClient";
import { streamSchemaQuery } from "@/services/stream.queries";
import { DBM_SERVER_STREAM, type DbmStreamColumns } from "@/utils/dbm/metricsPanels";

/** How long the charts on the stream hold their skeleton for the first column read before they query without it. */
const SERVER_COLUMNS_WAIT_MS = 1000;

/** The columns the DBM Metrics charts may name in SQL over the server-vantage stream; null while unknown. */
export function useDbmServerColumns() {
  const columns = shallowRef<DbmStreamColumns>(null);
  /** False until the first read lands or its wait runs out; until then no chart builds SQL on the stream. */
  const settled = ref(false);
  // Started by the first read only and never reset, so a later load cannot move the bound.
  let wait: ReturnType<typeof setTimeout> | undefined;

  /** Marks the cached schema stale, so the next `load` asks the server. */
  const expire = (org: string): Promise<void> =>
    queryClient.invalidateQueries({
      queryKey: serverSchemaQuery(org).queryKey,
      exact: true,
      refetchType: "none",
    });

  /** Never rejects. A failed read is not an answer: it keeps the columns the last read learned, if any. */
  const load = async (org: string): Promise<void> => {
    // The wait only opens the gate: the read stays open and still sets the columns when it lands.
    wait ??= setTimeout(() => {
      settled.value = true;
    }, SERVER_COLUMNS_WAIT_MS);
    // Not retried: a failed read opens the gate at once, and the next load or Refresh reads again anyway.
    columns.value = await queryClient
      .fetchQuery({ ...serverSchemaQuery(org), retry: false })
      .then(queryableColumns, () => columns.value);
    clearTimeout(wait);
    settled.value = true;
  };

  // Guarded because onScopeDispose warns outside a scope; the page calls this in setup, where one exists.
  if (getCurrentScope()) onScopeDispose(() => clearTimeout(wait));

  return { columns, settled, expire, load };
}

// The charts name a 403 on this stream themselves, so the access boundary must not record this one too.
function serverSchemaQuery(org: string) {
  return streamSchemaQuery(org, DBM_SERVER_STREAM, "logs", { silentForbidden: true });
}

// With a user-defined schema set, only its fields are queryable columns; the full list also names the rest.
function queryableColumns(payload: any): DbmStreamColumns {
  const fields: Array<{ name?: unknown }> = payload?.uds_schema?.length
    ? payload.uds_schema
    : (payload?.schema ?? []);
  const names = fields
    .map((field) => field?.name)
    .filter((name): name is string => typeof name === "string");
  return names.length ? new Set(names) : null;
}
