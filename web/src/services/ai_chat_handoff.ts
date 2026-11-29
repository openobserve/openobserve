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

/** 200 answer of `POST /api/{org}/ai/chats/{session_id}/handoff_summary`; secrets read `[redacted]`. */
export interface HandoffSummaryResponse {
  text: string;
  turns_used: number;
  turns_total: number;
  /** The oldest turn used was cut in the middle to fit. */
  truncated?: boolean;
}

const enc = encodeURIComponent;

const aiChatHandoff = {
  // The server only accepts a JSON body here (415 otherwise), which a cross-site form post cannot send.
  summary: (org: string, sessionId: string, throughTurnId: string) =>
    http().post<HandoffSummaryResponse>(
      `/api/${enc(org)}/ai/chats/${enc(sessionId)}/handoff_summary`,
      { through_turn_id: throughTurnId },
      {
        headers: { "Content-Type": "application/json" },
        silentForbidden: true,
        assistantManaged: true,
      },
    ),
};

export default aiChatHandoff;
