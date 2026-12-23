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

export interface AnsiSegment {
  text: string;
  fg: number | null;
  bold: boolean;
}

// Full literals so Tailwind emits them; log text never contributes to a class name.
export const ANSI_FG_CLASSES: Readonly<Record<number, string>> = {
  30: "text-log-ansi-black",
  31: "text-log-ansi-red",
  32: "text-log-ansi-green",
  33: "text-log-ansi-yellow",
  34: "text-log-ansi-blue",
  35: "text-log-ansi-magenta",
  36: "text-log-ansi-cyan",
  37: "text-log-ansi-white",
  90: "text-log-ansi-bright-black",
  91: "text-log-ansi-bright-red",
  92: "text-log-ansi-bright-green",
  93: "text-log-ansi-bright-yellow",
  94: "text-log-ansi-bright-blue",
  95: "text-log-ansi-bright-magenta",
  96: "text-log-ansi-bright-cyan",
  97: "text-log-ansi-bright-white",
};

export const ESC = "\u001b";

// Also matches a lone ESC and a sequence cut off before its final byte.
// eslint-disable-next-line no-control-regex
const CSI_RE = /\u001b(?:\[([0-?]*)[ -/]*([@-~])?)?/g;

export function parseAnsi(text: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let fg: number | null = null;
  let bold = false;
  let cursor = 0;

  const push = (end: number) => {
    if (end > cursor) segments.push({ text: text.slice(cursor, end), fg, bold });
  };

  for (const match of text.matchAll(CSI_RE)) {
    push(match.index);
    cursor = match.index + match[0].length;
    if (match[2] !== "m") continue;

    const codes = match[1].split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) {
        fg = null;
        bold = false;
      } else if (code === 1) bold = true;
      else if (code === 22) bold = false;
      else if (code === 39) fg = null;
      else if (ANSI_FG_CLASSES[code]) fg = code;
      // Extended colours carry arguments that must not be read as SGR codes.
      else if (code === 38 || code === 48) i += codes[i + 1] === 5 ? 2 : 4;
    }
  }
  push(text.length);
  return segments;
}

export function stripAnsi(text: string): string {
  return text.includes(ESC) ? text.replace(CSI_RE, "") : text;
}

/** The body a whole-row cell shows in place of its JSON; null unless it carries ANSI codes. */
export function logLineBody(row: unknown): string | null {
  const body = (row as Record<string, unknown> | null)?.body;
  return typeof body === "string" && body.includes(ESC) ? body : null;
}
