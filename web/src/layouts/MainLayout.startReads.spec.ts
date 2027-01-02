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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import { queryClient } from "@/composables/query/queryClient";

vi.mock("@/services/config", () => ({
  default: {
    get_config_full: vi.fn(() =>
      Promise.resolve({ data: { version: "v1", rum: { enabled: false } } }),
    ),
  },
}));

vi.mock("@/services/organizations", () => ({
  default: {
    os_list: vi.fn(() => Promise.resolve({ data: { data: [] } })),
    list: vi.fn(() => Promise.resolve({ data: { data: [] } })),
  },
}));

import organizationService from "@/services/organizations";
import MainLayout from "./MainLayout.vue";
import { startLayoutReads } from "./startReads";

const StubDiv = defineComponent({ setup: () => () => h("div") });

const mountMainLayout = () =>
  mount(MainLayout, {
    global: {
      plugins: [store, i18n, router],
      stubs: {
        AppHeader: StubDiv,
        ONavbar: StubDiv,
        O2AIChat: StubDiv,
        WebinarBanner: StubDiv,
        AnnouncementBanner: StubDiv,
        ShortcutCheatsheet: StubDiv,
        CommunitySlackInvite: StubDiv,
        ThemeSwitcher: StubDiv,
        PredefinedThemes: StubDiv,
        SlackIcon: StubDiv,
        ManagementIcon: StubDiv,
        ODialog: StubDiv,
        "router-view": StubDiv,
      },
    },
  });

// Its own file, because app start reads nothing once a layout in the same page has asked for its list.
describe("MainLayout — org list read at app start", () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    await router.push({ path: "/", query: { org_identifier: "acme" } });
    queryClient.clear();
  });

  afterEach(() => wrapper?.unmount());

  it("uses the org list app start already asked for, and asks again only on ?update_org", async () => {
    startLayoutReads(store.state.userInfo.email);
    wrapper = mountMainLayout();
    await flushPromises();
    expect(organizationService.list).toHaveBeenCalledTimes(1);
    expect(organizationService.os_list).not.toHaveBeenCalled();

    await router.push({ query: { ...router.currentRoute.value.query, update_org: "2" } });
    await flushPromises();
    expect(organizationService.os_list).toHaveBeenCalledTimes(1);
  });
});
