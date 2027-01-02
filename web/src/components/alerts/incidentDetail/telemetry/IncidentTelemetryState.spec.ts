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
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import IncidentTelemetryState from "./IncidentTelemetryState.vue";

type Props = InstanceType<typeof IncidentTelemetryState>["$props"];
const mountState = (props: Partial<Props>) =>
  mount(IncidentTelemetryState, {
    props: { state: "ready", signal: "logs", ...props },
    slots: { default: "<p data-test='content'>rows</p>" },
    global: { plugins: [i18n, store] },
  });
const text = (key: string) => i18n.global.t(key);

describe("IncidentTelemetryState", () => {
  it("shows the tab's content only when it is ready", () => {
    expect(mountState({}).find("[data-test='content']").exists()).toBe(true);
    for (const state of ["loading", "empty", "error", "locked"] as const) {
      expect(mountState({ state }).find("[data-test='content']").exists()).toBe(false);
    }
  });

  it("adds the tab's own help to the empty state only", () => {
    const mountWith = (props: Partial<Props>) =>
      mount(IncidentTelemetryState, {
        props: { state: "empty", signal: "traces", ...props },
        slots: { empty: "<p data-test='help'>set up</p>" },
        global: { plugins: [i18n, store] },
      });
    expect(mountWith({}).find("[data-test='help']").exists()).toBe(true);
    expect(mountWith({ state: "error" }).find("[data-test='help']").exists()).toBe(false);
  });

  it("names the missing signal, or why nothing could be correlated", () => {
    expect(mountState({ state: "empty", signal: "traces" }).text()).toContain(
      text("alerts.incidents.noCorrelatedTraces"),
    );
    expect(mountState({ state: "empty", emptyReason: "no_service_dimensions" }).text()).toContain(
      text("alerts.incidents.noServiceDimensions"),
    );
  });

  it("draws the app's own empty state for every signal", () => {
    for (const signal of ["logs", "metrics", "traces"] as const) {
      const empty = mountState({ state: "empty", signal }).findComponent(OEmptyState);
      expect(empty.find("svg").exists()).toBe(true);
    }
    expect(mountState({ state: "error" }).findComponent(OEmptyState).exists()).toBe(false);
  });

  it("offers a retry after a failure", async () => {
    const wrapper = mountState({ state: "error", error: "offline" });
    expect(wrapper.text()).toContain("offline");
    await wrapper.get("[data-test='incident-telemetry-retry']").trigger("click");
    expect(wrapper.emitted("retry")).toHaveLength(1);
  });

  it("explains changed disambiguation fields instead, which a retry cannot fix", () => {
    const wrapper = mountState({ state: "error", error: "missing disambiguation fields" });
    expect(wrapper.text()).toContain(text("alerts.incidents.disambiguationChangedMessage"));
    expect(wrapper.find("[data-test='incident-telemetry-retry']").exists()).toBe(false);
  });
});
