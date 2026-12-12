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

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import search from "./search";
import { queryManagerKeys } from "./query_manager.querykeys";

export interface RunningQueryStatus {
  trace_id: string;
  status: string;
  created_at: number;
  started_at: number;
  work_group?: string;
  user_id?: string;
  org_id?: string;
  stream_type?: string;
  search_type?: string;
  query?: { sql: string; start_time: number; end_time: number };
  scan_stats?: {
    files?: number;
    records?: number;
    original_size?: number;
    compressed_size?: number;
  };
  search_event_context?: Record<string, string | undefined>;
}

export interface CancelTarget {
  trace_id: string;
  org_id: string;
}

export interface CancelQueryResult {
  trace_id: string;
  is_success: boolean;
}

export const runningQueriesQuery = (org: string) =>
  queryOptions({
    queryKey: queryManagerKeys.running(org),
    queryFn: async (): Promise<RunningQueryStatus[]> =>
      (await search.get_running_queries(org)).data?.status ?? [],
    // A live view of what runs now: a revisit must ask the server, never show the last snapshot.
    staleTime: 0,
  });

export const cancelQueriesMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (targets: CancelTarget[]): Promise<CancelQueryResult[]> =>
      (await search.cancel_running_queries(org, targets)).data ?? [],
    meta: { invalidates: [queryManagerKeys.all(org)], silentError: true },
  });
