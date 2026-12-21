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
import type { Router } from "vue-router";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list_org_ingestion_tokens: vi.fn(() => Promise.resolve({ data: { data: [] } })),
      create_org_ingestion_token: vi.fn(),
      enable_disable_org_ingestion_token: vi.fn(),
    },
  });
});

import IngestionTokens from "@/components/iam/IngestionTokens.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

describe("IngestionTokens Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("ingestionTokens");
    await router.push({ name: "ingestionTokens", query });
    wrapper = mount(IngestionTokens, {
      global: {
        plugins: [router, store, i18n],
        stubs: {
          ODialog: { template: '<div v-if="open"><slot /></div>', props: ["open"] },
          OTable: true,
        },
      },
    });
    await flushPromises();
  };

  beforeEach(() => {
    queryClient.clear();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the create form for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(wrapper.vm.showCreateForm).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the form again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("ingestionTokens", "a"));
    await flushPromises();
    expect(wrapper.vm.showCreateForm).toBe(true);
    wrapper.vm.showCreateForm = false;
    await router.push(addPick("ingestionTokens", "b"));
    await flushPromises();
    expect(wrapper.vm.showCreateForm).toBe(true);
  });

  it("keeps the typed name when the form is already open", async () => {
    await mountAt();
    await router.push(addPick("ingestionTokens", "a"));
    await flushPromises();
    const input = wrapper.find('[data-test="ingestion-token-name-input"] input');
    await input.setValue("half-typed");
    await router.push(addPick("ingestionTokens", "b"));
    await flushPromises();
    expect(wrapper.find('[data-test="ingestion-token-name-input"] input').element).toHaveProperty(
      "value",
      "half-typed",
    );
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showCreateForm).toBe(false);
  });
});
