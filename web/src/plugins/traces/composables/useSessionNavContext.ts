// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { shallowRef } from "vue";
import { onQueryPurge } from "@/composables/query/queryClient";
import type { SessionSortField, SessionSortOrder } from "@/services/sessions";

/** The query behind the list a session was opened from. */
export interface SessionListQuery {
  orgId: string;
  stream: string;
  startTime: number;
  endTime: number;
  pageSize: number;
  filter: string;
  sortBy: SessionSortField;
  sortOrder: SessionSortOrder;
}

export interface SessionListPage {
  sessions: { id: string; userId: string }[];
  /** Exact count of the whole list, or null while more pages follow. */
  total: number | null;
  hasMore: boolean;
}

interface SessionNavList extends SessionListQuery, SessionListPage {
  /** 0-based position of the first loaded session in the whole list. */
  offset: number;
  /** First and last loaded page, counted from 1. */
  firstPage: number;
  lastPage: number;
}

export interface SessionNavScope {
  orgId: string;
  stream: string;
  startTime: number;
  endTime: number;
  sessionId: string;
}

export interface SessionNavPosition {
  current: number;
  total: number | null;
  hasPrev: boolean;
  hasNext: boolean;
}

const list = shallowRef<SessionNavList | null>(null);

export function registerSessionList(
  query: SessionListQuery & SessionListPage & { page: number },
): void {
  const { page, ...rest } = query;
  list.value = {
    ...rest,
    offset: (page - 1) * query.pageSize,
    firstPage: page,
    lastPage: page,
  };
}

function locate(scope: SessionNavScope) {
  const from = list.value;
  if (
    !from ||
    from.orgId !== scope.orgId ||
    from.stream !== scope.stream ||
    from.startTime !== scope.startTime ||
    from.endTime !== scope.endTime
  )
    return null;
  const index = from.sessions.findIndex(({ id }) => id === scope.sessionId);
  return index < 0 ? null : { from, index };
}

/** Where a session stands in its list; null when it was not opened from one. */
export function sessionNavPosition(scope: SessionNavScope): SessionNavPosition | null {
  const at = locate(scope);
  if (!at) return null;
  const { from, index } = at;
  return {
    current: from.offset + index + 1,
    total: from.total,
    hasPrev: index > 0 || from.firstPage > 1,
    hasNext: index < from.sessions.length - 1 || from.hasMore,
  };
}

function addPage(from: SessionNavList, page: number, result: SessionListPage): SessionNavList {
  const known = new Set(from.sessions.map(({ id }) => id));
  const added = result.sessions.filter(({ id }) => id && !known.has(id));
  if (page < from.firstPage) {
    return {
      ...from,
      sessions: [...added, ...from.sessions],
      offset: page === 1 ? 0 : Math.max(0, from.offset - added.length),
      firstPage: page,
    };
  }
  return {
    ...from,
    sessions: [...from.sessions, ...added],
    lastPage: page,
    total: result.total,
    // An empty page ends the list, whatever the server says about more.
    hasMore: result.hasMore && result.sessions.length > 0,
  };
}

/**
 * The session before or after this one. Reads list pages until one holds a session not seen yet:
 * rows can move between pages, so a page may hold only known ones. Null at the end of the list, and
 * once `wanted` turns false, which is asked after every read.
 */
export async function findAdjacentSession(
  scope: SessionNavScope,
  delta: -1 | 1,
  readPage: (query: SessionListQuery, page: number) => Promise<SessionListPage>,
  wanted: () => boolean = () => true,
): Promise<{ id: string; userId: string } | null> {
  for (;;) {
    const at = locate(scope);
    if (!at) return null;
    const { from, index } = at;
    const next = from.sessions[index + delta];
    if (next) return next;
    if (delta < 0 ? from.firstPage <= 1 : !from.hasMore) return null;
    const page = delta < 0 ? from.firstPage - 1 : from.lastPage + 1;
    const result = await readPage(from, page);
    if (list.value !== from || !wanted()) return null;
    list.value = addPage(from, page, result);
  }
}

export function clearSessionNavContext(): void {
  list.value = null;
}

onQueryPurge(clearSessionNavContext);
