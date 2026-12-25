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

export type IntelSourceKind = "list" | "feed";
export type IntelTlp = "clear" | "green" | "amber" | "amber+strict" | "red";

/** One list's or feed's word on one looked-up value. */
export interface IntelMatchHit {
  value: string;
  /** The indicator as the intel holds it: a CIDR or parent domain when not the value itself. */
  indicator: string;
  indicator_kind: string;
  source_kind: IntelSourceKind;
  source: string;
  source_id: string;
  confidence: number;
  severity: string;
  tlp: IntelTlp;
  /** Microseconds, as the source reported them. */
  first_seen: number | null;
  last_seen: number | null;
}

export interface IntelMatchResponse {
  matches: IntelMatchHit[];
  snapshot: {
    ready: boolean;
    indicators: number;
    /** Indicators the memory budget left out of matching. */
    truncated: number;
    built_at: number;
    min_confidence: number;
  };
}

const securityIntelMatch = {
  lookup: (org: string, values: string[]) =>
    http().post<IntelMatchResponse>(`/api/${org}/security/intel/match`, { values }),
};

export default securityIntelMatch;
