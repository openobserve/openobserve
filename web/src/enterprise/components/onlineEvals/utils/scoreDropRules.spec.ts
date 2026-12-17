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

import { describe, it, expect } from "vitest";
import type { ScoreConfig } from "@/services/online-evals.service";
import { scoreDropRules } from "./scoreDropRules";

const config = (c: Record<string, unknown>) => ({ id: "row", ...c }) as unknown as ScoreConfig;

describe("scoreDropRules", () => {
  it("keys each rule by the config id the scores carry, with its own healthy rule", () => {
    expect(
      scoreDropRules([
        config({
          entity_id: "hal",
          data_type: "numeric",
          healthy_threshold: { value: 0.2, direction: "lte" },
        }),
        config({
          entityId: "bias",
          dataType: "boolean",
          healthyThreshold: { healthyValue: false },
        }),
        config({
          entity_id: "tox",
          data_type: "categorical",
          healthy_threshold: { healthy_categories: ["low"] },
        }),
      ]),
    ).toEqual([
      { configId: "hal", kind: "numeric", direction: "lte", value: 0.2 },
      { configId: "bias", kind: "boolean", healthy: false },
      { configId: "tox", kind: "categorical", healthy: ["low"] },
    ]);
  });

  it("leaves out a config without a healthy rule, since none of its scores can fail", () => {
    expect(
      scoreDropRules([
        config({ entity_id: "a", data_type: "numeric", healthy_threshold: null }),
        config({ entity_id: "b", data_type: "boolean", healthy_threshold: {} }),
        config({ entity_id: "c", data_type: "categorical", healthy_threshold: {} }),
      ]),
    ).toEqual([]);
  });
});
