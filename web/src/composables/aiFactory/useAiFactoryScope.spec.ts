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

import { scopeQuery, windowOf } from "./useAiFactoryScope";

const MINUTE_US = 60_000_000;

describe("aiFactory scope", () => {
  it("carries only the shared scope keys between tabs", () => {
    expect(
      scopeQuery({ period: "6h", site: "s1", tenant: "acme", rack: "r01", host: "h1", gpu: "g" }),
    ).toEqual({ period: "6h", tenant: "acme" });
    expect(scopeQuery({ site: "  ", tenant: 5 })).toEqual({});
  });

  it("resolves a relative range against the anchor and keeps an absolute range as-is", () => {
    const anchor = 100 * MINUTE_US;
    expect(
      windowOf({ type: "relative", relativeTimePeriod: "15m", startTime: 0, endTime: 0 }, anchor),
    ).toEqual({ start: 85 * MINUTE_US, end: anchor });
    expect(
      windowOf({ type: "absolute", relativeTimePeriod: null, startTime: 5, endTime: 9 }, anchor),
    ).toEqual({ start: 5, end: 9 });
  });
});
