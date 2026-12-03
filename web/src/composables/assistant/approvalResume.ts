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

import type { ConfirmResponse } from "@/services/assistant";
import type { ChatMessage } from "@/ts/interfaces/chat";

// Same id format o2-ai accepts, so a typed look-alike marker stays visible. It reads only the first line.
const RESUME_LINE = /^\[o2-approval-result (apr_[0-9a-f]{20})\][ \t]*(?:\n|$)/;

const MAX_QUERY_CHARS = 2_000;

/** The turn an approved write's `/confirm` offers, which lets the agent go on with its plan. */
export interface ApprovalResume {
  approvalId: string;
  query: string;
}

/** The resume a `/confirm` answer offers; `null` when it offers none or names another card than its query. */
export function approvalResumeOf(response: ConfirmResponse): ApprovalResume | null {
  const resume = response.resume;
  if (!resume || typeof resume !== "object") return null;
  const { approval_id: approvalId, query } = resume;
  if (typeof approvalId !== "string" || typeof query !== "string") return null;
  if (query.length > MAX_QUERY_CHARS) return null;
  return RESUME_LINE.exec(query)?.[1] === approvalId ? { approvalId, query } : null;
}

/** Whether a user message is the marker of a resumed turn, which no transcript, export or copy shows. */
export function isApprovalResumePrompt(message: Pick<ChatMessage, "role" | "content">): boolean {
  return message.role === "user" && isApprovalResumeText(String(message.content ?? ""));
}

/** Whether a stored prompt's text is a resumed turn's marker. */
export function isApprovalResumeText(text: string): boolean {
  return RESUME_LINE.test(text.trimStart());
}
