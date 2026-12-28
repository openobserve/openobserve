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
import { mount } from "@vue/test-utils";
import awsConfig from "@/aws-exports";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import IncidentSectionTabs from "./IncidentSectionTabs.vue";

const { push, route } = vi.hoisted(() => ({
  push: vi.fn(),
  route: { name: "incidentList", query: { status: "open", page: "3" } },
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRoute: () => route,
  useRouter: () => ({ push }),
}));

const mountTabs = () =>
  mount(IncidentSectionTabs, { global: { plugins: [i18n, store] }, attachTo: document.body });
const tab = (wrapper: ReturnType<typeof mountTabs>, name: string) =>
  wrapper.find(`[data-test="incident-section-tab-${name}"]`);

describe("IncidentSectionTabs", () => {
  beforeEach(() => {
    push.mockClear();
    route.name = "incidentList";
    awsConfig.isEnterprise = "true";
  });

  it("offers the map only where its route is built", () => {
    expect(tab(mountTabs(), "incidentMap").exists()).toBe(true);
    awsConfig.isEnterprise = "false";
    const wrapper = mountTabs();
    expect(tab(wrapper, "incidentMap").exists()).toBe(false);
    expect(tab(wrapper, "incidentInsights").exists()).toBe(true);
  });

  it("opens another section with the org alone, not this page's filters", () => {
    const wrapper = mountTabs();
    wrapper.findComponent({ name: "OTabs" }).vm.$emit("change", "incidentInsights");
    expect(push).toHaveBeenCalledWith({
      name: "incidentInsights",
      query: { org_identifier: "default" },
    });
  });

  it("marks the current page and does not reopen it", () => {
    route.name = "incidentInsights";
    const tabs = mountTabs().findComponent({ name: "OTabs" });
    expect(tabs.props("modelValue")).toBe("incidentInsights");
    tabs.vm.$emit("change", "incidentInsights");
    expect(push).not.toHaveBeenCalled();
  });
});
