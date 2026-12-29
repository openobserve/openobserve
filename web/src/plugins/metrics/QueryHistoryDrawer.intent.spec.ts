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

import { describe, it, expect, vi, afterEach } from "vitest";
import { enableAutoUnmount, mount, flushPromises } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  record: vi.fn(),
  star: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
}));
vi.mock("@/services/query_history", () => ({ default: api }));

import QueryHistoryDrawer from "./QueryHistoryDrawer.vue";

enableAutoUnmount(afterEach);

const view = { render: () => null };

async function mountAt(url: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ name: "metrics", path: "/metrics", component: view }],
  });
  await router.push(url);
  const wrapper = mount(QueryHistoryDrawer, {
    global: {
      plugins: [store, router],
      stubs: {
        ODrawer: {
          props: ["open", "size"],
          template: `<div v-if="open" data-stub="drawer"><slot /></div>`,
        },
        ODropdown: { template: `<div @click.stop><slot name="trigger" /><slot /></div>` },
        ODropdownItem: true,
        OTimeCell: true,
        OTooltip: true,
      },
    },
  });
  await flushPromises();
  return { router, wrapper };
}

describe("QueryHistoryDrawer opened from a Command K pick", () => {
  it("opens Recent searches on arrival and leaves the URL without the intent", async () => {
    api.list.mockResolvedValue({ data: [] });
    const { router, wrapper } = await mountAt(
      "/metrics?mode=visualize&action=recent_searches&palette_intent=n1",
    );
    expect(wrapper.find('[data-stub="drawer"]').exists()).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ mode: "visualize" });
  });

  it("stays closed without a pick", async () => {
    const { wrapper } = await mountAt("/metrics?mode=visualize");
    expect(wrapper.find('[data-stub="drawer"]').exists()).toBe(false);
  });

  it("opens again on a repeat pick made while the drawer is closed", async () => {
    api.list.mockResolvedValue({ data: [] });
    const { router, wrapper } = await mountAt("/metrics?mode=visualize");
    await router.push("/metrics?mode=visualize&action=recent_searches&palette_intent=n2");
    await flushPromises();
    expect(wrapper.find('[data-stub="drawer"]').exists()).toBe(true);
  });
});
