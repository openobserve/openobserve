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

// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import ExperimentNoHealthyThresholdNotice from "./ExperimentNoHealthyThresholdNotice.vue";

const mockPush = vi.fn();

vi.mock("vue-router", () => ({ useRouter: () => ({ push: mockPush }) }));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "test-org" } } }),
}));

function mountNotice(scoreConfigIds: string[]) {
  return mount(ExperimentNoHealthyThresholdNotice, { props: { scoreConfigIds } });
}

describe("ExperimentNoHealthyThresholdNotice", () => {
  beforeEach(() => mockPush.mockReset());

  it("says why no row gets a verdict and that scorers must pick up the new version", () => {
    const text = mountNotice(["recall"]).text();

    expect(text).toContain("None of these scores has a healthy threshold");
    expect(text).toContain("choose Use latest version and save");
    expect(text).toContain("run the experiments again");
  });

  it("opens the edit dialog of the one score config that needs a threshold", async () => {
    await mountNotice(["recall"])
      .get('[data-test="ai-experiment-no-healthy-threshold-action"]')
      .trigger("click");

    expect(mockPush).toHaveBeenCalledWith({
      name: "aiEvaluations",
      query: { org_identifier: "test-org", tab: "scoreConfigs", action: "update", id: "recall" },
    });
  });

  it.each([[["recall", "cache_tokens"]], [[]]])(
    "opens the score config list when the configs to fix are %j",
    async (ids) => {
      await mountNotice(ids)
        .get('[data-test="ai-experiment-no-healthy-threshold-action"]')
        .trigger("click");

      expect(mockPush).toHaveBeenCalledWith({
        name: "aiEvaluations",
        query: { org_identifier: "test-org", tab: "scoreConfigs" },
      });
    },
  );
});
