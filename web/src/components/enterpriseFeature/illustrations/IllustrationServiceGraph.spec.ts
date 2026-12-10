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
import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";
import IllustrationServiceGraph from "./IllustrationServiceGraph.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.serviceGraph;
const node = (id: string) => `[data-test="enterprise-feature-illustration-node-${id}"]`;
const caption = '[data-test="enterprise-feature-illustration-caption"]';

function mountGraph() {
  return mount(IllustrationServiceGraph, { global: { plugins: [i18n] } });
}

describe("IllustrationServiceGraph", () => {
  it("starts on the failing service and shows the failing edge", () => {
    const wrapper = mountGraph();
    expect(wrapper.find(caption).text()).toContain(copy.payments);
    expect(wrapper.find(caption).text()).toContain(copy.status.failing);
    expect(wrapper.find('[data-test="enterprise-feature-illustration-error-label"]').text()).toBe(
      "14% errors",
    );
  });

  it("draws five nodes that are keyboard focusable buttons", () => {
    const wrapper = mountGraph();
    const nodes = wrapper.findAll('[role="button"]');
    expect(nodes).toHaveLength(5);
    for (const el of nodes) expect(el.attributes("tabindex")).toBe("0");
  });

  it("updates the caption when a service is clicked", async () => {
    const wrapper = mountGraph();
    await wrapper.find(node("frontend")).trigger("click");
    const text = wrapper.find(caption).text();
    expect(text).toContain(copy.frontend);
    expect(text).toContain(copy.status.healthy);
    expect(text).toContain(copy.sentence.frontend);
    expect(wrapper.find(node("frontend")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(node("payments")).attributes("aria-pressed")).toBe("false");
    expect(
      wrapper.find('[data-test="enterprise-feature-illustration-caption-dot"]').classes(),
    ).toContain("bg-success-500");
  });

  it("selects with Enter and Space", async () => {
    const wrapper = mountGraph();
    await wrapper.find(node("checkout")).trigger("keydown", { key: "Enter" });
    expect(wrapper.find(caption).text()).toContain(copy.sentence.checkout);
    await wrapper.find(node("inventory")).trigger("keydown", { key: " " });
    expect(wrapper.find(caption).text()).toContain(copy.sentence.inventory);
  });

  it("draws a keyboard focus ring in a different colour from the selection ring", () => {
    const wrapper = mountGraph();
    const focus = wrapper.find('[data-test="enterprise-feature-illustration-focus-payments"]');
    expect(focus.classes()).toContain("group-focus-visible:stroke-text-heading");
    expect(focus.classes()).not.toContain("stroke-accent");
  });

  it("marks the inferred dependency with a dashed outline", () => {
    const wrapper = mountGraph();
    const dashed = wrapper.findAll("line[stroke-dasharray], circle[stroke-dasharray]");
    expect(dashed.length).toBeGreaterThanOrEqual(2);
  });
});
