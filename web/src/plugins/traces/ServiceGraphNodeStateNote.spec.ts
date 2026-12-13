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
import ServiceGraphNodeStateNote from "./ServiceGraphNodeStateNote.vue";
import type { TopologyNode } from "@/utils/traces/serviceGraphStates";

const store = { state: { timezone: "UTC" } };
const LAST_SEEN = Date.UTC(2026, 11, 12, 8, 5) * 1000;

const mountNote = (node: TopologyNode) =>
  mount(ServiceGraphNodeStateNote, {
    props: { node },
    global: { plugins: [i18n], provide: { store } },
  });

describe("ServiceGraphNodeStateNote", () => {
  it("names the silence window, the expected calls and when the node was last seen", () => {
    const wrapper = mountNote({
      id: "payments",
      state: "silent",
      last_seen: LAST_SEEN,
      expected: { window_minutes: 15, calls: 240 },
    });

    expect(wrapper.get('[data-test="service-graph-node-state-silent"]').text()).toBe(
      "Silent: no calls in the last 15 min, where it usually carries 240 calls. Last seen 2026-12-12 08:05.",
    );
  });

  it("rounds the expected calls, which the server sends as a float", () => {
    const wrapper = mountNote({
      id: "payments",
      state: "silent",
      last_seen: LAST_SEEN,
      expected: { window_minutes: 15, calls: 47.983333333333334 },
    });

    const text = wrapper.get('[data-test="service-graph-node-state-silent"]').text();
    expect(text).toContain("usually carries 48 calls.");
    expect(text).not.toContain("47.98");
  });

  it.each([
    [1, "usually carries 1 call. Last"],
    [0.4, "usually carries 0 calls. Last"],
    [1240, "usually carries 1240 calls. Last"],
  ])("names the unit and agrees its number: %s", (calls, expected) => {
    const wrapper = mountNote({
      id: "payments",
      state: "silent",
      last_seen: LAST_SEEN,
      expected: { window_minutes: 15, calls },
    });

    expect(wrapper.get('[data-test="service-graph-node-state-silent"]').text()).toContain(expected);
  });

  it("still says silent when no expectation came with it", () => {
    const wrapper = mountNote({ id: "payments", state: "silent", last_seen: LAST_SEEN });

    expect(wrapper.get('[data-test="service-graph-node-state-silent"]').text()).toContain(
      "Silent: no calls now",
    );
  });

  it("notes a remembered idle node and when it was last seen", () => {
    const wrapper = mountNote({
      id: "nightly",
      state: "idle",
      remembered: true,
      last_seen: LAST_SEEN,
    });

    expect(wrapper.get('[data-test="service-graph-node-state-idle"]').text()).toBe(
      "Idle: no calls now, and none expected at this hour. Last seen 2026-12-12 08:05.",
    );
  });

  it("writes nothing for a live node with no state", () => {
    expect(
      mountNote({ id: "web" }).find('[data-test="service-graph-node-state-note"]').exists(),
    ).toBe(false);
  });
});
