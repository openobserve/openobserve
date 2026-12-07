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
import { formatValue, formatSideCount } from "./drilldownFormat";

describe("formatValue", () => {
  it("reads epoch values of every resolution as the same date-time in the given timezone", () => {
    const seconds = Date.UTC(2026, 11, 2, 10, 30, 15) / 1000;
    expect(formatValue(seconds, "epoch_s")).toBe("Dec 02 10:30:15");
    expect(formatValue(seconds * 1e3, "epoch_ms")).toBe("Dec 02 10:30:15");
    expect(formatValue(seconds * 1e6, "epoch_us")).toBe("Dec 02 10:30:15");
    expect(formatValue(seconds * 1e9, "epoch_ns")).toBe("Dec 02 10:30:15");
    expect(formatValue(seconds, "epoch_s", "Asia/Kolkata")).toBe("Dec 02 16:00:15");
  });

  it("keeps durations, bytes and plain numbers as before", () => {
    expect(formatValue(2270, "us")).toBe("2.27ms");
    expect(formatValue(null, "epoch_us")).toBe("—");
    expect(formatValue(1500)).toBe("1.5K");
  });
});

describe("formatSideCount", () => {
  it("shortens an exact count the way the chips shorten their totals", () => {
    expect(formatSideCount(872996, 0.192, 4500000, false)).toBe("873K");
    expect(formatSideCount(124476, 0.374, 332800, false)).toBe("124.5K");
    expect(formatSideCount(98765, 0.5, 197530, false)).toBe("98,765");
  });

  it("derives an exact count from the share when only the share is known", () => {
    expect(formatSideCount(null, 0.25, 4000, false)).toBe("1,000");
  });

  it("gives no count for a sampled share", () => {
    expect(formatSideCount(158, 0.079, 6852, true)).toBeNull();
  });

  it("gives no count without a total or a share", () => {
    expect(formatSideCount(null, 0.5, null, false)).toBeNull();
    expect(formatSideCount(null, null, 100, true)).toBeNull();
  });
});
