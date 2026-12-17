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
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import AlertListSuppressionChip from "./AlertListSuppressionChip.vue";

const RULE = {
  conditions: {
    match: "any",
    items: [{ fn: "alert_firing", args: { alert_id: "a1" }, negate: false }],
  },
  query: { sql: 'SELECT 1 FROM "deployments"' },
  combine: "or",
};
const mountChip = (props: Record<string, unknown>) =>
  mount(AlertListSuppressionChip, { props, global: { plugins: [i18n] } });

describe("AlertListSuppressionChip", () => {
  it("draws nothing for an alert without a rule", () => {
    expect(mountChip({ hasRule: false }).find("span").exists()).toBe(false);
  });

  it("reads the rule when the page knows every name it references", () => {
    const w = mountChip({
      hasRule: true,
      suppression: RULE,
      nameOf: (id: string) => ({ a1: "upstream_down" })[id],
    });
    expect(w.attributes("aria-label")).toBe(
      "Suppresses when upstream_down is firing, or when the query on deployments returns rows.",
    );
  });

  it("draws an icon-only tag", () => {
    expect(mountChip({ hasRule: true }).text()).toBe("");
  });

  it("says only that a rule exists otherwise", () => {
    expect(mountChip({ hasRule: true }).attributes("aria-label")).toBe("Has a suppression rule");
    expect(mountChip({ hasRule: true, suppression: RULE }).attributes("aria-label")).toBe(
      "Has a suppression rule",
    );
  });
});
