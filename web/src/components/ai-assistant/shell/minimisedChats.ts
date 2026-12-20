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

import type { AssistantSignal } from "@/components/ai-assistant/common/assistantUi";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import type { ThreadPill } from "./threadsBar";

/** The dot each state shows; an idle chat shows none. */
export const MINIMISED_DOT: Record<ThreadPill["signal"], AssistantSignal | null> = {
  running: "working",
  approval: "attention",
  failed: "failed",
  unread: "unread",
  idle: null,
};

const URGENCY: ThreadPill["signal"][] = ["approval", "running", "failed", "unread"];

const STATE_WORD: Partial<Record<ThreadPill["signal"], I18nKey>> = {
  running: "assistant.history.state.answering",
  approval: "assistant.history.state.needsYou",
  failed: "assistant.history.state.failed",
};

/** The most urgent state among the chats, or null when all are quiet. */
export function urgentOf(pills: readonly ThreadPill[]): ThreadPill["signal"] | null {
  return URGENCY.find((signal) => pills.some((pill) => pill.signal === signal)) ?? null;
}

/** A chat's accessible name: its title, then its state when that matters. */
export function minimisedName(item: ThreadPill, t: TranslateFn): I18nText {
  const word = STATE_WORD[item.signal];
  return raw(word ? `${item.title}, ${String(t(word))}` : item.title);
}
