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

import type { ChatMessage } from "@/ts/interfaces/chat";

import { hasAttachments } from "./chatShare";

export type AttachmentsKnown = "yes" | "no" | "unknown";

/** What Share knows about a chat's attachments, from its loaded messages. */
export function knownAttachments(messages: readonly ChatMessage[] | undefined): AttachmentsKnown {
  if (!messages) return "unknown";
  return hasAttachments(messages) ? "yes" : "no";
}
