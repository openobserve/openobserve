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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import type { Router } from "vue-router";

vi.mock("@/services/alert_sources", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(async () => ({ data: { integrations: [] } })),
      listSenders: vi.fn(async () => ({ data: { senders: [] } })),
      setEnabled: vi.fn(),
      rotate: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      update: vi.fn(),
    },
  });
});
vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(async () => ({ data: [] })) },
  });
});

import ExternalAlertSourcesList from "@/components/alerts/ExternalAlertSourcesList.vue";
import i18n from "@/locales";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

describe("ExternalAlertSourcesList Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("alertSources");
    await router.push({ name: "alertSources", query });
    const store = createStore({
      state: {
        selectedOrganization: { identifier: "myorg" },
        zoConfig: { incidents_enabled: true },
        userInfo: { email: "admin@example.com" },
        organizationData: { organizationPasscode: "passcode" },
        API_ENDPOINT: "http://localhost:5080",
      },
    });
    wrapper = mount(ExternalAlertSourcesList, {
      global: { plugins: [router, store, i18n], stubs: { AddExternalAlertSource: true } },
    });
    await flushPromises();
  };

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper?.unmount());

  it("opens the add drawer for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "myorg", action: "add", palette_intent: "a" });
    expect(wrapper.vm.showAddDrawer).toBe(true);
    expect(wrapper.vm.editTargetIntegration).toBeUndefined();
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "myorg" });
  });

  it("opens the drawer again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("alertSources", "a", "myorg"));
    await flushPromises();
    expect(wrapper.vm.showAddDrawer).toBe(true);
    wrapper.vm.showAddDrawer = false;
    await router.push(addPick("alertSources", "b", "myorg"));
    await flushPromises();
    expect(wrapper.vm.showAddDrawer).toBe(true);
  });

  it("leaves a source that is being edited as it is on a repeat pick", async () => {
    await mountAt();
    const source = { id: "s1", name: "pagerduty" };
    wrapper.vm.openEditFor(source);
    await router.push(addPick("alertSources", "a", "myorg"));
    await flushPromises();
    expect(wrapper.vm.showAddDrawer).toBe(true);
    expect(wrapper.vm.editTargetIntegration).toEqual(source);
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showAddDrawer).toBe(false);
  });
});
