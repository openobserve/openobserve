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

import { afterEach, describe, expect, it, beforeEach } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import { raw } from "@/types/i18n";
import AutoResolveConnectionPicker from "./AutoResolveConnectionPicker.vue";

// The dropdown's portal does not open under jsdom, so the stub renders the picker's own rows.
const SelectStub = { template: '<div><slot name="trigger" /><slot name="after-options" /></div>' };

let wrapper: VueWrapper | undefined;

afterEach(() => {
  wrapper?.unmount();
  delete store.state.zoConfig.is_org_admin;
});

beforeEach(() => markFullConfigLoaded("default"));

describe("AutoResolveConnectionPicker", () => {
  it.each([
    ["the plain select", {}],
    ["the form field", { name: "connection_ids" }],
  ])("%s says what an MCP is and links to adding a toolset and to the docs", (_case, extra) => {
    store.state.zoConfig.is_org_admin = true;
    wrapper = mount(AutoResolveConnectionPicker, {
      props: {
        modelValue: [],
        connections: [{ id: "c1", name: "Cluster" }],
        label: raw("MCPs"),
        testPrefix: "p",
        ...extra,
      },
      global: {
        plugins: [i18n, store, router],
        stubs: { OSelect: SelectStub, OFormSelect: SelectStub },
      },
    });

    expect(wrapper.find('[data-test="p-connections-what"]').text()).toContain(
      "An MCP is an integration that connects AutoResolve to a system",
    );
    const add = wrapper.get('[data-test="p-connections-add-toolset"]');
    expect(add.text()).toBe("Add an integration");
    expect(add.attributes("href")).toContain("toolsets");
    expect(add.attributes("href")).toContain("org_identifier=");
    expect(add.attributes("target")).toBe("_blank");
    expect(wrapper.get('[data-test="p-connections-docs"]').attributes("href")).toBe(
      "https://openobserve.ai/docs/integration/ai/custom-toolsets/",
    );
  });

  it("links a member to the docs only, since AI Toolsets is admin only", () => {
    store.state.zoConfig.is_org_admin = false;
    wrapper = mount(AutoResolveConnectionPicker, {
      props: {
        modelValue: [],
        connections: [{ id: "c1", name: "Cluster" }],
        label: raw("MCPs"),
        testPrefix: "p",
      },
      global: {
        plugins: [i18n, store, router],
        stubs: { OSelect: SelectStub, OFormSelect: SelectStub },
      },
    });
    expect(wrapper.find('[data-test="p-connections-add-toolset"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="p-connections-docs"]').exists()).toBe(true);
  });
});
