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

import { aiFactoryStateFromNames } from "./useAiFactoryDetection";

describe("aiFactoryStateFromNames", () => {
  it("is unknown until the stream list has loaded", () => {
    expect(aiFactoryStateFromNames(null)).toBe("unknown");
  });

  it("detects dcgm-exporter streams, case-insensitively, from two matches", () => {
    expect(aiFactoryStateFromNames(["dcgm_fi_dev_gpu_temp", "DCGM_FI_PROF_SM_ACTIVE", "up"])).toBe(
      "detected",
    );
  });

  it("is undetected with fewer than two dcgm streams", () => {
    expect(aiFactoryStateFromNames(["dcgm_fi_dev_gpu_temp", "system_cpu_time"])).toBe("undetected");
    expect(aiFactoryStateFromNames([])).toBe("undetected");
  });
});
