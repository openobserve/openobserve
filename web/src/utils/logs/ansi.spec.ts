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

import { describe, expect, it } from "vitest";
import { logLineBody, parseAnsi, stripAnsi } from "./ansi";

describe("parseAnsi", () => {
  it("returns one plain segment without ESC, keeping bare bracket text", () => {
    expect(parseAnsi("[32m plain")).toEqual([{ text: "[32m plain", fg: null, bold: false }]);
  });

  it("nests bold and colour, then resets", () => {
    expect(parseAnsi("\u001b[1ma\u001b[32mb\u001b[22mc\u001b[39md\u001b[1;96me\u001b[0mf")).toEqual(
      [
        { text: "a", fg: null, bold: true },
        { text: "b", fg: 32, bold: true },
        { text: "c", fg: 32, bold: false },
        { text: "d", fg: null, bold: false },
        { text: "e", fg: 96, bold: true },
        { text: "f", fg: null, bold: false },
      ],
    );
  });

  it("consumes other sequences and extended colour arguments", () => {
    expect(parseAnsi("\u001b[2K\u001b[38;5;31mx")).toEqual([{ text: "x", fg: null, bold: false }]);
  });

  it("drops an unterminated sequence", () => {
    expect(stripAnsi("a\u001b[31")).toBe("a");
    expect(stripAnsi("a\u001b")).toBe("a");
  });

  it("strips colour codes", () => {
    expect(stripAnsi("\u001b[32m LOG\u001b[39m  x")).toBe(" LOG  x");
  });
});

describe("logLineBody", () => {
  it("returns only a string body that contains ANSI codes", () => {
    expect(logLineBody({ body: "\u001b[32mx" })).toBe("\u001b[32mx");
    expect(logLineBody({ body: "x" })).toBeNull();
    expect(logLineBody({ body: "" })).toBeNull();
    expect(logLineBody({ body: 1 })).toBeNull();
    expect(logLineBody({})).toBeNull();
  });
});
