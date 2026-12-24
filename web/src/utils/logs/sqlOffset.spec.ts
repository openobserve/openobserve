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
import { isOffsetOnlyLimit } from "@/utils/logs/sqlOffset";

describe("isOffsetOnlyLimit", () => {
  it("is true for the parser's OFFSET-only shape", () => {
    expect(isOffsetOnlyLimit({ seperator: "offset", value: [{ type: "number", value: 5 }] })).toBe(
      true,
    );
  });

  it("is false for LIMIT, LIMIT OFFSET and no limit", () => {
    expect(isOffsetOnlyLimit({ seperator: "", value: [{ type: "number", value: 10 }] })).toBe(
      false,
    );
    expect(
      isOffsetOnlyLimit({
        seperator: "offset",
        value: [
          { type: "number", value: 10 },
          { type: "number", value: 5 },
        ],
      }),
    ).toBe(false);
    expect(isOffsetOnlyLimit(null)).toBe(false);
    expect(isOffsetOnlyLimit(undefined)).toBe(false);
  });
});
