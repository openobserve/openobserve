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

import { orgKey } from "@/composables/query/keys";

/** One turn's spans as a session page reads them: every field changes the rows that come back. */
export interface TurnSpansRef {
  stream: string;
  traceId: string;
  startTime: number;
  endTime: number;
  /** From the session's own turn row, so a turn that grew is a new entry. */
  spanCount: number;
  cacheColumns: string[];
  /** Grows with every page refresh, so a refresh reads anew. */
  refresh: number;
}

export const sessionKeys = {
  /** Every cached turn of one stream; what a page refresh drops. */
  turns: (org: string, stream: string) => orgKey(org, "aiSessions", "turnSpans", stream),
  turnSpans: (org: string, ref: TurnSpansRef) =>
    [
      ...sessionKeys.turns(org, ref.stream),
      ref.traceId,
      `${ref.startTime}-${ref.endTime}`,
      ref.spanCount,
      ref.cacheColumns.join(","),
      ref.refresh,
    ] as const,
};
