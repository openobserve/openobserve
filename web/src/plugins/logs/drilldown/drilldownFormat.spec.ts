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
import { formatValue } from "./drilldownFormat";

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
