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

import { stripProseClaimMarkers } from "@/components/ai-assistant/transcript/claimMarkers";
import aiChatHandoff, { type HandoffSummaryResponse } from "@/services/ai_chat_handoff";
import { redactText } from "@/utils/assistant/prompts/redact";

export interface HandoffSummary {
  text: string;
  turnsUsed: number;
  turnsTotal: number;
  truncated?: boolean;
}

// Each summary is a charged model call, so this tab asks once per chat and newest answer.
const summaries = new Map<string, Promise<HandoffSummary>>();

/** The coding-agent prompt for a chat through `turnId`; a failed request is forgotten so Retry asks again. */
export function handoffSummary(org: string, sid: string, turnId: string): Promise<HandoffSummary> {
  const key = JSON.stringify([org, sid, turnId]);
  const cached = summaries.get(key);
  if (cached) return cached;
  const pending = aiChatHandoff.summary(org, sid, turnId).then(({ data }) => {
    const summary = fromResponse(data);
    if (!summary.text.trim()) throw new Error("The summary came back empty");
    return summary;
  });
  summaries.set(key, pending);
  pending.catch(() => summaries.delete(key));
  return pending;
}

/** Whether this tab holds a summary for that answer, settled or still being asked for. */
export function cachedHandoffSummary(org: string, sid: string, turnId: string): boolean {
  return summaries.has(JSON.stringify([org, sid, turnId]));
}

/** Test hook. */
export function clearHandoffSummaries(): void {
  summaries.clear();
}

function fromResponse(data: HandoffSummaryResponse): HandoffSummary {
  return {
    text: redactText(stripProseClaimMarkers(String(data.text ?? ""))),
    turnsUsed: Number(data.turns_used) || 0,
    turnsTotal: Number(data.turns_total) || 0,
    truncated: data.truncated === true,
  };
}
