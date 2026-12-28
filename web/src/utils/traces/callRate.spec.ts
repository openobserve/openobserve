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
import { callErrorPercent, callHealth, callRateText, windowMinutesOf } from "./callRate";

describe("call rates", () => {
  it("spreads the calls over the window", () => {
    expect(windowMinutesOf({ startTime: 0, endTime: 600_000_000 })).toBe(10);
    expect(callRateText({ total_requests: 720 }, 10)).toBe("72/min");
    expect(callRateText({ total_requests: 15 }, 10)).toBe("1.5/min");
    expect(callRateText({ total_requests: 12_000 }, 10)).toBe("1.2K/min");
    expect(callRateText({ total_requests: 3 }, 60)).toBe("<1/min");
  });

  it("has no rate without calls or a window", () => {
    expect(callRateText({ total_requests: 0 }, 10)).toBeNull();
    expect(callRateText({}, 10)).toBeNull();
    expect(callRateText({ total_requests: 5 }, 0)).toBeNull();
  });

  it("reads health from the counts", () => {
    expect(callErrorPercent({ total_requests: 200, failed_requests: 82 })).toBe(41);
    expect(callErrorPercent({ failed_requests: 2 })).toBe(0);
    expect(callHealth({ total_requests: 200, failed_requests: 82 })).toBe("critical");
    expect(callHealth({ total_requests: 200, failed_requests: 1 })).toBe("healthy");
  });
});
