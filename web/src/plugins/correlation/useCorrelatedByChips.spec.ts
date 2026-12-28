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
import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { useCorrelatedByChips, type CorrelatedBySource } from "./useCorrelatedByChips";

vi.mock("./correlationHeader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./correlationHeader")>()),
  useLocationDimensions: () => ref<string[]>([]),
}));

const filtered = (filters: Record<string, string>) => ({
  stream_name: "app",
  stream_type: "logs",
  filters,
});
const chipsOf = (source: Partial<CorrelatedBySource>) =>
  useCorrelatedByChips(ref("acme"), { matchedDimensions: {}, logStreams: [], ...source }).chips
    .value;

describe("useCorrelatedByChips", () => {
  it("shows what the streams were matched on, without the service, empty or open values", () => {
    const chips = chipsOf({
      matchedDimensions: { service: "api", region: "", host: SELECT_ALL_VALUE, zone: "a" },
      additionalDimensions: { "k8s-cluster": "prod" },
      logStreams: [
        filtered({ service: "api", region: "", host: "h1", zone: "a", "k8s-cluster": "prod" }),
      ],
    });
    expect(chips.map((chip) => [chip.key, chip.value])).toEqual([
      ["k8s-cluster", "prod"],
      ["zone", "a"],
    ]);
  });

  it("prefers the chips the correlation names itself", () => {
    const chips = chipsOf({
      matchedDimensions: { zone: "a" },
      chipDimensions: { aws_region: "eu" },
      logStreams: [filtered({ zone: "a", aws_region: "eu" })],
    });
    expect(chips.map((chip) => chip.key)).toEqual(["aws_region"]);
    expect(chips[0].label).toBe("AWS Region");
  });
});
