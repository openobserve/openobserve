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
import SecurityCaseSlaBadge from "./SecurityCaseSlaBadge.vue";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("SecurityCaseSlaBadge", () => {
  it("shows an overdue acknowledgement in the breach colour", () => {
    wrapper = mount(SecurityCaseSlaBadge, {
      props: {
        now: NOW,
        sla: { state: "breached", clock: "ack", due_at: (NOW - 12 * MIN) * 1000 },
      },
    });
    const tag = wrapper.find('[data-test="security-case-sla-breached"]');
    expect(tag.exists()).toBe(true);
    expect(tag.text()).toContain("Ack overdue 12 min");
  });

  it("counts down a resolve target that is due soon", () => {
    wrapper = mount(SecurityCaseSlaBadge, {
      props: {
        now: NOW,
        sla: { state: "due_soon", clock: "resolve", due_at: (NOW + 40 * MIN) * 1000 },
      },
    });
    expect(wrapper.find('[data-test="security-case-sla-due_soon"]').text()).toContain(
      "Resolve due in 40 min",
    );
  });

  it("shows a dash for a case with no running clock", () => {
    wrapper = mount(SecurityCaseSlaBadge, { props: { now: NOW, sla: null } });
    expect(wrapper.find('[data-test="security-case-sla-none"]').exists()).toBe(true);
  });
});
