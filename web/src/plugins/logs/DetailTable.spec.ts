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

import { describe, expect, it, beforeEach, vi, afterEach, Mock, onTestFinished } from "vitest";
import { mount, flushPromises, type DOMWrapper } from "@vue/test-utils";
import { copyToClipboard } from "@/utils/clipboard";
import { nextTick } from "vue";

import DetailTable from "@/plugins/logs/DetailTable.vue";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";

const assistantEnv = await vi.hoisted(async () => ({
  gate: (await import("vue")).ref("available"),
  add: (await import("vitest")).vi.fn(),
}));
vi.mock("@/composables/assistant/pure", async (importOriginal) => {
  const { computed } = await import("vue");
  return {
    ...(await importOriginal<typeof import("@/composables/assistant/pure")>()),
    runtimeHandle: () => ({ value: { store: { state: { userOrgKey: "u|org-a" } } } }),
    useAssistantGate: () => computed(() => assistantEnv.gate.value),
  };
});
vi.mock("@/plugins/logs/logsDoors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/logs/logsDoors")>()),
  addDoorToChat: assistantEnv.add,
}));

// A plain (non-reactive) object, so tests that change it remount the component.
const mockStreams = vi.hoisted(() => ({ selected: ["stream1"] }));

// Mock dependencies
vi.mock("@/composables/useLogs/searchState", () => ({
  searchState: () => ({
    searchObj: {
      data: {
        stream: {
          selectedStreamFields: [
            { name: "_timestamp", isSchemaField: true, streams: ["stream1"] },
            { name: "kubernetes_container_name", isSchemaField: true, streams: ["stream1"] },
            { name: "kubernetes_container_hash", isSchemaField: true, streams: ["stream1"] },
          ],
          selectedStream: [...mockStreams.selected],
          selectedFields: ["_timestamp"],
        },
      },
      meta: {
        // The header's traces-stream picker writes the chosen stream back here.
        selectedTraceStream: "",
      },
    },
  }),
}));

vi.mock("@/composables/useLogs/logsUtils", () => ({
  logsUtils: () => ({
    fnParsedSQL: () => ({ columns: [] }),
    hasAggregation: () => false,
  }),
}));

vi.mock("@/utils/zincutils", async () => {
  const actual = await vi.importActual("@/utils/zincutils");
  return {
    ...actual,
    getImageURL: vi.fn(() => "mocked-image-url"),
    mergeRoutes: vi.fn((route1: any) => route1),
  };
});

// Mock Toast
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(),
}));

// The only I/O behind useViewTraceAction is useStreams. Stubbing it here keeps
// the REAL useViewTraceAction in play, so the View Trace gate under test is the
// production one rather than a re-implementation.
const getStreams = vi.hoisted(() => vi.fn());

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams }),
}));

// Mock clipboard utils
vi.mock("@/utils/clipboard", async () => {
  const actual = await vi.importActual("@/utils/clipboard");
  return {
    ...actual,
    copyToClipboard: vi.fn(() => Promise.resolve(true)),
  };
});

// Mock child components
vi.mock("./JsonPreview.vue", () => ({
  default: {
    name: "JsonPreview",
    template: "<div data-test='json-preview'><slot /></div>",
    props: {
      value: { type: null },
      showCopyButton: { type: Boolean, default: false },
      mode: { type: String, default: "" },
      hideViewTrace: { type: Boolean, default: false },
      copyInPlace: { type: Boolean, default: false },
    },
    emits: ["copy", "add-field-to-table", "add-search-term", "view-trace", "closeTable"],
  },
}));

vi.mock("@/components/icons/EqualIcon.vue", () => ({
  default: {
    name: "EqualIcon",
    template: "<div data-test='equal-icon'></div>",
  },
}));

vi.mock("@/components/icons/NotEqualIcon.vue", () => ({
  default: {
    name: "NotEqualIcon",
    template: "<div data-test='not-equal-icon'></div>",
  },
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

describe("DetailTable Component", () => {
  let wrapper: any;

  const defaultProps = {
    modelValue: {
      _timestamp: "1680246906650420",
      kubernetes_container_name: "ziox",
      kubernetes_container_hash:
        "058694856476.dkr.ecr.us-west-2.amazonaws.com/ziox@sha256:3dbbb0dc1eab2d5a3b3e4a75fd87d194e8095c92d7b2b62e7cdbd07020f54589",
      nested: {
        level1: {
          level2: "deep_value",
        },
      },
    },
    currentIndex: 0,
    totalLength: 10,
    streamType: "logs",
  };

  // Shared mount config so extra mounts inside individual tests get exactly the
  // same stubs as the default wrapper built in beforeEach.
  const globalMountOptions = {
    provide: {
      store: store,
    },
    plugins: [i18n, router],
    stubs: {
      OTabs: {
        template: "<div><slot /></div>",
        props: ["modelValue"],
        emits: ["update:modelValue"],
      },
      OTab: {
        template:
          "<div :data-test=\"$attrs['data-test']\" @click=\"$emit('click')\"><slot /></div>",
        props: ["name", "label"],
        emits: ["click"],
      },
      OTabPanels: {
        template: "<div :data-test=\"$attrs['data-test']\"><slot /></div>",
        props: ["modelValue"],
      },
      OTabPanel: {
        template: "<div><slot /></div>",
        props: ["name"],
      },
      OSwitch: {
        template: '<div :data-test="$attrs[\'data-test\']" @click="toggle"><slot /></div>',
        props: ["modelValue", "label"],
        methods: {
          toggle() {
            this.$emit("update:modelValue", !this.modelValue);
          },
        },
        emits: ["update:modelValue"],
      },
      OButton: {
        template:
          '<button @click="$emit(\'click\')" :data-test="$attrs[\'data-test\']" :disabled="$attrs.disabled" :aria-disabled="$attrs.disabled || undefined"><slot /></button>',
        emits: ["click"],
      },
      ODropdown: true,
      ODropdownItem: true,
      ODropdownSeparator: true,
      OSelect: {
        template:
          '<select class="o-select" :data-test="$attrs[\'data-test\']" @change="onChange"><option v-for="opt in options" :key="opt" :value="opt">{{ opt }}</option></select>',
        props: ["modelValue", "options"],
        methods: {
          onChange(e: any) {
            this.$emit("update:modelValue", e.target.value);
          },
        },
        emits: ["update:modelValue"],
      },
      OIcon: {
        template: '<div class="OIcon"><slot /></div>',
      },
      OSpinner: true,
      OSeparator: true,
      OCardSection: {
        template: "<div><slot /></div>",
      },
      OLogsHighLighting: true,
      OChunkedContent: true,
      OTelemetryCorrelationDashboard: true,
      OCorrelatedLogsTable: true,
    },
  };

  beforeEach(async () => {
    // Clear localStorage before each test
    window.localStorage.clear();

    // Mock store state
    store.state.zoConfig = {
      timestamp_column: "_timestamp",
    };

    wrapper = mount(DetailTable, {
      attachTo: "#app",
      props: defaultProps,
      global: globalMountOptions,
    });
    await flushPromises();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllMocks();
    vi.clearAllTimers();
  });

  // Test 1-5: Component Initialization

  // Test 6-10: Template Rendering

  // Test 11-15: Tab Functionality

  it("should render no data message when rowData is empty", async () => {
    wrapper.vm.rowData = [];
    await nextTick();
    wrapper.vm.tab = "table";
    await nextTick();

    const content = wrapper.find('[data-test="log-detail-table-content"]');
    expect(content.text()).toContain("No data available.");
  });

  // Test 16-20: Navigation Controls

  it("should disable previous button when currentIndex is 0", () => {
    const prevButton = wrapper.find('[data-test="log-detail-previous-detail-btn"]');
    expect(prevButton.attributes("aria-disabled")).toBeDefined();
  });

  it("should disable next button when at last index", async () => {
    await wrapper.setProps({ currentIndex: 9, totalLength: 10 });
    const nextButton = wrapper.find('[data-test="log-detail-next-detail-btn"]');
    expect(nextButton.attributes("aria-disabled")).toBeDefined();
  });

  it("should emit showPrevDetail when previous button clicked", async () => {
    await wrapper.setProps({ currentIndex: 1 });
    const prevButton = wrapper.find('[data-test="log-detail-previous-detail-btn"]');
    await prevButton.trigger("click");

    expect(wrapper.emitted().showPrevDetail).toBeTruthy();
    expect(wrapper.emitted().showPrevDetail[0]).toEqual([false, true]);
  });

  // Test 21-25: Search Controls

  describe("search around with multiple streams selected", () => {
    beforeEach(async () => {
      wrapper.unmount();
      mockStreams.selected = ["stream1", "stream2"];
      wrapper = mount(DetailTable, {
        attachTo: "#app",
        props: defaultProps,
        global: globalMountOptions,
      });
      await flushPromises();
    });

    afterEach(() => {
      mockStreams.selected = ["stream1"];
    });

    it("should offer search around when the hit carries its stream name", async () => {
      wrapper.vm.rowData = { _timestamp: 1700000000000000, _stream_name: "stream2" };
      wrapper.vm.tab = "table";
      await nextTick();

      expect(wrapper.vm.canSearchAroundStream).toBe(true);
      expect(wrapper.find('[data-test="logs-detail-table-search-around-btn"]').isVisible()).toBe(
        true,
      );
    });

    it("should hide search around when the hit has no stream name", async () => {
      wrapper.vm.rowData = { _timestamp: 1700000000000000 };
      wrapper.vm.tab = "table";
      await nextTick();

      expect(wrapper.vm.canSearchAroundStream).toBe(false);
      expect(wrapper.find('[data-test="logs-detail-table-search-around-btn"]').isVisible()).toBe(
        false,
      );
    });

    it("should emit the hit, including its stream name, as the search around body", async () => {
      const hit = { _timestamp: 1700000000000000, _stream_name: "stream2" };
      wrapper.vm.rowData = hit;
      wrapper.vm.tab = "table";
      await nextTick();

      await wrapper.find('[data-test="logs-detail-table-search-around-btn"]').trigger("click");

      expect(wrapper.emitted()["search:timeboxed"][0]).toEqual([
        { key: 1700000000000000, size: 10, body: hit },
      ]);
    });
  });

  // Test 26-30: Wrap Toggle Functionality

  // Asserts the handler's observable effect rather than spying on the instance
  // method: the template captures the handler into the vnode at render time, so
  // a spy installed on wrapper.vm afterwards is only picked up if something
  // forces a re-render — which made the old spy-based version silently depend
  // on `tab` actually changing here.
  it("should call toggleWrapLogDetails when wrap toggle changed", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const initialValue = wrapper.vm.shouldWrapValues;

    const wrapToggle = wrapper.find('[data-test="log-detail-wrap-values-toggle-btn"]');
    await wrapToggle.trigger("click");

    expect(setItemSpy).toHaveBeenCalledWith("wrap-log-details", String(!initialValue));
  });

  it("should read wrap setting from localStorage on mount", async () => {
    window.localStorage.setItem("wrap-log-details", "false");

    const newWrapper = mount(DetailTable, {
      attachTo: "#app",
      props: defaultProps,
      global: {
        provide: { store: store },
        plugins: [i18n, router],
      },
    });
    await flushPromises();

    expect(newWrapper.vm.shouldWrapValues).toBe(false);
    newWrapper.unmount();
  });

  it("should set default wrap setting if not in localStorage", async () => {
    window.localStorage.clear();

    const newWrapper = mount(DetailTable, {
      attachTo: "#app",
      props: defaultProps,
      global: {
        provide: { store: store },
        plugins: [i18n, router],
      },
    });
    await flushPromises();

    expect(window.localStorage.getItem("wrap-log-details")).toBe("true");
    newWrapper.unmount();
  });

  // Test 31-35: Field Actions

  it("should emit add:searchterm when toggleIncludeSearchTerm called", () => {
    wrapper.vm.toggleIncludeSearchTerm("test_field", "test_value", "include");

    expect(wrapper.emitted()["add:searchterm"]).toBeTruthy();
    expect(wrapper.emitted()["add:searchterm"][0]).toEqual(["test_field", "test_value", "include"]);
  });

  // Test 36-40: Methods Testing

  it("should flatten JSON objects correctly", () => {
    const testObj = {
      level1: {
        level2: {
          value: "test",
        },
        simple: "value",
      },
      root: "value",
    };

    const flattened = wrapper.vm.flattenJSONObject(testObj, "");

    expect(flattened).toEqual({
      "level1.level2.value": "test",
      "level1.simple": "value",
      root: "value",
    });
  });

  it("should handle primitive values in flattenJSONObject", () => {
    const testObj = {
      string: "test",
      number: 123,
      boolean: true,
      null_value: null,
    };

    const flattened = wrapper.vm.flattenJSONObject(testObj, "");

    expect(flattened["string"]).toBe("test");
    expect(flattened["number"]).toBe(123);
    expect(flattened["boolean"]).toBe(true);
    // null values are treated as objects in JavaScript and flattened recursively
    // Since null has no enumerable properties, it gets filtered out
    expect(flattened["null_value"]).toBeUndefined();
  });

  // Test 41-45: Setup Function Utilities
  it("has the JSON preview confirm a copy on its own button instead of a toast", async () => {
    await flushPromises();
    const mockCopyToClipboard = copyToClipboard as Mock;
    mockCopyToClipboard.mockClear();

    const jsonPreview = wrapper.findComponent({ name: "JsonPreview" });
    expect(jsonPreview.exists()).toBe(true);
    expect(jsonPreview.props("copyInPlace")).toBe(true);

    jsonPreview.vm.$emit("copy", { test: "value" });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it("names the value actions with the field list's words and icons (U7)", async () => {
    wrapper.unmount();
    wrapper = mount(DetailTable, {
      attachTo: "#app",
      props: defaultProps,
      global: {
        ...globalMountOptions,
        stubs: {
          ...globalMountOptions.stubs,
          ODropdown: { template: '<div><slot name="trigger" /><slot /></div>' },
          ODropdownItem: {
            template:
              '<div class="menu-item" :data-test="$attrs[\'data-test\']" :data-icon="$attrs[\'icon-left\']"><slot name="icon-left" /><slot /></div>',
          },
        },
      },
    });
    await flushPromises();
    const items = wrapper.findAll(".menu-item").map((item: DOMWrapper<Element>) => ({
      text: item.text(),
      icon: item.attributes("data-icon"),
    }));
    expect(items.length).toBeGreaterThan(0);
    expect(items).toEqual(
      expect.arrayContaining([
        { text: "Include", icon: undefined },
        { text: "Exclude", icon: undefined },
        { text: "Add field to the table", icon: "visibility" },
      ]),
    );
    const include = wrapper.find('[data-test="log-details-include-field-btn"]');
    const exclude = wrapper.find('[data-test="log-details-exclude-field-btn"]');
    expect(include.findComponent(EqualIcon).exists()).toBe(true);
    expect(exclude.findComponent(NotEqualIcon).exists()).toBe(true);
  });

  it("offers include, exclude and the column eye at the row's end, revealed like the field list's strip (X6)", async () => {
    await flushPromises();
    const field = "kubernetes_container_name";
    const strip = wrapper.find(`[data-test="log-details-row-actions-${field}"]`);
    expect(strip.classes()).toEqual(
      expect.arrayContaining([
        "max-w-0",
        "opacity-0",
        "group-hover/detail-row:max-w-none",
        "group-hover/detail-row:opacity-100",
        "group-has-[:focus-visible]/detail-row:max-w-none",
        "group-has-[:focus-visible]/detail-row:opacity-100",
      ]),
    );
    expect(strip.classes()).not.toContain("hidden");
    await wrapper.find(`[data-test="log-details-row-include-${field}"]`).trigger("click");
    await wrapper.find(`[data-test="log-details-row-exclude-${field}"]`).trigger("click");
    await wrapper.find(`[data-test="log-details-row-column-${field}"]`).trigger("click");
    expect(wrapper.emitted()["add:searchterm"]).toEqual([
      [field, "ziox", "include"],
      [field, "ziox", "exclude"],
    ]);
    expect(wrapper.emitted()["add:table"]).toEqual([[field]]);
    expect(wrapper.find('[data-test="log-details-row-column-_timestamp"]').exists()).toBe(false);
  });

  it.each([false, true])(
    "keeps the row actions beside the value instead of over it, wrap=%s",
    async (wrap) => {
      wrapper.vm.shouldWrapValues = wrap;
      await flushPromises();
      const field = "kubernetes_container_name";
      const strip = wrapper.find(`[data-test="log-details-row-actions-${field}"]`);
      const value = wrapper.find(`[data-test="log-detail-${field}-value"]`);
      expect(strip.element.parentElement).toBe(value.element.parentElement);
      expect(value.element.nextElementSibling).toBe(strip.element);
      expect(strip.classes()).toContain("shrink-0");
      expect(strip.classes()).not.toContain("absolute");
      expect(value.classes()).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
      expect(value.classes()).toContain(wrap ? "whitespace-pre-wrap" : "text-ellipsis");
    },
  );

  it("leaves small screens to the row menu, which holds the same actions", async () => {
    await flushPromises();
    const strip = wrapper.find('[data-test="log-details-row-actions-kubernetes_container_name"]');
    expect(strip.classes()).toContain("max-md:hidden");
  });

  it("should emit add:table when addFieldToTable called", () => {
    wrapper.vm.addFieldToTable("test_field");

    expect(wrapper.emitted()["add:table"]).toBeTruthy();
    expect(wrapper.emitted()["add:table"][0]).toEqual(["test_field"]);
  });

  // Test 46-50: Computed Properties and Reactive Behavior

  // Test 51-55: Edge Cases and Error Handling

  it("should handle arrays in JSON objects", () => {
    const dataWithArray = {
      list: [1, 2, 3],
      nested: {
        array: ["a", "b", "c"],
      },
    };

    const flattened = wrapper.vm.flattenJSONObject(dataWithArray, "");
    // Arrays are treated as objects and flattened by index
    expect(flattened["list.0"]).toBe(1);
    expect(flattened["list.1"]).toBe(2);
    expect(flattened["list.2"]).toBe(3);
    expect(flattened["nested.array.0"]).toBe("a");
    expect(flattened["nested.array.1"]).toBe("b");
    expect(flattened["nested.array.2"]).toBe("c");
  });

  // Test 56-60: Component Props Validation

  // Test 61-70: Cross-Linking Functionality
  describe("AI doors in the drawer (as on main: add to chat only)", () => {
    const slotted = { template: "<div><slot /></div>" };
    const doorStub = {
      props: ["dataTest"],
      emits: ["added", "opened"],
      template: '<i :data-test="dataTest" />',
    };
    const sparkleStub = {
      props: ["label"],
      emits: ["sendToAiChat"],
      template: '<button :aria-label="label" @click="$emit(\'sendToAiChat\')" />',
    };
    const mountTable = async () => {
      const w = mount(DetailTable, {
        attachTo: "#app",
        props: { ...defaultProps, initialTab: "table" },
        global: {
          ...globalMountOptions,
          stubs: {
            ...globalMountOptions.stubs,
            ODropdown: slotted,
            ODropdownItem: slotted,
            AiEntryButton: doorStub,
            O2AIContextAddBtn: sparkleStub,
          },
        },
      });
      await flushPromises();
      return w;
    };

    beforeEach(() => {
      assistantEnv.add.mockReset();
      assistantEnv.gate.value = "available";
    });
    const headerBtn = '[data-test="logs-detail-ai-context-btn"]';

    it("has main's sparkle once in the header and no explain door", async () => {
      const w = await mountTable();
      expect(w.findAll(headerBtn)).toHaveLength(1);
      expect(w.get(headerBtn).attributes("aria-label")).toBe("Add log row to chat");
      expect(w.find('[data-test="ai-entry-log-record-explain"]').exists()).toBe(false);
      w.unmount();
    });

    it("adds the record with the key captured at mount, closing the drawer only when ok", async () => {
      const w = await mountTable();
      assistantEnv.add.mockResolvedValueOnce({ ok: false, reason: "org_changed" });
      await w.get(headerBtn).trigger("click");
      await flushPromises();
      expect(assistantEnv.add).toHaveBeenCalledWith(
        expect.objectContaining({ objectKind: "log_row" }),
        "u|org-a",
      );
      expect(w.emitted("closeTable")).toBeUndefined();
      assistantEnv.add.mockResolvedValueOnce({ ok: true });
      await w.get(headerBtn).trigger("click");
      await flushPromises();
      expect(w.emitted("closeTable")).toHaveLength(1);
      w.unmount();
    });

    it("closes the drawer on a field add only when ok", async () => {
      const w = await mountTable();
      const field = w.findComponent('[data-test="ai-entry-log-field-add"]');
      await field.vm.$emit("opened", { ok: false });
      expect(w.emitted("closeTable")).toBeUndefined();
      await field.vm.$emit("opened", { ok: true });
      expect(w.emitted("closeTable")).toHaveLength(1);
      w.unmount();
    });

    it("hides the header sparkle while the assistant is loading", async () => {
      assistantEnv.gate.value = "loading";
      const w = await mountTable();
      expect(w.find(headerBtn).exists()).toBe(false);
      w.unmount();
    });

    it("has one add-to-chat item per field menu, no explain item, and keeps Create regex pattern", async () => {
      const w = await mountTable();
      const fieldMenus = w.findAll('[data-test="ai-entry-regex-field-ask"]').length;
      expect(fieldMenus).toBeGreaterThan(0);
      expect(w.findAll('[data-test="ai-entry-log-field-add"]')).toHaveLength(fieldMenus);
      expect(w.find('[data-test="ai-entry-log-field-explain"]').exists()).toBe(false);
      expect(w.find('[data-test="ai-entry-regex-field-ask"]').exists()).toBe(true);
      w.unmount();
    });
  });

  describe("Cross-Linking Functionality", () => {
    const mockCrossLinks = {
      stream_links: [
        {
          name: "View Trace",
          url: "https://traces.example.com/${field.__value}",
          fields: [{ name: "trace_id", alias: "kubernetes_container_name" }],
        },
      ],
      org_links: [
        {
          name: "View Dashboard",
          url: "https://dashboard.example.com/${field.__value}",
          fields: [{ name: "host", alias: "kubernetes_container_hash" }],
        },
      ],
    };

    it("should return empty array when enable_cross_linking is false", () => {
      store.state.zoConfig.enable_cross_linking = false;
      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_name");
      expect(result).toEqual([]);
    });

    it("should return empty array when crossLinks data is undefined", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = undefined;
      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_name");
      expect(result).toEqual([]);
    });

    it("should return matching stream links with resolved URLs", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = mockCrossLinks;
      wrapper.vm.rowData = {
        kubernetes_container_name: "my-trace-123",
        kubernetes_container_hash: "host-abc",
      };

      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_name");
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("View Trace");
      expect(result[0].resolvedUrl).toBe("https://traces.example.com/my-trace-123");
    });

    it("should fall back to org links when stream does not cover the field", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = mockCrossLinks;
      wrapper.vm.rowData = {
        kubernetes_container_name: "my-trace-123",
        kubernetes_container_hash: "host-abc",
      };

      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_hash");
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("View Dashboard");
      expect(result[0].resolvedUrl).toBe("https://dashboard.example.com/host-abc");
    });

    it("should prioritize stream links over org links for same field", () => {
      store.state.zoConfig.enable_cross_linking = true;
      const crossLinksWithOverlap = {
        stream_links: [
          {
            name: "Stream Link",
            url: "https://stream.example.com/${field.__value}",
            fields: [{ name: "trace_id", alias: "kubernetes_container_name" }],
          },
        ],
        org_links: [
          {
            name: "Org Link",
            url: "https://org.example.com/${field.__value}",
            fields: [{ name: "trace_id", alias: "kubernetes_container_name" }],
          },
        ],
      };
      wrapper.vm.searchObj.data.crossLinks = crossLinksWithOverlap;
      wrapper.vm.rowData = { kubernetes_container_name: "val123" };

      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_name");
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("Stream Link");
    });

    it("should return empty when no fields have matching alias", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [
          {
            name: "No Match",
            url: "https://example.com/${field.__value}",
            fields: [{ name: "foo", alias: "bar" }],
          },
        ],
        org_links: [],
      };
      wrapper.vm.rowData = { something_else: "value" };

      const result = wrapper.vm.getCrossLinksForField("something_else");
      expect(result).toEqual([]);
    });

    it("should resolve all 6 fixed variables in URL template", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [
          {
            name: "Full Template",
            url: "https://example.com/${field.__name}/${field.__value}?from=${start_time}&to=${end_time}",
            fields: [{ name: "trace_id", alias: "kubernetes_container_name" }],
          },
        ],
        org_links: [],
      };
      wrapper.vm.rowData = { kubernetes_container_name: "val123" };

      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_name");
      expect(result).toHaveLength(1);
      // field.__name = originalFieldName = "trace_id", field.__value = "val123"
      expect(result[0].resolvedUrl).toContain("trace_id");
      expect(result[0].resolvedUrl).toContain("val123");
    });

    it("should call window.open when openCrossLink is called", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      wrapper.vm.openCrossLink("https://example.com/trace/123");

      // `noopener,noreferrer` stops the opened tab reaching back via
      // window.opener and strips the referrer.
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/trace/123",
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });

    // The RESOLVED url is guarded, not just the saved template: links stored
    // before save-time validation existed are still in the DB, and a field
    // VALUE substituted into a template can carry a hostile scheme.
    it("does not open a cross-link whose resolved url is unsafe", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      for (const hostile of [
        "javascript:alert(document.cookie)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "http://",
        "not a url",
      ]) {
        wrapper.vm.openCrossLink(hostile);
      }

      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it("never puts a held filter's raw text into a cross-link query", () => {
      store.state.zoConfig.enable_cross_linking = true;
      const { data, meta } = wrapper.vm.searchObj;
      const saved = {
        query: data.query,
        crossLinkQuery: data.crossLinkQuery,
        streamResults: data.streamResults,
        selectedStream: data.stream.selectedStream,
        sqlMode: meta.sqlMode,
      };
      data.crossLinks = {
        stream_links: [
          {
            name: "Query",
            url: "https://example.com/q?sql=${query}",
            fields: [{ name: "trace_id", alias: "kubernetes_container_name" }],
          },
        ],
        org_links: [],
      };
      data.stream.selectedStream = ["stream1"];
      data.streamResults = {
        list: [
          {
            name: "stream1",
            schema: [
              { name: "body", type: "Utf8" },
              { name: "status", type: "Int64" },
              { name: "is_error", type: "Boolean" },
            ],
            settings: { full_text_search_keys: ["body"] },
          },
        ],
      };
      meta.sqlMode = false;
      data.query = "status=500 -404 AND is_error";
      data.crossLinkQuery = "";
      wrapper.vm.rowData = { kubernetes_container_name: "val123" };
      try {
        expect(wrapper.vm.getCrossLinksForField("kubernetes_container_name")[0].resolvedUrl).toBe(
          "https://example.com/q?sql=",
        );
        data.query = "status=500";
        expect(wrapper.vm.getCrossLinksForField("kubernetes_container_name")[0].resolvedUrl).toBe(
          "https://example.com/q?sql=status%3D500",
        );
      } finally {
        data.query = saved.query;
        data.crossLinkQuery = saved.crossLinkQuery;
        data.streamResults = saved.streamResults;
        data.stream.selectedStream = saved.selectedStream;
        meta.sqlMode = saved.sqlMode;
      }
    });

    it("should encode URI components in resolved URLs", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [
          {
            name: "Encoded",
            url: "https://example.com/search?q=${field.__value}",
            fields: [{ name: "trace_id", alias: "kubernetes_container_name" }],
          },
        ],
        org_links: [],
      };
      wrapper.vm.rowData = {
        kubernetes_container_name: "hello world&foo=bar",
      };

      const result = wrapper.vm.getCrossLinksForField("kubernetes_container_name");
      expect(result).toHaveLength(1);
      expect(result[0].resolvedUrl).toBe("https://example.com/search?q=hello%20world%26foo%3Dbar");
    });
  });
  // The "View Trace" action used to live inside JsonPreview, i.e. inside the JSON
  // tab. It now sits in this component's header row next to the wrap toggle so it
  // stays reachable from every tab, and JsonPreview is told to hide its own copy.
  describe("View Trace action in the header", () => {
    const TRACE_ID = "8a3f1c2d9b4e7a60";
    const TRACES_STREAMS = ["default_traces", "otlp_traces"];

    const SELECT = '[data-test="log-detail-view-trace-stream-select"]';
    const BUTTON = '[data-test="log-detail-view-trace-btn"]';
    const WRAP_TOGGLE = '[data-test="log-detail-wrap-values-toggle-btn"]';

    // A record that satisfies the gate: it carries the org's trace id field.
    const recordWithTraceId = { ...defaultProps.modelValue, trace_id: TRACE_ID };

    let traceWrapper: any;

    const mountDetailTable = (props: Record<string, any> = {}) =>
      mount(DetailTable, {
        attachTo: "#app",
        props: { ...defaultProps, modelValue: recordWithTraceId, ...props },
        global: globalMountOptions,
      });

    beforeEach(() => {
      // Open the gate: traces menu visible, service streams off, trace id field known.
      store.state.zoConfig.service_streams_enabled = false;
      store.state.hiddenMenus = [];
      store.state.organizationData.organizationSettings.trace_id_field_name = "trace_id";

      getStreams.mockResolvedValue({
        list: TRACES_STREAMS.map((name) => ({ name })),
      });
    });

    afterEach(() => {
      if (traceWrapper) {
        traceWrapper.unmount();
        traceWrapper = null;
      }
    });

    it("renders the stream picker and the button when the gate passes", async () => {
      traceWrapper = mountDetailTable();
      await flushPromises();

      const select = traceWrapper.find(SELECT);
      expect(select.exists()).toBe(true);
      expect(select.findAll("option").map((option: any) => option.text())).toEqual(TRACES_STREAMS);
      expect(traceWrapper.find(BUTTON).exists()).toBe(true);
    });

    it("writes the picked stream back to searchObj.meta.selectedTraceStream", async () => {
      traceWrapper = mountDetailTable();
      await flushPromises();

      const select = traceWrapper.find(SELECT);
      select.element.value = "otlp_traces";
      await select.trigger("change");

      expect(traceWrapper.vm.searchObj.meta.selectedTraceStream).toBe("otlp_traces");
    });

    it("hides the action when the record carries no trace id", async () => {
      traceWrapper = mountDetailTable({ modelValue: defaultProps.modelValue });
      await flushPromises();

      expect(traceWrapper.find(SELECT).exists()).toBe(false);
      expect(traceWrapper.find(BUTTON).exists()).toBe(false);
    });

    it("hides the action when the traces menu is hidden for the org", async () => {
      // `hiddenMenus` is seeded as an array by the store helper, not a Set.
      store.state.hiddenMenus = ["traces"];

      traceWrapper = mountDetailTable();
      await flushPromises();

      expect(traceWrapper.find(BUTTON).exists()).toBe(false);
    });

    it("hides the action when service streams are enabled", async () => {
      store.state.zoConfig.service_streams_enabled = true;

      traceWrapper = mountDetailTable();
      await flushPromises();

      expect(traceWrapper.find(BUTTON).exists()).toBe(false);
    });

    it("hides the action when the org has no traces streams to point at", async () => {
      getStreams.mockResolvedValue({ list: [] });

      traceWrapper = mountDetailTable();
      await flushPromises();

      // Gate is `showViewTraceBtn && (tracesStreams.length || isTracesStreamsLoading)`:
      // once loading settles with an empty list there is nothing to view a trace in.
      expect(traceWrapper.find(SELECT).exists()).toBe(false);
      expect(traceWrapper.find(BUTTON).exists()).toBe(false);
    });

    it("emits view-trace when the header button is clicked", async () => {
      traceWrapper = mountDetailTable();
      await flushPromises();

      await traceWrapper.find(BUTTON).trigger("click");

      expect(traceWrapper.emitted()["view-trace"]).toHaveLength(1);
    });

    it("disables the button with a lock and hides the picker while traces is locked", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, features: { traces: "locked" } };
      try {
        traceWrapper = mountDetailTable();
        await flushPromises();

        const button = traceWrapper.find(BUTTON);
        expect(button.attributes("disabled")).toBeDefined();
        expect(button.attributes("icon-left")).toBe("lock");
        expect(traceWrapper.find(SELECT).exists()).toBe(false);
        await button.trigger("click");
        expect(traceWrapper.emitted()["view-trace"]).toBeUndefined();
      } finally {
        const { features: _features, ...rest } = store.state.zoConfig;
        store.state.zoConfig = rest;
      }
    });

    // REGRESSION: the gate must read `props.modelValue`, which exists during
    // setup, and not `rowData`, which the async created() hook only fills a
    // microtask later. Reading rowData left the button permanently hidden.
    it("shows the action on the first render, before created() has filled rowData", async () => {
      traceWrapper = mountDetailTable();

      // Nothing has been awaited: created() has not resolved, so rowData is still empty.
      expect(Object.keys(traceWrapper.vm.rowData)).toHaveLength(0);
      expect(traceWrapper.find(BUTTON).exists()).toBe(true);

      await flushPromises();

      // rowData arrives later; the action was already there and stays there.
      expect(Object.keys(traceWrapper.vm.rowData).length).toBeGreaterThan(0);
      expect(traceWrapper.find(BUTTON).exists()).toBe(true);
    });

    it("re-evaluates the gate when modelValue changes to a record without a trace id", async () => {
      traceWrapper = mountDetailTable();
      await flushPromises();
      expect(traceWrapper.find(BUTTON).exists()).toBe(true);

      await traceWrapper.setProps({ modelValue: defaultProps.modelValue });
      await flushPromises();

      expect(traceWrapper.find(BUTTON).exists()).toBe(false);
    });

    it("keeps the action on every tab, unlike the tab-scoped wrap toggle", async () => {
      traceWrapper = mountDetailTable();
      await flushPromises();

      expect(traceWrapper.vm.tab).toBe("json");
      expect(traceWrapper.find(BUTTON).isVisible()).toBe(true);
      // Contrast: the wrap toggle is `v-show="tab === 'table'"`, so it is rendered
      // but hidden on the JSON tab.
      expect(traceWrapper.find(WRAP_TOGGLE).isVisible()).toBe(false);

      traceWrapper.vm.tab = "table";
      await nextTick();

      expect(traceWrapper.find(BUTTON).isVisible()).toBe(true);
      expect(traceWrapper.find(WRAP_TOGGLE).isVisible()).toBe(true);
    });
  });
  describe("severity tag and drawer border (A7)", () => {
    let sevWrapper: any;
    const BADGE = '[data-test="log-detail-severity-badge"]';
    const POPOVER = '[data-test="log-detail-severity-popover"]';
    const mountWith = (modelValue: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      mount(DetailTable, {
        attachTo: document.body,
        props: { ...defaultProps, modelValue, ...extra },
        global: globalMountOptions,
      });

    afterEach(() => {
      sevWrapper?.unmount();
      document.body.querySelectorAll("[data-o-popover-content]").forEach((n) => n.remove());
    });

    it("AC-A1.3: an inferred row shows an 'inferred' tag and the same solid border", async () => {
      sevWrapper = mountWith({ message: "2026-10-06 12:00:01 ERROR payment failed" });
      await flushPromises();
      const badge = sevWrapper.find(BADGE);
      expect(badge.exists()).toBe(true);
      expect(badge.element.tagName).toBe("BUTTON");
      expect(badge.attributes("data-severity-source")).toBe("message");
      expect(badge.text()).toContain("inferred");
      const root = sevWrapper.find('[data-test="dialog-box"]');
      expect(root.classes()).toEqual(
        expect.arrayContaining([
          "border-t-3",
          "border-log-severity-error-indicator",
          "border-solid",
        ]),
      );
      expect(root.classes()).not.toContain("border-dashed");
    });

    it("an HTTP row shows a solid tag and border", async () => {
      sevWrapper = mountWith({ status: 503 });
      await flushPromises();
      const badge = sevWrapper.find(BADGE);
      expect(badge.attributes("data-severity-source")).toBe("http");
      expect(badge.text()).not.toContain("inferred");
      expect(sevWrapper.find('[data-test="dialog-box"]').classes()).toEqual(
        expect.arrayContaining(["border-log-severity-error-indicator", "border-solid"]),
      );
    });

    it("a row with no evidence shows an unknown tag and a neutral border", async () => {
      sevWrapper = mountWith({ host: "a" });
      await flushPromises();
      const badge = sevWrapper.find(BADGE);
      expect(badge.attributes("data-severity-source")).toBe("none");
      expect(badge.text()).toBe("Unknown");
      expect(sevWrapper.find('[data-test="dialog-box"]').classes()).toContain(
        "border-border-default",
      );
    });

    it("is hidden, with no border, when embedded", async () => {
      sevWrapper = mountWith({ message: "[ERROR] x" }, { embedded: true });
      await flushPromises();
      expect(sevWrapper.find(BADGE).exists()).toBe(false);
      expect(sevWrapper.find('[data-test="dialog-box"]').classes()).not.toContain("border-t-3");
    });

    it("opens its popover from the keyboard with the 'Not searchable' note", async () => {
      sevWrapper = mountWith({ message: "[ERROR] x" });
      await flushPromises();
      const badge = sevWrapper.find(BADGE);
      (badge.element as HTMLElement).focus();
      expect(document.activeElement).toBe(badge.element);
      await badge.trigger("keydown", { key: "Enter" });
      await flushPromises();
      const popover = document.body.querySelector(POPOVER);
      expect(popover).not.toBeNull();
      expect(popover!.textContent).toContain("Not searchable");
      expect(popover!.textContent).toContain("message");
    });

    it("names the field for an explicit row", async () => {
      sevWrapper = mountWith({ severity_number: 18 });
      await flushPromises();
      await sevWrapper.find(BADGE).trigger("click");
      await flushPromises();
      const text = document.body.querySelector(POPOVER)?.textContent ?? "";
      expect(text).toContain("From field");
      expect(text).toContain("severity_number");
      expect(text).toContain("(18)");
    });

    it("says there is no text field to scan for an unknown row without one", async () => {
      sevWrapper = mountWith({ host: "a" });
      await flushPromises();
      await sevWrapper.find(BADGE).trigger("click");
      await flushPromises();
      const popover = document.body.querySelector(POPOVER);
      expect(popover?.textContent).toContain(
        "No level field on this row, and no text field to scan.",
      );
      expect(popover?.querySelector('[data-test="log-detail-severity-no-level-word"]')).toBeNull();
    });

    it("names the scanned text field for an unknown row with no level word", async () => {
      sevWrapper = mountWith({ host: "a", body: "heartbeat ok" });
      await flushPromises();
      await sevWrapper.find(BADGE).trigger("click");
      await flushPromises();
      const line = document.body.querySelector(
        `${POPOVER} [data-test="log-detail-severity-no-level-word"]`,
      );
      expect(line?.textContent?.replace(/\s+/g, " ").trim()).toBe(
        "No level field on this row, and no level word in body.",
      );
      expect(line?.querySelector("code")?.textContent).toBe("body");
    });
  });

  describe("J/K footer and page crossing (4a §3.3)", () => {
    const dashboardStub = {
      name: "TelemetryCorrelationDashboard",
      props: ["externalActiveTab", "shortcutsActive", "checkMetricData", "shown"],
      template: "<div />",
    };

    const mountFooter = async (props: Record<string, unknown> = {}) => {
      wrapper?.unmount();
      wrapper = mount(DetailTable, {
        attachTo: "#app",
        props: { ...defaultProps, ...props },
        global: {
          ...globalMountOptions,
          stubs: {
            ...globalMountOptions.stubs,
            OButton: false,
            TelemetryCorrelationDashboard: dashboardStub,
            CorrelatedLogsTable: true,
          },
        },
      });
      await flushPromises();
      return wrapper;
    };

    const button = (name: "next" | "previous") =>
      wrapper.find(`[data-test="log-detail-${name}-detail-btn"]`);

    it("shows the J and K keycaps from the registry and opts out of drawer autofocus", async () => {
      await mountFooter();
      expect(wrapper.find('[data-test="log-detail-next-detail-btn-kbd"]').text()).toContain("J");
      expect(wrapper.find('[data-test="log-detail-previous-detail-btn-kbd"]').text()).toContain(
        "K",
      );
      expect(
        wrapper.find('[data-test="dialog-box"]').attributes("data-no-autofocus"),
      ).toBeDefined();
    });

    it("keeps Next enabled on the last row when another page exists", async () => {
      await mountFooter({ currentIndex: 9, totalLength: 10, hasNextPage: true });
      expect(button("next").attributes("aria-disabled")).toBeUndefined();
      await wrapper.setProps({ hasNextPage: false });
      expect(button("next").attributes("aria-disabled")).toBeDefined();
      await wrapper.setProps({ currentIndex: 0, hasPrevPage: true });
      expect(button("previous").attributes("aria-disabled")).toBeUndefined();
    });

    it("covers the record while a page loads, keeps the footer and blocks record actions", async () => {
      await mountFooter({
        currentIndex: 9,
        totalLength: 10,
        hasNextPage: true,
        pageLoading: true,
        pageLoadingDirection: "next",
        pageLoadingPage: 2,
      });
      const overlay = wrapper.find('[data-test="log-detail-page-loading"]');
      expect(overlay.exists()).toBe(true);
      expect(overlay.text()).toContain("Loading page 2…");
      expect(overlay.element.parentElement?.getAttribute("aria-busy")).toBe("true");
      expect(button("next").attributes("aria-disabled")).toBeDefined();
      expect(button("next").attributes("aria-busy")).toBe("true");
      expect(button("previous").attributes("aria-disabled")).toBeDefined();
      expect(button("previous").attributes("aria-busy")).toBeUndefined();
      expect(
        wrapper.find('[data-test="logs-detail-table-search-around-btn"]').attributes("disabled"),
      ).toBeDefined();
    });

    it("disables both buttons with the reason as their tooltip", async () => {
      await mountFooter({ currentIndex: 3, navDisabledReason: "resultsChanged" });
      expect(button("next").attributes("aria-disabled")).toBeDefined();
      expect(button("previous").attributes("aria-disabled")).toBeDefined();
      expect(wrapper.vm.nextTooltip).toBe("Results changed");
      await wrapper.setProps({ navDisabledReason: "loading" });
      expect(wrapper.vm.prevTooltip).toBe("Loading results…");
      await wrapper.setProps({ navDisabledReason: "notInPage" });
      expect(wrapper.vm.nextTooltip).toBe("Not in the current page");
    });

    it("explains a blocked page edge on the edge button only (AC5.7)", async () => {
      await mountFooter({
        currentIndex: 9,
        totalLength: 10,
        pageEdgeReason: "Run the query to update results",
      });
      expect(button("next").attributes("aria-disabled")).toBeDefined();
      expect(wrapper.vm.nextTooltip).toBe("Run the query to update results");
      expect(wrapper.vm.prevTooltip).toBe("Previous log");
    });

    describe("with correlation unlocked", () => {
      const originalIsEnterprise = config.isEnterprise;
      beforeEach(() => {
        (config as any).isEnterprise = "true";
      });
      afterEach(() => {
        (config as any).isEnterprise = originalIsEnterprise;
      });

      it("emits update:tab on mount, including a correlated initial tab, and on every change", async () => {
        await mountFooter({ initialTab: "correlated-logs" });
        expect(wrapper.emitted("update:tab")?.[0]).toEqual(["correlated-logs"]);
        wrapper.vm.tab = "table";
        await flushPromises();
        expect(wrapper.emitted("update:tab")?.at(-1)).toEqual(["table"]);
      });

      it("a host can leave out a built-in tab; by default every correlated tab shows", async () => {
        const names = () => wrapper.vm.tabOrder.map((t: any) => t.name);
        await mountFooter({ initialTab: "json" });
        expect(names()).toEqual(
          expect.arrayContaining(["correlated-logs", "correlated-metrics", "correlated-traces"]),
        );
        await mountFooter({ initialTab: "json", hiddenTabs: ["correlated-metrics"] });
        expect(names()).toEqual(
          expect.arrayContaining(["json", "table", "correlated-logs", "correlated-traces"]),
        );
        expect(names()).not.toContain("correlated-metrics");
      });

      it("lets only the visible correlated-traces tab own the trace shortcuts (AC1.8) and the Metrics tab the data check", async () => {
        const checkMetricData = vi.fn();
        await mountFooter({
          correlationProps: { serviceName: "svc", checkMetricData },
          initialTab: "json",
        });
        const dashboard = (of: string) =>
          wrapper
            .findAllComponents(dashboardStub)
            .find((c: any) => c.props("externalActiveTab") === of);
        const traces = () => dashboard("traces");
        expect(dashboard("metrics")?.props("checkMetricData")).toBe(checkMetricData);
        // Kept alive, the Metrics tab mounts hidden; it checks data only once shown.
        expect(dashboard("metrics")?.props("shown")).toBe(false);
        expect(traces()?.props("shortcutsActive")).toBe(false);
        wrapper.vm.tab = "correlated-traces";
        await flushPromises();
        expect(traces()?.props("shortcutsActive")).toBe(true);
        wrapper.vm.tab = "correlated-metrics";
        await flushPromises();
        expect(dashboard("metrics")?.props("shown")).toBe(true);
      });

      it("shows the loading state, not the last answer, while a place pick loads", async () => {
        await mountFooter({
          correlationProps: { serviceName: "svc" },
          correlationLoading: true,
          initialTab: "correlated-metrics",
        });
        expect(wrapper.findComponent(dashboardStub).exists()).toBe(false);
        expect(wrapper.find('[data-test="logs-correlation-loading-indicator"]').exists()).toBe(
          true,
        );
      });

      describe("when the license locks correlation", () => {
        beforeEach(() => {
          store.state.zoConfig = { ...store.state.zoConfig, features: { correlation: "locked" } };
        });
        afterEach(() => {
          const { features: _features, ...rest } = store.state.zoConfig;
          store.state.zoConfig = rest;
        });

        it("opens the locked tab on LicenseDeniedState without loading correlation", async () => {
          await mountFooter({ initialTab: "json" });
          expect(wrapper.vm.tabOrder.find((t: any) => t.name === "correlated-logs")?.locked).toBe(
            true,
          );
          wrapper.vm.onTabChange("correlated-logs");
          await flushPromises();
          expect(wrapper.vm.tab).toBe("correlated-logs");
          expect(wrapper.findComponent({ name: "LicenseDeniedState" }).exists()).toBe(true);
          expect(wrapper.emitted("load-correlation")).toBeUndefined();
        });
      });
    });

    it("never emits a locked correlated tab and bounces back from one", async () => {
      // Correlation is locked by edition, so pin the build this test is about instead of reading .env.
      const originalIsEnterprise = config.isEnterprise;
      (config as any).isEnterprise = "false";
      onTestFinished(() => {
        (config as any).isEnterprise = originalIsEnterprise;
      });
      await mountFooter({ initialTab: "json" });
      wrapper.vm.tab = "correlated-logs";
      await flushPromises();
      expect(wrapper.vm.tab).toBe("json");
      expect(wrapper.emitted("update:tab")?.flat()).not.toContain("correlated-logs");
    });

    describe("hiding Enterprise features", () => {
      const originalIsEnterprise = config.isEnterprise;
      const originalIsCloud = config.isCloud;
      const names = () => wrapper.vm.tabOrder.map((t: any) => t.name);

      beforeEach(() => {
        localStorage.clear();
        useHideEnterpriseFeatures().setHidden(false);
        (config as any).isEnterprise = "false";
        (config as any).isCloud = "false";
      });
      afterEach(() => {
        useHideEnterpriseFeatures().setHidden(false);
        (config as any).isEnterprise = originalIsEnterprise;
        (config as any).isCloud = originalIsCloud;
      });

      it("lists the locked correlated tabs on OSS when not hidden", async () => {
        await mountFooter({ initialTab: "json" });
        expect(names()).toEqual(
          expect.arrayContaining(["correlated-logs", "correlated-metrics", "correlated-traces"]),
        );
      });

      it("drops the locked correlated tabs on OSS when hidden", async () => {
        useHideEnterpriseFeatures().setHidden(true);
        await mountFooter({ initialTab: "json" });
        expect(names()).toEqual(["json", "table"]);
      });

      it("keeps the locked correlated tabs on pure Cloud with the flag off", async () => {
        (config as any).isCloud = "true";
        await mountFooter({ initialTab: "json" });
        expect(names()).toEqual(
          expect.arrayContaining(["correlated-logs", "correlated-metrics", "correlated-traces"]),
        );
      });

      it("keeps the correlated tabs on an enterprise build even when the flag is set", async () => {
        useHideEnterpriseFeatures().setHidden(true);
        (config as any).isEnterprise = "true";
        await mountFooter({ initialTab: "json" });
        expect(names()).toContain("correlated-logs");
      });
    });
  });
});
