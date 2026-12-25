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

import { afterEach, describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { toTimeline } from "@/utils/security/cases";
import SecurityCaseRiskReasons from "./SecurityCaseRiskReasons.vue";

const HOUR_US = 3_600_000_000;
const AT = 1_766_000_000_000_000;

const notableEvent = {
  timestamp: AT,
  type: "RiskNotable",
  data: {
    entity_kind: "host",
    entity: "win-fin-07",
    score: 112.4,
    rules: [
      { rule: "score", value: 110, threshold: 100 },
      {
        rule: "tactics",
        value: 3,
        threshold: 3,
        items: ["discovery", "execution", "credential_access"],
      },
    ],
    contributions: [
      {
        detection: "sigma:recon",
        alert_id: "a-recon",
        alert_name: "Recon",
        rule: "Local account discovery",
        level: "medium",
        points: 30,
        at: AT - 5 * HOUR_US,
        source: "sysmon",
        tactics: ["discovery"],
      },
      {
        detection: "sigma:mimi",
        alert_id: "a-mimi",
        alert_name: "Mimikatz",
        rule: "Mimikatz use",
        level: "high",
        points: 75,
        at: AT - HOUR_US,
        source: "sysmon",
        tactics: ["credential_access"],
        reasons: ["privileged or critical entity"],
      },
    ],
  },
};

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("SecurityCaseRiskReasons", () => {
  it("shows the rules a notable met and its contributions, newest first", () => {
    wrapper = mount(SecurityCaseRiskReasons, {
      props: { entries: toTimeline([notableEvent, { timestamp: AT - 1, type: "Created" }]) },
    });
    const panel = wrapper.find('[data-test="security-case-risk-reasons"]');
    expect(panel.exists()).toBe(true);
    expect(panel.text()).toContain("Risk notable on win-fin-07");
    expect(panel.text()).toContain("Score 112");
    expect(wrapper.find('[data-test="security-case-risk-rule-score"]').text()).toBe(
      "110 risk points in the window (bar 100)",
    );
    expect(wrapper.find('[data-test="security-case-risk-rule-tactics"]').text()).toBe(
      "3 ATT&CK tactics (bar 3): Discovery, Execution, Credential Access",
    );
    const rows = wrapper.findAll('[data-test="security-case-risk-contribution"]');
    expect(rows.map((r) => r.text().split("+")[1]?.slice(0, 2))).toEqual(["75", "30"]);
    expect(rows[0].text()).toContain("Mimikatz use");
    expect(rows[0].text()).toContain("Privileged or critical entity");
  });

  it("renders nothing for a case that no notable raised", () => {
    wrapper = mount(SecurityCaseRiskReasons, {
      props: { entries: toTimeline([{ timestamp: AT, type: "Created" }]) },
    });
    expect(wrapper.find('[data-test="security-case-risk-reasons"]').exists()).toBe(false);
  });

  it("names the notable on the timeline in its own words", () => {
    const [entry] = toTimeline([notableEvent]);
    expect(entry.key).toBe("siem.risk.timeline.notable");
    expect(entry.fullKey).toBe(true);
    expect(entry.risk?.rules).toHaveLength(2);
  });
});
