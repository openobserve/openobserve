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

import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import { respondMessage } from "@/utils/incidents/respondRules";
import IncidentRespondPanel from "./IncidentRespondPanel.vue";

it("keeps aria-controls on its body and describes a held fold", async () => {
  const wrapper = mount(IncidentRespondPanel, {
    props: { panel: "cause", layout: { state: "fixed", held: false }, timezone: "UTC" },
    slots: { default: "Evidence body" },
  });
  const button = wrapper.get("button");
  const controls = button.attributes("aria-controls");
  expect(button.attributes("aria-expanded")).toBe("true");
  expect(wrapper.get(`[id="${controls}"]`).text()).toBe("Evidence body");
  expect(button.attributes("aria-description")).toBeUndefined();
  await button.trigger("click");
  expect(wrapper.emitted("toggle")).toHaveLength(1);

  await wrapper.setProps({ layout: { state: "line", held: true } });
  expect(button.attributes("aria-expanded")).toBe("false");
  expect(button.attributes("aria-controls")).toBe(controls);
  expect(button.attributes("aria-description")).toBe("Kept for this incident");
  expect(wrapper.get(`[id="${controls}"]`).isVisible()).toBe(false);
  wrapper.unmount();
});

it("preserves warning words on the held Recovery footer", () => {
  const wrapper = mount(IncidentRespondPanel, {
    props: {
      panel: "recovery",
      layout: {
        state: "footer",
        held: true,
        tone: "warning",
        deterioration: respondMessage("recovery.nodata"),
      },
      timezone: "UTC",
    },
  });
  expect(wrapper.text()).toContain("No data · recovery not verified");
  expect(wrapper.classes()).toContain("border-badge-warning-soft-text");
  wrapper.unmount();
});

it("shows Impact deterioration only on the line", async () => {
  const layout = {
    state: "expanded" as const,
    held: false,
    reason: respondMessage("why.dataMissing"),
    deterioration: respondMessage("summary.impactMissing"),
  };
  const wrapper = mount(IncidentRespondPanel, {
    props: { panel: "impact", layout, timezone: "UTC" },
    slots: { default: "<p>Body</p>", right: "<span>Lenses</span>" },
  });
  expect(wrapper.text()).toContain("Lenses");
  expect(wrapper.text()).not.toContain("Not measured: data missing");
  await wrapper.setProps({ layout: { ...layout, state: "line" } });
  expect(wrapper.text()).toContain("Not measured: data missing");
  wrapper.unmount();
});

it("renders Alerts as a line with a trailing disclosure and Timeline without one", async () => {
  const wrapper = mount(IncidentRespondPanel, {
    props: {
      panel: "alerts",
      layout: { state: "line", held: false, summary: respondMessage("summary.noAlerts") },
      timezone: "UTC",
    },
  });
  const alert = wrapper.get("button");
  expect(alert.text()).toMatch(/Alerts\s*None yet/);
  expect(alert.attributes("aria-expanded")).toBe("false");
  expect(wrapper.find(`[id="${alert.attributes("aria-controls")}"]`).exists()).toBe(true);
  await wrapper.setProps({ panel: "timeline", layout: { state: "expanded", held: false } });
  expect(wrapper.get("h2").text()).toBe("Timeline");
  expect(wrapper.find("button").exists()).toBe(false);
  await wrapper.setProps({ layout: { state: "cut", held: false } });
  expect(wrapper.find("section").exists()).toBe(false);
  wrapper.unmount();
});
