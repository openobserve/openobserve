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
import IncidentMapNodeCalls from "./IncidentMapNodeCalls.vue";

const graph = {
  nodes: [{ id: "web" }, { id: "operator", label: "ledger-operator" }, { id: "db" }],
  edges: [
    { from: "web", to: "operator", total_requests: 720, failed_requests: 295 },
    { from: null, to: "operator", total_requests: 50 },
    { from: "operator", to: "db", total_requests: 3000, failed_requests: 0 },
    { from: "operator", to: "operator", total_requests: 9 },
    { from: "operator", to: "gone", total_requests: 9 },
  ],
};
const mountCalls = (nodeId: string) =>
  mount(IncidentMapNodeCalls, {
    props: { nodeId, graph, windowMinutes: 10 },
    global: { plugins: [i18n] },
  });

describe("IncidentMapNodeCalls", () => {
  it("lists who calls the service and what it calls, leaving out itself and peers off the map", () => {
    const wrapper = mountCalls("operator");
    const calledBy = wrapper.get('[data-test="incident-map-node-called-by"]').text();
    expect(calledBy).toContain("Called by · 1");
    expect(calledBy).toContain("72/min");
    expect(calledBy).toContain("41.0% failed");
    expect(wrapper.get('[data-test="incident-map-node-calls"]').text()).toContain("300/min");
    expect(wrapper.find('[data-test="incident-map-node-failed-db"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("gone");
  });

  it("asks for the service that was clicked", async () => {
    const wrapper = mountCalls("operator");
    await wrapper.get('[data-test="incident-map-node-called-by-web"]').trigger("click");
    expect(wrapper.emitted("select")).toEqual([["web"]]);
  });

  it("draws nothing for a service with no calls", () => {
    expect(mountCalls("lonely").find("section").exists()).toBe(false);
  });
});
