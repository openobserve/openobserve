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
import { reactive } from "vue";
import { routerKey } from "vue-router";

vi.mock("@/services/service_accounts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(), delete: vi.fn(), bulkDelete: vi.fn(), refresh_token: vi.fn() },
  });
});

const accounts = vi.hoisted(() => ({ state: { service_accounts_users: [] as unknown[] } }));

vi.mock("@/composables/iam/usePermissions", async () => {
  const { reactive: makeReactive } = await import("vue");
  accounts.state = makeReactive({ service_accounts_users: [] });
  return { default: () => ({ serviceAccountsState: accounts.state }) };
});

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: false } }));

import ServiceAccountsList from "@/components/iam/serviceAccounts/ServiceAccountsList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import service_accounts from "@/services/service_accounts";
import { queryClient } from "@/composables/query/queryClient";

const SYNTHETIC = "ci-bot.test-org@sa.internal";

let wrapper: VueWrapper | null = null;

const mountList = async (list: () => Promise<unknown>) => {
  vi.mocked(service_accounts.list).mockImplementation(list as never);
  wrapper = mount(ServiceAccountsList, {
    global: {
      plugins: [i18n],
      provide: { store, [routerKey]: { push: vi.fn(), currentRoute: { value: { query: {} } } } },
      stubs: { AddServiceAccount: true, ODialog: true, ODrawer: true, "router-link": true },
    },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  queryClient.clear();
  reactive(accounts.state).service_accounts_users = [];
  store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  store.state.userInfo = { email: "test@example.com" };
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("ServiceAccountsList name and identifier cell", () => {
  const rows = () =>
    Promise.resolve({
      data: {
        data: [
          { email: SYNTHETIC, first_name: "ci-bot", role: "ServiceAccount", created_at: 1 },
          { email: "legacy@example.com", first_name: "legacy", role: "ServiceAccount" },
        ],
      },
    });

  it("left-aligns the name over the identifier instead of stretching the link", async () => {
    await mountList(rows);

    const cell = wrapper!.find(`[data-test="service-accounts-email-${SYNTHETIC}"]`);
    expect(cell.exists()).toBe(true);
    expect(cell.classes()).toContain("items-start");
  });

  it("cuts a long identifier with an ellipsis and keeps its full text reachable", async () => {
    await mountList(rows);

    const cell = wrapper!.find(`[data-test="service-accounts-email-${SYNTHETIC}"]`);
    const identifier = cell.find('[data-test="service-accounts-identifier"]');
    expect(identifier.text()).toBe(SYNTHETIC);
    expect(identifier.classes()).toContain("truncate");
    expect(identifier.attributes("data-o-tooltip-trigger")).toBe("overflow");
  });

  it("leaves an account created outside the UI as a single link line", async () => {
    await mountList(rows);

    const cell = wrapper!.find('[data-test="service-accounts-email-legacy@example.com"]');
    expect(cell.find('[data-test="service-accounts-identifier"]').exists()).toBe(false);
  });
});

describe("ServiceAccountsList create action", () => {
  const refused = () => Promise.reject({ response: { status: 403 }, status: 403 });
  const empty = () => Promise.resolve({ data: { data: [] } });

  it("is enabled when the list loads", async () => {
    await mountList(empty);
    const add = wrapper!.find('[data-test="service-accounts-add-btn"]');
    expect(add.attributes("aria-disabled")).toBeUndefined();
  });

  it("is disabled, with the reason, when the role cannot read the list", async () => {
    await mountList(refused);
    const add = wrapper!.find('[data-test="service-accounts-add-btn"]');
    expect(add.attributes("aria-disabled")).toBe("true");
    expect(add.text()).toContain("You can't create service accounts");
  });
});
