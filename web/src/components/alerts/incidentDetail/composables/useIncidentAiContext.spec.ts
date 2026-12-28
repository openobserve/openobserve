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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick, ref } from "vue";
import { mount } from "@vue/test-utils";

const { registry, createProvider } = vi.hoisted(() => ({
  registry: { register: vi.fn(), setActive: vi.fn(), unregister: vi.fn() },
  createProvider: vi.fn(),
}));
vi.mock("@/composables/contextProviders", () => ({
  contextRegistry: registry,
  createIncidentsContextProvider: createProvider,
}));

import store from "@/test/unit/helpers/store";
import type { IncidentWithAlerts } from "@/services/incidents";
import { useIncidentAiContext } from "./useIncidentAiContext";

describe("useIncidentAiContext", () => {
  const incident = ref<IncidentWithAlerts | null>(null);
  const report = ref("");
  const mountContext = () =>
    mount(
      defineComponent({
        setup() {
          useIncidentAiContext(incident, ref([]), () => report.value);
          return () => null;
        },
      }),
      { global: { plugins: [store] } },
    );

  beforeEach(() => {
    vi.clearAllMocks();
    incident.value = { id: "1", title: "Checkout errors", status: "open" } as IncidentWithAlerts;
    report.value = "";
  });

  it("gives the chat the incident on screen, with the report once it is read", async () => {
    mountContext();
    expect(registry.setActive).toHaveBeenLastCalledWith("incidents");
    expect(createProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "1", title: "Checkout errors", rca_analysis: "" }),
      expect.anything(),
    );

    report.value = "Report of run-7";
    await nextTick();
    expect(createProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ rca_analysis: "Report of run-7" }),
      expect.anything(),
    );
  });

  it("takes it away when the page has no incident, and when it closes", async () => {
    const wrapper = mountContext();
    incident.value = null;
    await nextTick();
    expect(registry.setActive).toHaveBeenLastCalledWith("");

    wrapper.unmount();
    expect(registry.unregister).toHaveBeenCalledWith("incidents");
  });
});
