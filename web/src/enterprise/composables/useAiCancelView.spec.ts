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

// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, nextTick, ref } from "vue";
import AiCancelView from "@/enterprise/components/AIObservability/AiCancelView.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import { useAiCancelViewState, useAiViewKey } from "./useAiCancelView";

// A panel inside the page with its own view input (a filter) and its own reads.
const Panel = defineComponent({
  props: { filter: { type: String, required: true } },
  setup(props) {
    useAiViewKey(() => props.filter);
    return () => null;
  },
});

const Page = defineComponent({
  components: { AiCancelView, AiCancelGate, AiRefreshControls, Panel },
  setup() {
    const loading = ref(false);
    const range = ref("15m");
    const filter = ref("all");
    const lastRunAt = ref<number | null>(null);
    const refreshes = ref(0);
    return { loading, range, filter, lastRunAt, refreshes };
  },
  template: `<AiCancelView :is-loading="loading" :view-key="range" @refresh="refreshes++">
    <AiRefreshControls data-test="page" :is-loading="loading" :last-run-at="lastRunAt" />
    <AiCancelGate data-test="page-cancelled"><div data-test="page-data" /></AiCancelGate>
    <Panel :filter="filter" />
  </AiCancelView>`,
});

type PageVm = {
  loading: boolean;
  range: string;
  filter: string;
  lastRunAt: number | null;
  refreshes: number;
};

async function mountLoaded() {
  const wrapper = mount(Page);
  const vm = wrapper.vm as unknown as PageVm;
  vm.loading = true;
  await nextTick();
  vm.lastRunAt = 1_000;
  vm.loading = false;
  await nextTick();
  return { wrapper, vm };
}

/** Makes the page's results carry their own view: the main one is of the range `held`. */
const Results = defineComponent({
  props: { held: { type: String, required: true }, range: { type: String, required: true } },
  setup(props) {
    useAiCancelViewState()!.keepWhile(() => props.held === props.range);
    return () => null;
  },
});

/** Starts a load, then presses Cancel; the cancelled load's stamp still lands, like a settling read. */
async function cancelLoad(wrapper: ReturnType<typeof mount>, vm: PageVm) {
  vm.loading = true;
  await nextTick();
  await wrapper.get('[data-test="page-refresh-btn"]').trigger("click");
  vm.lastRunAt = 2_000;
  vm.loading = false;
  await nextTick();
}

/** The refresh button's "Last refreshed" tooltip, which names the stamp it shows. */
const stamp = (wrapper: ReturnType<typeof mount>) =>
  wrapper
    .get('[data-test="page-refresh-btn"]')
    .findComponent({ name: "OTooltip" })
    .props("content");

describe("useAiCancelView: the AI pages' Cancel rule", () => {
  it("keeps the data and its old stamp when a plain Refresh is cancelled", async () => {
    const { wrapper, vm } = await mountLoaded();
    const before = stamp(wrapper);
    expect(before).toBeTruthy();

    await cancelLoad(wrapper, vm);

    expect(wrapper.find('[data-test="page-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="page-data"]').exists()).toBe(true);
    expect(stamp(wrapper)).toBe(before);
  });

  it("clears to the cancelled state, with no stamp, when the range changed before Cancel", async () => {
    const { wrapper, vm } = await mountLoaded();
    vm.range = "1h";

    await cancelLoad(wrapper, vm);

    expect(wrapper.find('[data-test="page-cancelled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="page-data"]').exists()).toBe(false);
    expect(stamp(wrapper)).toBe(stamp(mount(Page)));
  });

  it("counts a panel's own filter as part of the view", async () => {
    const { wrapper, vm } = await mountLoaded();
    vm.filter = "errors";

    await cancelLoad(wrapper, vm);

    expect(wrapper.find('[data-test="page-cancelled"]').exists()).toBe(true);
  });

  it("clears the cancelled state when its Refresh starts the next load", async () => {
    const { wrapper, vm } = await mountLoaded();
    vm.range = "1h";
    await cancelLoad(wrapper, vm);

    await wrapper.get('[data-test="o2-empty-state-action-refresh"]').trigger("click");
    expect(vm.refreshes).toBe(1);
    vm.loading = true;
    await nextTick();
    vm.loading = false;
    await nextTick();

    expect(wrapper.find('[data-test="page-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="page-data"]').exists()).toBe(true);
  });

  it("draws the cancelled state with Logs' layout and its Refresh card", async () => {
    const { wrapper, vm } = await mountLoaded();
    vm.range = "1h";
    await cancelLoad(wrapper, vm);

    expect(wrapper.get('[data-test="page-cancelled"]').classes()).toContain("o2-empty-state--hero");
    const card = wrapper.findComponent(EmptyStateActionCard);
    expect(card.exists()).toBe(true);
    expect(card.attributes("data-test")).toBe("o2-empty-state-action-refresh");
  });

  it("asks the page's own rule when its results carry their view, not which load finished last", async () => {
    const wrapper = mount({
      components: { AiCancelView, AiCancelGate, AiRefreshControls, Results },
      data: () => ({ loading: true, range: "1h", held: "1h", lastRunAt: 1_000 }),
      template: `<AiCancelView :is-loading="loading" :view-key="range">
        <AiRefreshControls data-test="page" :is-loading="loading" :last-run-at="lastRunAt" />
        <AiCancelGate data-test="page-cancelled"><div data-test="page-data" /></AiCancelGate>
        <Results :held="held" :range="range" />
      </AiCancelView>`,
    });
    const isCancelled = () => wrapper.find('[data-test="page-cancelled"]').exists();

    // No load ever finished, but the result of this range is there.
    await cancelLoad(wrapper, wrapper.vm as unknown as PageVm);
    expect(isCancelled()).toBe(false);

    await wrapper.setData({ range: "15m" });
    expect(isCancelled()).toBe(true);
    expect(stamp(wrapper)).toBe(stamp(mount(Page)));
  });

  it("treats a cancelled first load as a view that never loaded", async () => {
    const wrapper = mount(Page);
    const vm = wrapper.vm as unknown as PageVm;

    await cancelLoad(wrapper, vm);

    expect(wrapper.find('[data-test="page-cancelled"]').exists()).toBe(true);
  });
});
