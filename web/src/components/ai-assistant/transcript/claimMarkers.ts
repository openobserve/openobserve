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

// Import-free: the assistant runtime loads on every page, the login page included, so it must not pull markdownCore's highlight.js.

// An inline code span is matched first so its `[^a-z]` is kept; only a bare marker is removed.
const PROSE_CLAIM_MARKER =
  /(`+)[^`\n]*?\1|[ \t]*\[\^[A-Za-z0-9_-]{1,64}(?:[ \t]*,[ \t]*\^?[A-Za-z0-9_-]{1,64}){0,15}\]/g;

const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Markdown with claim markers removed outside code, where `[^a-z]` is a character class. */
export function stripProseClaimMarkers(text: string): string {
  let fence = "";
  return text
    .split("\n")
    .map((line) => {
      const marks = CODE_FENCE.exec(line)?.[1] ?? "";
      if (fence) {
        const closes =
          marks[0] === fence[0] && marks.length >= fence.length && !line.trim().slice(marks.length);
        if (closes) fence = "";
        return line;
      }
      if (marks) {
        fence = marks;
        return line;
      }
      return line.replace(PROSE_CLAIM_MARKER, (match, ticks?: string) => (ticks ? match : ""));
    })
    .join("\n");
}
