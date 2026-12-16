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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import TraceDetails from "@/plugins/traces/TraceDetails.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { http, HttpResponse } from "msw";
import tracesMockData from "@/test/unit/mockData/traces";

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal()) as { default: Record<string, unknown> };
  return { default: { ...actual.default, isEnterprise: "true", isCloud: "false" } };
});

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({ showErrorNotification: vi.fn() }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn().mockResolvedValue({ list: [{ name: "test-stream" }] }),
    getStream: vi.fn().mockResolvedValue({ name: "test-stream", schema: [] }),
  }),
}));

vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: () => ({ loadKeyFields: vi.fn().mockResolvedValue({}) }),
  TRACE_SERVICE_DETECTION_KEY: Symbol("traceServiceDetection"),
  initServiceCorrelationProviders: vi.fn(),
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
node.style.height = "1024px";
document.body.appendChild(node);

const STUBS = {
  "chart-renderer": { template: "<div />", props: ["data", "id"] },
  "trace-tree": {
    template: '<div data-test="trace-tree" />',
    props: ["collapseMapping", "spans", "baseTracePosition", "spanDimensions", "spanMap"],
    methods: { scrollToSpan: vi.fn(), nextMatch: vi.fn(), prevMatch: vi.fn() },
  },
  "trace-header": { template: "<div />", props: ["baseTracePosition", "splitterWidth"] },
  "trace-details-sidebar": { template: "<div />", props: ["span", "baseTracePosition"] },
  TraceAnnotateMenu: {
    name: "TraceAnnotateMenu",
    props: ["refType", "refId", "refTraceStartTime", "sourceStream", "buttonLabel", "compact"],
    template: '<button type="button">{{ compact ? "" : buttonLabel }}</button>',
  },
};

const TARGET_ID = "ai-trace-drawer-actions";
const EVALUATE = '[data-test="trace-details-evaluate-trace-btn"]';
const ANNOTATE = '[data-test="trace-details-annotate-trace-btn"]';
const DATASET = '[data-test="trace-details-dataset-trace-btn"]';
const ORDER_KEY = "o2_trace_tab_order";

// A prompt attribute makes the trace previewable, which manual evaluation needs.
function previewableSpans() {
  const hits = JSON.parse(JSON.stringify(tracesMockData.tracesDetails.traceSpans.hits));
  hits[0].attributes_prompt = "Summarise the ticket";
  return hits;
}

describe("TraceDetails - AI drawer actions", () => {
  let wrapper: VueWrapper | undefined;
  let target: HTMLElement;
  let onlineEvalsEnabled: unknown;

  async function mountWith(props: Record<string, unknown> = {}) {
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: {
        mode: "embedded",
        traceIdProp: "test-trace-id",
        streamNameProp: "test-stream",
        spanListProp: previewableSpans(),
        startTimeProp: 1752490492843,
        endTimeProp: 1752490493164,
        showBackButton: false,
        showShareButton: false,
        showCloseButton: false,
        showExpandButton: false,
        ...props,
      },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    return wrapper;
  }

  function actionButton(w: VueWrapper, dataTest: string) {
    return w.findAllComponents(OButton).find((b) => b.attributes("data-test") === dataTest);
  }

  beforeEach(() => {
    const org = store.state.selectedOrganization.identifier;
    globalThis.server.use(
      http.get(`${store.state.API_ENDPOINT}/api/${org}/settings/v2/key_fields`, () =>
        HttpResponse.json({ setting_value: {} }),
      ),
      http.post(`${store.state.API_ENDPOINT}/api/${org}/_search`, () =>
        HttpResponse.json({ took: 0, hits: [], total: 0, from: 0, size: 0 }),
      ),
    );
    onlineEvalsEnabled = store.state.zoConfig.online_evals_enabled;
    store.state.zoConfig.online_evals_enabled = true;
    localStorage.removeItem(ORDER_KEY);
    target = document.createElement("div");
    target.id = TARGET_ID;
    document.body.appendChild(target);
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    target.remove();
    store.state.zoConfig.online_evals_enabled = onlineEvalsEnabled;
    localStorage.removeItem(ORDER_KEY);
    vi.restoreAllMocks();
  });

  it("keeps the LLM actions out of an embedded trace view that is not the AI drawer", async () => {
    const w = await mountWith();
    expect(w.find(EVALUATE).exists()).toBe(false);
    expect(w.find(DATASET).exists()).toBe(false);
    expect(target.childElementCount).toBe(0);
  });

  it("renders the actions inside the actionsTarget element, not inline in the header", async () => {
    const w = await mountWith({ aiActions: true, actionsTarget: `#${TARGET_ID}` });
    for (const selector of [EVALUATE, ANNOTATE, DATASET]) {
      expect(target.querySelector(selector)).not.toBeNull();
      expect(w.element.querySelector(selector)).toBeNull();
    }
  });

  it("renders the actions inline in the header when no target is given", async () => {
    const w = await mountWith({ aiActions: true });
    for (const selector of [EVALUATE, ANNOTATE, DATASET]) {
      expect(w.element.querySelector(selector)).not.toBeNull();
    }
    expect(target.childElementCount).toBe(0);
  });

  it("labels each action when not compact", async () => {
    const w = await mountWith({ aiActions: true, actionsTarget: `#${TARGET_ID}` });
    expect(target.querySelector(EVALUATE)?.textContent?.trim()).toBe("Evaluate");
    expect(target.querySelector(ANNOTATE)?.textContent?.trim()).toBe("Annotate");
    expect(target.querySelector(DATASET)?.textContent?.trim()).toBe("Add to dataset");
    expect(actionButton(w, "trace-details-evaluate-trace-btn")?.props("size")).toBe("sm-toolbar");
  });

  it("shows icon-only actions named by aria-label and tooltip when compact", async () => {
    const w = await mountWith({
      aiActions: true,
      actionsTarget: `#${TARGET_ID}`,
      compactActions: true,
    });
    for (const [dataTest, label] of [
      ["trace-details-evaluate-trace-btn", "Evaluate"],
      ["trace-details-dataset-trace-btn", "Add to dataset"],
    ]) {
      const button = actionButton(w, dataTest);
      expect(button?.props("size")).toBe("icon-sm");
      expect(button?.text()).toBe("");
      expect(button?.attributes("aria-label")).toBe(label);
      expect(button?.findComponent({ name: "OTooltip" }).props("content")).toBe(label);
    }
    const annotate = w.findComponent({ name: "TraceAnnotateMenu" });
    expect(annotate.props("compact")).toBe(true);
  });

  it("names each view tab by aria-label and tooltips the name only when the bar is too narrow for labels", async () => {
    type ResizeCallback = (entries: { contentRect: { width: number } }[]) => void;
    const observed = new Map<Element, ResizeCallback>();
    const original = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: ResizeCallback) {}
        observe(el: Element) {
          observed.set(el, this.cb);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const w = await mountWith({ aiActions: true, actionsTarget: `#${TARGET_ID}` });
    const tab = w.find('[data-test="trace-details-flame-graph-tab"]');
    const tooltip = () =>
      w.findAllComponents(OTooltip).find((tip) => tip.props("content") === "Flame Graph");
    expect(tab.attributes("aria-label")).toBe("Flame Graph");
    const bar = w.find(".trace-details-view-tabs").element.parentElement as Element;
    const resize = (width: number) => observed.get(bar)?.([{ contentRect: { width } }]);
    const label = () => tab.findAll("span").find((el) => el.text() === "Flame Graph");
    expect(label()?.classes()).toContain("@max-[55.5rem]/tabs:hidden");

    resize(895);
    await flushPromises();
    expect(tooltip()?.props("disabled")).toBe(true);

    resize(880);
    await flushPromises();
    expect(tooltip()?.props("content")).toBe("Flame Graph");
    expect(tooltip()?.props("disabled")).toBe(false);

    // A typed query adds the match counter, so the labels need the wider bar.
    await w.find('[data-test="trace-details-search-input"] input').setValue("agent");
    resize(895);
    await flushPromises();
    expect(label()?.classes()).toContain("@max-[62rem]/tabs:hidden");
    expect(tooltip()?.props("disabled")).toBe(false);

    resize(1007);
    await flushPromises();
    expect(tooltip()?.props("disabled")).toBe(true);
    vi.stubGlobal("ResizeObserver", original);
  });

  it("applies and persists the tab order the tab bar reports on reorder", async () => {
    const w = await mountWith({ aiActions: true, actionsTarget: `#${TARGET_ID}` });
    const tabs = w
      .findAllComponents(OToggleGroup)
      .find((group) => group.find('[data-test="trace-details-waterfall-tab"]').exists());
    expect(tabs?.props("reorderable")).toBe(true);

    tabs?.vm.$emit("reorder", { from: "map", to: "waterfall", before: true });
    await flushPromises();

    const order = Array.from(
      w.element.querySelectorAll('[data-test^="trace-details-"][data-test$="-tab"]'),
    ).map((el) => el.getAttribute("data-test"));
    expect(order.indexOf("trace-details-map-tab")).toBeLessThan(
      order.indexOf("trace-details-waterfall-tab"),
    );
    expect(JSON.parse(localStorage.getItem(ORDER_KEY) ?? "[]")[0]).toBe("map");
  });
});
