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
import { describe, expect, it, vi } from "vitest";
import DevOps from "@/components/ingestion/DevOps.vue";
import useIngestionRoutes from "@/composables/shared/useIngestionRoutes";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { ingestionSearchIndex, searchIngestionItems } from "./ingestionSearchIndex";

vi.mock("@/utils/zincutils", () => ({
  getImageURL: vi.fn((path) => `mock-${path}`),
  verifyOrganizationStatus: vi.fn(),
  routeGuard: vi.fn(),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ currentRoute: { value: { name: "jenkins", query: {} } }, push: vi.fn() }),
}));

const devopsEntries = ingestionSearchIndex.filter((item) => item.parentTab === "devops");

const registeredRouteNames = (): Set<string> => {
  const names = new Set<string>();
  const walk = (routes: any[]) =>
    routes.forEach((route) => {
      if (route.name) names.add(route.name);
      if (route.children) walk(route.children);
    });
  const devops = useIngestionRoutes()[0].children.find((child: any) => child.name === "devops");
  walk(devops.children);
  return names;
};

describe("DevOps search index", () => {
  it("finds the GitHub entry by its full name", () => {
    expect(searchIngestionItems("github actions").map((item) => item.name)).toContain(
      "github-actions",
    );
  });

  it("names a DevOps child route for every DevOps entry", () => {
    const routes = registeredRouteNames();
    devopsEntries.forEach((entry) => {
      expect(routes.has(entry.name), `${entry.name} is not a DevOps child route`).toBe(true);
    });
  });

  it("has an entry for every DevOps tab", () => {
    const wrapper = mount(DevOps, {
      props: { currOrgIdentifier: "test-org" },
      global: {
        plugins: [i18n],
        provide: { store },
        stubs: { DataSourceSidebarLayout: true, "router-view": true },
      },
    });
    const entryNames = new Set(devopsEntries.map((entry) => entry.name));
    const tabNames = wrapper.vm.devopsTabs.map((tab: { name: string }) => tab.name);
    wrapper.unmount();
    expect(tabNames.length).toBeGreaterThan(0);
    tabNames.forEach((name: string) => {
      expect(entryNames.has(name), `${name} has no search entry`).toBe(true);
    });
  });
});
