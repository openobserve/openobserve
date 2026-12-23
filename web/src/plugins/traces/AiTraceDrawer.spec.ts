// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom

import { computed, defineComponent, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";

const { mockExpand } = vi.hoisted(() => ({
  mockExpand: vi.fn(),
}));

const mockIsMobile = ref(false);
const mockIsTablet = ref(false);

enableAutoUnmount(afterEach);

vi.mock("@/composables/useBreakpoint", () => ({
  default: () => ({
    isMobile: computed(() => mockIsMobile.value),
    isTablet: computed(() => mockIsTablet.value),
    isDesktop: computed(() => !mockIsMobile.value && !mockIsTablet.value),
  }),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useI18nTyped: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}${JSON.stringify(params)}` : key,
    }),
  };
});

// `__esModule` lets defineAsyncComponent unwrap `.default` from the mocked module.
vi.mock("./TraceDetails.vue", async () => {
  const { defineComponent: defineStub, h } = await import("vue");
  return {
    __esModule: true,
    default: defineStub({
      name: "TraceDetails",
      inheritAttrs: false,
      props: [
        "traceIdProp",
        "streamNameProp",
        "spanIdProp",
        "startTimeProp",
        "endTimeProp",
        "mode",
      ],
      setup(props, { expose }) {
        expose({ handleExpandToFullView: mockExpand });
        return () =>
          h("div", {
            "data-test": "trace-details-embedded-stub",
            "data-mode": props.mode,
            "data-trace-id": props.traceIdProp,
            "data-stream": props.streamNameProp,
            "data-span-id": props.spanIdProp,
          });
      },
    }),
  };
});

import AiTraceDrawer from "./AiTraceDrawer.vue";

const ODrawerStub = defineComponent({
  name: "ODrawer",
  props: ["open", "side", "width", "bleed", "title"],
  emits: ["update:open"],
  template: `
    <div v-if="open" :data-side="side" :data-width="width">
      <div class="header-right"><slot name="header-right" /></div>
      <div class="body"><slot /></div>
    </div>
  `,
});

const globalStubs = {
  ODrawer: ODrawerStub,
  OButton: {
    name: "OButton",
    props: ["variant", "size", "iconLeft"],
    emits: ["click"],
    template: `<button class="o-button" @click="$emit('click')"><slot /></button>`,
  },
  OTooltip: { template: "<span><slot /></span>" },
  OSkeleton: { template: '<div class="o-skeleton-stub" />' },
  OEmptyState: { template: '<div class="o-empty-state-stub" />' },
};

async function settleAsyncDrawer() {
  await vi.dynamicImportSettled();
  await flushPromises();
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockIsMobile.value = false;
  mockIsTablet.value = false;
});

describe("AiTraceDrawer", () => {
  const sampleTrace = {
    traceId: "trace-1234567890",
    stream: "ai_traces",
    startTime: 1000,
    endTime: 2000,
    spanId: "span-9",
  };

  it("opens on the right at width 70 on desktop and forwards embedded trace props", async () => {
    const wrapper = mount(AiTraceDrawer, {
      props: { open: true, trace: sampleTrace },
      global: { stubs: globalStubs },
    });
    await settleAsyncDrawer();

    const drawer = wrapper.get('[data-test="ai-trace-drawer"]');
    expect(drawer.attributes("data-side")).toBe("right");
    expect(drawer.attributes("data-width")).toBe("70");
    const embedded = wrapper.get('[data-test="trace-details-embedded-stub"]');
    expect(embedded.attributes("data-mode")).toBe("embedded");
    expect(embedded.attributes("data-trace-id")).toBe("trace-1234567890");
    expect(embedded.attributes("data-stream")).toBe("ai_traces");
    expect(embedded.attributes("data-span-id")).toBe("span-9");
  });

  it("widens to 85 on tablet and 100 on mobile", async () => {
    mockIsTablet.value = true;
    const wrapper = mount(AiTraceDrawer, {
      props: { open: true, trace: sampleTrace },
      global: { stubs: globalStubs },
    });
    await settleAsyncDrawer();
    expect(wrapper.get('[data-test="ai-trace-drawer"]').attributes("data-width")).toBe("85");

    mockIsMobile.value = true;
    await nextTick();
    await flushPromises();
    expect(wrapper.get('[data-test="ai-trace-drawer"]').attributes("data-width")).toBe("100");

    mockIsTablet.value = false;
    await nextTick();
    await flushPromises();
    expect(wrapper.get('[data-test="ai-trace-drawer"]').attributes("data-width")).toBe("100");
  });

  it("wires Open in Traces escape hatch to TraceDetails.handleExpandToFullView", async () => {
    const wrapper = mount(AiTraceDrawer, {
      props: { open: true, trace: sampleTrace },
      global: { stubs: globalStubs },
    });
    await settleAsyncDrawer();

    expect(wrapper.find('[data-test="trace-details-embedded-stub"]').exists()).toBe(true);
    const openBtn = wrapper.get('[data-test="ai-trace-drawer-open-in-traces"]');
    await openBtn.trigger("click");
    expect(mockExpand).toHaveBeenCalledTimes(1);
  });
});
