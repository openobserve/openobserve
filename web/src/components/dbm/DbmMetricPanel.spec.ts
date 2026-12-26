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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import i18n from "@/locales";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";
import { raw } from "@/types/i18n";

import DbmMetricPanel from "./DbmMetricPanel.vue";

vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", () => ({
  default: { name: "PanelSchemaRenderer", template: "<div />" },
}));

const EXPLORE = "http://localhost/web/metrics?org_identifier=org1";

const mountPanel = (features: Record<string, string>, props: Record<string, unknown> = {}) =>
  mount(DbmMetricPanel, {
    props: {
      panelKey: "load-cpu",
      title: raw("CPU"),
      schema: { queries: [] },
      startTime: 0,
      endTime: 1,
      exploreUrl: EXPLORE,
      ...props,
    },
    global: {
      plugins: [i18n, createStore({ state: { zoConfig: { features } } })],
      stubs: { PanelSchemaRenderer: true, OSkeleton: true },
    },
  });

describe("DbmMetricPanel explore link", () => {
  it("is a disabled lock with no href when the metrics license is locked", () => {
    const wrapper = mountPanel({ metrics: "locked" });
    const explore = wrapper.find('[data-test="dbm-metric-panel-explore-load-cpu"]');
    expect(explore.element.tagName).toBe("SPAN");
    expect(explore.attributes("aria-disabled")).toBe("true");
    expect(explore.attributes("href")).toBeUndefined();
    expect(wrapper.find('[data-test="dbm-metric-panel-explore-lock-load-cpu"]').exists()).toBe(
      true,
    );
  });

  it("links into the Metrics explorer when the license enables metrics", () => {
    const wrapper = mountPanel({ metrics: "enabled" });
    const explore = wrapper.find('[data-test="dbm-metric-panel-explore-load-cpu"]');
    expect(explore.element.tagName).toBe("A");
    expect(explore.attributes("href")).toBe(EXPLORE);
    expect(wrapper.find('[data-test="dbm-metric-panel-explore-lock-load-cpu"]').exists()).toBe(
      false,
    );
  });
});

describe("DbmMetricPanel on the server stream's columns", () => {
  const SERVER_SCHEMA = { queries: [{ fields: { stream: "_o2_dbm_server" } }] };
  const renderer = (wrapper: ReturnType<typeof mountPanel>) =>
    wrapper.findComponent({ name: "PanelSchemaRenderer" });

  let observer: ReturnType<typeof installFakeIntersectionObserver>;
  // In view from the first frame, so only the column state can hold the renderer back.
  beforeEach(() => {
    observer = installFakeIntersectionObserver({ autoVisible: true });
  });
  afterEach(() => observer.restore());

  it("mounts the renderer once in view when nothing is pending or missing", async () => {
    const wrapper = mountPanel({ metrics: "enabled" }, { schema: SERVER_SCHEMA });
    await flushPromises();
    expect(renderer(wrapper).exists()).toBe(true);
  });

  it("holds the skeleton, with no renderer, until the page has read the columns", async () => {
    const wrapper = mountPanel({ metrics: "enabled" }, { schema: SERVER_SCHEMA, pending: true });
    await flushPromises();
    expect(renderer(wrapper).exists()).toBe(false);
    expect(wrapper.findComponent({ name: "OSkeleton" }).exists()).toBe(true);

    await wrapper.setProps({ pending: false });
    await flushPromises();
    expect(renderer(wrapper).exists()).toBe(true);
  });

  it("sends no query for a column the stream never carried, and names it with the way to set up", async () => {
    const wrapper = mountPanel(
      { metrics: "enabled" },
      { schema: SERVER_SCHEMA, missingField: "o2_dbm_calls" },
    );
    await flushPromises();
    expect(renderer(wrapper).exists()).toBe(false);
    expect(wrapper.findComponent({ name: "OSkeleton" }).exists()).toBe(false);

    const state = wrapper.find('[data-test="dbm-metric-panel-field-missing-load-cpu"]');
    expect(state.text()).toContain("No samples for this chart yet");
    expect(state.text()).toContain("No record in _o2_dbm_server has carried o2_dbm_calls yet.");

    await state.find('[data-test="o2-empty-state-action-primary"]').trigger("click");
    expect(wrapper.emitted("setup")).toHaveLength(1);
  });

  it("still names a refused stream, then a missing one, from the renderer's own error", async () => {
    const wrapper = mountPanel({ metrics: "enabled" }, { schema: SERVER_SCHEMA });
    await flushPromises();

    renderer(wrapper).vm.$emit("error", { code: 403 });
    await flushPromises();
    const refused = wrapper.find('[data-test="dbm-metric-panel-no-access-load-cpu"]');
    expect(refused.text()).toContain("You don't have permission to read _o2_dbm_server.");

    renderer(wrapper).vm.$emit("error", { code: "", message: "Search stream not found" });
    await flushPromises();
    expect(wrapper.find('[data-test="dbm-metric-panel-no-access-load-cpu"]').exists()).toBe(false);
    const missing = wrapper.find('[data-test="dbm-metric-panel-setup-load-cpu"]');
    expect(missing.text()).toContain("No server activity collected yet");
    await missing.find('[data-test="o2-empty-state-action-primary"]').trigger("click");
    expect(wrapper.emitted("setup")).toHaveLength(1);
  });
});

describe("DbmMetricPanel title", () => {
  it("keeps no room for a breakdown picker the panel does not have", () => {
    const heading = (props: Record<string, unknown>) =>
      mountPanel({ metrics: "enabled" }, props).get("h4").element.parentElement!;
    const options = [{ label: "by host", value: "host" }];
    expect(heading({}).children.length).toBe(
      heading({ byOptions: options, by: "host" }).children.length - 1,
    );
  });
});
