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
import { defineComponent, h } from "vue";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list_org_domains: vi.fn() },
  });
});

import OrgDomainRestrictions from "@/components/settings/OrgDomainRestrictions.vue";
import i18n from "@/locales";
import organizations from "@/services/organizations";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";

const api = organizations as unknown as Record<string, ReturnType<typeof vi.fn>>;
const verified = (domain: string) => ({ domain, verification_state: 1 });
const Dialog = defineComponent({
  name: "OrgDomainBlocklistDialog",
  props: ["open", "blocklist", "domainOptions", "submit"],
  setup: (props) => () => h("div", { "data-open": String(props.open) }),
});

describe("OrgDomainRestrictions Command K block-users pick", () => {
  let wrapper: VueWrapper<any>;

  const mountWith = async (list: Promise<unknown>) => {
    api.list_org_domains.mockReturnValue(list);
    wrapper = mount(OrgDomainRestrictions, {
      props: { orgId: "test-org", config: {} },
      global: {
        plugins: [i18n, withQueryClient(createTestQueryClient())],
        stubs: { OrgDomainBlocklistDialog: Dialog, OTable: true },
      },
    });
  };
  const dialogOpen = () => wrapper.findComponent(Dialog).props("open");

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper?.unmount());

  it("opens the dialog once the domain list has answered, when a domain can be blocked", async () => {
    let release = () => {};
    await mountWith(
      new Promise((resolve) => {
        release = () => resolve({ data: [verified("acme.com")] });
      }),
    );
    wrapper.vm.openPickedAdd();
    await flushPromises();
    expect(dialogOpen()).toBe(false);
    release();
    await flushPromises();
    expect(dialogOpen()).toBe(true);
  });

  it("opens at once when the domain list is already there", async () => {
    await mountWith(Promise.resolve({ data: [verified("acme.com")] }));
    await flushPromises();
    wrapper.vm.openPickedAdd();
    await flushPromises();
    expect(dialogOpen()).toBe(true);
  });

  it("opens nothing when the org owns no verified domain, as the disabled button does", async () => {
    await mountWith(Promise.resolve({ data: [{ domain: "acme.com", verification_state: 0 }] }));
    await flushPromises();
    wrapper.vm.openPickedAdd();
    await flushPromises();
    expect(dialogOpen()).toBe(false);
  });
});
