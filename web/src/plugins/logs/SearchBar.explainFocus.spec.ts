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
import { describe, it, expect, afterEach } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createRouter, createMemoryHistory } from "vue-router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

describe("SearchBar - More Actions menu focus around Explain query", () => {
  let wrapper: VueWrapper<any> | undefined;

  const closeMenu = async (openExplain: boolean) => {
    wrapper = mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true, QueryPlanDialog: true },
      },
    });
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "app_logs"';
    await flushPromises();
    if (openExplain) wrapper.vm.openExplainDialog();
    const event = new Event("focus.autoFocusOnUnmount", { cancelable: true });
    wrapper.vm.keepFocusInExplainDialog(event);
    return event;
  };

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("does not return focus to the menu trigger when the menu opened Explain query", async () => {
    expect((await closeMenu(true)).defaultPrevented).toBe(true);
  });

  it("returns focus to the menu trigger when the menu closes for anything else", async () => {
    expect((await closeMenu(false)).defaultPrevented).toBe(false);
  });
});
