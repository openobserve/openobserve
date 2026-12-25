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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityRisk from "@/services/securityRisk";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securityRisk", () => ({ default: { entity: vi.fn() } }));

import SecurityEntityRiskHistory from "./SecurityEntityRiskHistory.vue";

const AT = 1_766_000_000_000_000;
let wrapper: VueWrapper | null = null;

const mountHistory = async () => {
  wrapper = mount(SecurityEntityRiskHistory, {
    props: { org: "acme", kind: "user", value: "dave" },
    global: { plugins: [withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityEntityRiskHistory", () => {
  it("reads a week of the entity's risk and lists its contributions", async () => {
    vi.mocked(securityRisk.entity).mockResolvedValue(
      okResponse({
        kind: "user",
        identity: "dave@corp",
        risk: {
          score: 64.2,
          windowPoints: 80,
          tactics: ["execution"],
          sources: ["okta", "edr"],
          lastContributionAt: AT,
          lastNotableAt: null,
        },
        history: [
          {
            _timestamp: AT,
            alert_id: "a1",
            rule: "Password spray",
            points: 50,
            tactics: "credential_access",
            reasons: "threat-intel match",
            source: "okta",
            notable: false,
          },
          { _timestamp: AT - 1, alert_id: "a2", rule: "Odd login", points: 30, source: "edr" },
        ],
        partial: false,
      }) as never,
    );
    const w = await mountHistory();
    expect(securityRisk.entity).toHaveBeenCalledWith("acme", "user", "dave", 7);
    expect(w.find('[data-test="security-entity-risk-summary"]').text()).toContain("Score 64");
    const rows = w.findAll('[data-test="security-entity-risk-contribution"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain("+50");
    expect(rows[0].text()).toContain("Password spray");
    expect(rows[0].text()).toContain("Credential Access");
    expect(rows[0].text()).toContain("Threat-intel match");
  });

  it("says when no detection added risk", async () => {
    vi.mocked(securityRisk.entity).mockResolvedValue(
      okResponse({ kind: "user", identity: "x", risk: null, history: [], partial: true }) as never,
    );
    const w = await mountHistory();
    expect(w.find('[data-test="security-entity-risk-history-empty"]').exists()).toBe(true);
    expect(w.find('[data-test="security-entity-risk-history-partial"]').exists()).toBe(true);
  });
});
