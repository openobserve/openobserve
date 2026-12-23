// @vitest-environment jsdom
import { defineComponent, nextTick, ref } from "vue";
import { mount, type VueWrapper } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import AiCancelView from "@/enterprise/components/AIObservability/AiCancelView.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import ORefreshAge from "@/lib/core/RefreshButton/ORefreshAge.vue";
import QualityRefreshControls from "./QualityRefreshControls.vue";

const shortcuts = vi.hoisted(() => ({ handlers: new Map<string, () => void>() }));
vi.mock("@/lib/vue-shortcut-manager", () => ({
  useShortcuts: (list: { id?: string; handler: () => void }[]) =>
    list.forEach(({ id, handler }) => id && shortcuts.handlers.set(id, handler)),
}));

// The Quality tab's wiring in OnlineEvals: the real cancel view, controls and gate.
const Page = defineComponent({
  components: { AiCancelView, AiCancelGate, QualityRefreshControls },
  setup() {
    return {
      loading: ref(false),
      range: ref("15m"),
      lastRunAt: ref<number | null>(1_000),
      refreshes: ref(0),
      cancels: ref(0),
    };
  },
  template: `<AiCancelView :is-loading="loading" :view-key="range" @refresh="refreshes++">
    <QualityRefreshControls
      :is-loading="loading"
      :last-run-at="lastRunAt"
      @refresh="refreshes++"
      @cancel="cancels++"
    />
    <AiCancelGate data-test="quality-cancelled"><div data-test="quality-data" /></AiCancelGate>
  </AiCancelView>`,
});

type PageVm = {
  loading: boolean;
  range: string;
  lastRunAt: number | null;
  refreshes: number;
  cancels: number;
};

const pressR = () => shortcuts.handlers.get("aiPageRefresh")!();
const age = (wrapper: VueWrapper) => wrapper.findComponent(ORefreshAge).props("lastRunAt");

/** Starts the load, then presses Cancel; the cancelled load's stamp still lands. */
async function cancelLoad(wrapper: VueWrapper, vm: PageVm) {
  vm.loading = true;
  await nextTick();
  await wrapper.get('[data-test="quality-refresh-btn"]').trigger("click");
  vm.lastRunAt = 2_000;
  vm.loading = false;
  await nextTick();
}

describe("QualityRefreshControls", () => {
  it("refreshes on R through the cancel view, so R then Cancel keeps the scores shown", async () => {
    // Shown from the cache, with no load of its own yet.
    const wrapper = mount(Page);
    const vm = wrapper.vm as unknown as PageVm;
    pressR();
    expect(vm.refreshes).toBe(1);

    await cancelLoad(wrapper, vm);
    expect(vm.cancels).toBe(1);
    expect(wrapper.find('[data-test="quality-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="quality-data"]').exists()).toBe(true);
    expect(age(wrapper)).toBe(1_000);
  });

  it("ignores R while a load runs", async () => {
    const wrapper = mount(Page);
    const vm = wrapper.vm as unknown as PageVm;
    vm.loading = true;
    await nextTick();
    pressR();
    expect(vm.refreshes).toBe(0);
  });

  it("drops the header age when a cancelled range change clears the view", async () => {
    const wrapper = mount(Page);
    const vm = wrapper.vm as unknown as PageVm;
    pressR();
    vm.range = "1h";
    await cancelLoad(wrapper, vm);
    expect(wrapper.find('[data-test="quality-cancelled"]').exists()).toBe(true);
    expect(age(wrapper)).toBeNull();
  });
});
