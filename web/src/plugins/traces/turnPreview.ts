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

import { plainStart, renderedStart } from "./markdown";
import type { Turn } from "./threadView.utils";

const PREVIEW_CHARS = 400;

/**
 * Plain text for a turn without its full content yet. It never shows what the full turn would not.
 * `noAnswer` stands in for an answer without such text. Without `parse` it ends at possible markup.
 */
export function turnPreview(turn: Turn, noAnswer: string, parse = true): string {
  const startOf = parse ? renderedStart : plainStart;
  // The user's words leave room for the answer, which a screen reader would miss otherwise.
  const user = turn.followupUsers
    .map((m) => m.content.slice(0, PREVIEW_CHARS))
    .join("\n")
    .slice(0, PREVIEW_CHARS / 2);
  const answer = turn.assistant
    .map((m) => startOf(m.content, PREVIEW_CHARS))
    .join("\n")
    .trim();
  return `${user}\n${answer || noAnswer}`.slice(0, PREVIEW_CHARS).trim();
}
