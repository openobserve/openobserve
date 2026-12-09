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

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createRouter, createMemoryHistory } from "vue-router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const plan = vi.hoisted(() => ({ loads: 0, opens: [] as boolean[] }));

vi.mock("@/components/QueryPlanDialog.vue", async () => {
  plan.loads++;
  const { defineComponent, h, watch } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "QueryPlanDialog",
      props: { modelValue: Boolean, searchObj: Object },
      emits: ["update:modelValue"],
      setup(props) {
        // Same contract as the real dialog: it fetches the plan when modelValue turns true.
        watch(
          () => props.modelValue,
          (open) => plan.opens.push(open),
        );
        return () => h("div", { "data-test": "query-plan-stub", "data-open": props.modelValue });
      },
    }),
  };
});

// Read before any test mounts the bar: a static import would already have loaded it.
const loadedWithBar = plan.loads;

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

describe("SearchBar - Explain query dialog loads on first use", () => {
  let wrapper: VueWrapper<any> | undefined;

  const mountBar = async () => {
    wrapper = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "app_logs"';
    await flushPromises();
    return wrapper;
  };
  const settle = async () => {
    await flushPromises();
    await vi.dynamicImportSettled();
    await flushPromises();
  };

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("does not load the dialog with the search bar", async () => {
    await mountBar();
    expect(loadedWithBar).toBe(0);
    expect(wrapper!.find('[data-test="query-plan-stub"]').exists()).toBe(false);
  });

  it("opens the dialog through its open watcher on first Explain, then again after a close", async () => {
    await mountBar();
    plan.opens.length = 0;
    wrapper!.vm.openExplainDialog();
    await settle();

    const dialog = () => wrapper!.find('[data-test="query-plan-stub"]');
    expect(dialog().attributes("data-open")).toBe("true");
    expect(plan.opens).toEqual([true]);

    wrapper!.findComponent({ name: "QueryPlanDialog" }).vm.$emit("update:modelValue", false);
    await settle();
    expect(wrapper!.vm.showExplainDialog).toBe(false);
    expect(dialog().attributes("data-open")).toBe("false");

    wrapper!.vm.openExplainDialog();
    await settle();
    expect(plan.opens).toEqual([true, false, true]);
    expect(plan.loads).toBe(1);
  });
});
