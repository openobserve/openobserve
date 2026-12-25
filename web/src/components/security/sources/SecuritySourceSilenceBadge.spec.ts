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
import type { SilenceView } from "@/services/securitySources";
import SecuritySourceSilenceBadge from "./SecuritySourceSilenceBadge.vue";

const NOW = Date.UTC(2026, 11, 25, 12);
const view = (over: Partial<SilenceView> = {}): SilenceView => ({
  mode: "type_default",
  expected_gap_minutes: 60,
  busy_hours: null,
  learned_hours: 12,
  last_data_us: (NOW - 3 * 3_600_000) * 1000,
  silent: false,
  silent_since_us: null,
  outage: false,
  settle_minutes: 15,
  ...over,
});

const mountBadge = (v?: SilenceView) =>
  mount(SecuritySourceSilenceBadge, { props: { view: v, nowMs: NOW } });

describe("SecuritySourceSilenceBadge", () => {
  it("shows the expected cadence of a source that is reporting", () => {
    const w = mountBadge(view());
    expect(w.find('[data-test="security-source-silent"]').exists()).toBe(false);
    const expected = w.find('[data-test="security-source-cadence-expected"]').text();
    expect(expected).toContain("Type default");
    expect(expected).toContain("1 hour");
    expect(expected).toContain("12 of 168");
  });

  it("shows a silent badge with the time since last data", () => {
    const w = mountBadge(view({ silent: true, mode: "override", expected_gap_minutes: 10 }));
    const badge = w.find('[data-test="security-source-silent"]');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toBe("Silent · 3 hours");
    expect(w.find('[data-test="security-source-cadence-expected"]').exists()).toBe(false);
  });

  it("renders nothing for a stream without a silence view", () => {
    expect(mountBadge().find('[data-test="security-source-silence"]').exists()).toBe(false);
  });
});
