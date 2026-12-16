// Copyright 2026 OpenObserve Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { mount, config, flushPromises } from "@vue/test-utils";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import i18n from "@/locales";
import { OTableToolbarOwnerKey } from "@/lib/core/Table/OTable.types";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import CellActions from "./CellActions.vue";

// The AI-button tests swap in the assistant fakes below; the rest see the real modules.
const env = await vi.hoisted(async () => ({
  on: false,
  gate: (await import("vue")).ref("available"),
  add: (await import("vitest")).vi.fn(),
}));
vi.mock("@/composables/assistant/pure", async (importOriginal) => {
  const { computed } = await import("vue");
  const actual = await importOriginal<typeof import("@/composables/assistant/pure")>();
  return {
    ...actual,
    runtimeHandle: () =>
      env.on ? { value: { store: { state: { userOrgKey: "u|org-a" } } } } : actual.runtimeHandle(),
    useAssistantGate: () => (env.on ? computed(() => env.gate.value) : actual.useAssistantGate()),
  };
});
vi.mock("@/plugins/logs/logsDoors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/logs/logsDoors")>();
  return {
    ...actual,
    addDoorToChat: (...args: Parameters<typeof actual.addDoorToChat>) =>
      env.on ? env.add(...args) : actual.addDoorToChat(...args),
  };
});
vi.mock("@/components/common/O2AIContextAddBtn.vue", async (importOriginal) => {
  const actual = (await importOriginal<{ default: object }>()).default;
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      inheritAttrs: false,
      props: { label: { type: String, default: undefined } },
      emits: ["sendToAiChat"],
      setup(props, { attrs, emit }) {
        return () =>
          env.on
            ? h("button", {
                "data-test": "ai-sparkle-stub",
                "aria-label": props.label,
                onClick: () => emit("sendToAiChat"),
              })
            : h(actual, { ...attrs, label: props.label });
      },
    }),
  };
});

const { clipboardMock } = vi.hoisted(() => ({ clipboardMock: vi.fn() }));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: clipboardMock }));

config.global.plugins = [...(config.global.plugins ?? []), i18n];

// ── Mock Vuex ──────────────────────────────────────────────────────────────────
const mockStore = {
  state: {
    theme: "light",
    selectedOrganization: { identifier: "org-a" },
    timezone: "UTC",
  },
};

vi.mock("@/composables/useLogs/searchState", () => ({
  searchState: () => ({ searchObj: { data: { stream: {}, datetime: {} }, meta: {} } }),
}));

vi.mock("vuex", () => ({
  useStore: () => mockStore,
}));

// ── Global stubs ──────────────────────────────────────────────────────────────
const globalStubs = {
  EqualIcon: { template: "<svg />" },
  NotEqualIcon: { template: "<svg />" },
};

const defaultProps = {
  column: { id: "status" },
  row: { status: "200", message: "OK" },
  selectedStreamFields: [
    { name: "status", isSchemaField: true },
    { name: "message", isSchemaField: false },
  ],
};

const mountComponent = (propsOverrides = {}) =>
  mount(CellActions, {
    global: { stubs: globalStubs },
    props: { ...defaultProps, ...propsOverrides },
  });

describe("CellActions", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  // The include/exclude glyphs are custom SVGs, not registry icons. Wrapping
  // them in <OIcon> (whose `name` is required) meant every rendered log cell
  // logged "Missing required prop: name" — the icons only appeared via OIcon's
  // slot, which exists for co-locating a tooltip, not for supplying an icon.
  it("renders its icons without triggering a Vue prop warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mountComponent();
      const warnings = warn.mock.calls.map((c) => String(c[0] ?? ""));
      expect(warnings.filter((w) => w.includes("Missing required prop"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  // ── Component Initialization ─────────────────────────────────────────────────
  describe("Component Initialization", () => {
    it("mounts successfully", () => {
      const wrapper = mountComponent();
      expect(wrapper.exists()).toBe(true);
    });

    it("renders the actions container", () => {
      const wrapper = mountComponent();
      expect(wrapper.find(".field_overlay").exists()).toBe(true);
    });

    it("renders with correct data-test attribute based on row value", () => {
      const wrapper = mountComponent();
      const container = wrapper.find('[data-test="log-add-data-from-column-200"]');
      expect(container.exists()).toBe(true);
    });

    it("shows the full cell value as the row's tooltip", () => {
      expect(mountComponent().find(".field_overlay").attributes("title")).toBe("200");
    });
  });

  // ── Layout ────────────────────────────────────────────────────────────────────
  describe("layout", () => {
    // OTable's hover-action toolbar supplies the surface and the positioning, so
    // this component must stay flow content — an absolute/background of its own
    // would paint over the log line again.
    it("renders as a plain flow row with no surface or positioning of its own", () => {
      const classes = mountComponent().find(".field_overlay").classes();
      expect(classes).toContain("flex");
      expect(classes).not.toContain("absolute");
      expect(classes).not.toContain("bg-surface-base");
    });
  });

  // ── isStreamField computed ────────────────────────────────────────────────────
  describe("isStreamField computed", () => {
    it("returns true when column is a schema field", () => {
      const wrapper = mountComponent({
        column: { id: "status" },
        selectedStreamFields: [{ name: "status", isSchemaField: true }],
      });
      expect(wrapper.vm.isStreamField).toBe(true);
    });

    it("returns false when column is not a schema field", () => {
      const wrapper = mountComponent({
        column: { id: "message" },
        selectedStreamFields: [{ name: "message", isSchemaField: false }],
      });
      expect(wrapper.vm.isStreamField).toBe(false);
    });

    it("returns false when column is not in selectedStreamFields", () => {
      const wrapper = mountComponent({
        column: { id: "unknown_field" },
        selectedStreamFields: [{ name: "status", isSchemaField: true }],
      });
      expect(wrapper.vm.isStreamField).toBe(false);
    });

    it("returns true for _stream_name, which is in no stream schema", () => {
      const wrapper = mountComponent({
        column: { id: "_stream_name" },
        row: { _stream_name: "app" },
        selectedStreamFields: [{ name: "status", isSchemaField: true }],
      });
      expect(wrapper.vm.isStreamField).toBe(true);
      expect(wrapper.find('[data-test="log-details-include-field-app"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="log-details-exclude-field-app"]').exists()).toBe(true);
    });

    it("returns false when selectedStreamFields is empty", () => {
      const wrapper = mountComponent({
        selectedStreamFields: [],
      });
      expect(wrapper.vm.isStreamField).toBe(false);
    });
  });

  // ── Include/Exclude term buttons visibility ────────────────────────────────────
  describe("Include/Exclude term buttons visibility", () => {
    it("shows include/exclude buttons when isStreamField is true and hideSearchTermActions is false", () => {
      const wrapper = mountComponent({
        column: { id: "status" },
        selectedStreamFields: [{ name: "status", isSchemaField: true }],
        hideSearchTermActions: false,
      });
      const includeBtns = wrapper.findAll('[data-test^="log-details-include-field"]');
      const excludeBtns = wrapper.findAll('[data-test^="log-details-exclude-field"]');
      expect(includeBtns.length).toBeGreaterThan(0);
      expect(excludeBtns.length).toBeGreaterThan(0);
    });

    it("hides include/exclude buttons when isStreamField is false", () => {
      const wrapper = mountComponent({
        column: { id: "message" },
        selectedStreamFields: [{ name: "message", isSchemaField: false }],
      });
      const includeBtns = wrapper.findAll('[data-test^="log-details-include-field"]');
      const excludeBtns = wrapper.findAll('[data-test^="log-details-exclude-field"]');
      expect(includeBtns.length).toBe(0);
      expect(excludeBtns.length).toBe(0);
    });

    it("hides include/exclude buttons when hideSearchTermActions is true even for schema fields", () => {
      const wrapper = mountComponent({
        column: { id: "status" },
        selectedStreamFields: [{ name: "status", isSchemaField: true }],
        hideSearchTermActions: true,
      });
      const includeBtns = wrapper.findAll('[data-test^="log-details-include-field"]');
      const excludeBtns = wrapper.findAll('[data-test^="log-details-exclude-field"]');
      expect(includeBtns.length).toBe(0);
      expect(excludeBtns.length).toBe(0);
    });
  });

  // ── copyLogToClipboard ─────────────────────────────────────────────────────────
  describe("copyLogToClipboard", () => {
    it("should emit 'copy' with the cell value", () => {
      const wrapper = mountComponent();
      wrapper.vm.copyLogToClipboard("200");
      const emitted = wrapper.emitted("copy");
      expect(emitted).toBeTruthy();
      expect(emitted![0]).toEqual(["200"]);
    });

    it("should emit 'copy' with the cell value for a different column", () => {
      const wrapper = mountComponent({
        column: { id: "message" },
        row: { message: "Hello World", status: "200" },
      });
      wrapper.vm.copyLogToClipboard("Hello World");
      expect(wrapper.emitted("copy")![0]).toEqual(["Hello World"]);
    });
  });

  // ── addSearchTerm ─────────────────────────────────────────────────────────────
  describe("addSearchTerm", () => {
    it("emits 'addSearchTerm' with field, value, action=include", () => {
      const wrapper = mountComponent();
      wrapper.vm.addSearchTerm("status", "200", "include");
      const emitted = wrapper.emitted("addSearchTerm");
      expect(emitted).toBeTruthy();
      expect(emitted![0]).toEqual(["status", "200", "include"]);
    });

    it("emits 'addSearchTerm' with field, value, action=exclude", () => {
      const wrapper = mountComponent();
      wrapper.vm.addSearchTerm("status", "200", "exclude");
      expect(wrapper.emitted("addSearchTerm")![0]).toEqual(["status", "200", "exclude"]);
    });

    it("emits 'addSearchTerm' with numeric value", () => {
      const wrapper = mountComponent();
      wrapper.vm.addSearchTerm("latency_ms", 42, "include");
      expect(wrapper.emitted("addSearchTerm")![0]).toEqual(["latency_ms", 42, "include"]);
    });

    it("emits 'addSearchTerm' with boolean value", () => {
      const wrapper = mountComponent();
      wrapper.vm.addSearchTerm("is_error", true, "exclude");
      expect(wrapper.emitted("addSearchTerm")![0]).toEqual(["is_error", true, "exclude"]);
    });
  });

  // ── Props defaults ────────────────────────────────────────────────────────────
  describe("value prop", () => {
    // Logs' `source` column is JSON.stringify(row): nothing sits under
    // row["source"], so the caller hands the rendered value in.
    it("acts on the passed value when the row has nothing under column.id", async () => {
      const wrapper = mountComponent({
        column: { id: "source" },
        row: { status: "200", message: "OK" },
        value: '{"status":"200"}',
        selectedStreamFields: [],
      });

      await wrapper.find("button").trigger("click");

      expect(wrapper.emitted("copy")?.[0]).toEqual(['{"status":"200"}']);
      // The title/data-test follow the same value, so they never read "undefined".
      expect(wrapper.find(".table-cell-actions").attributes("data-test")).toBe(
        'log-add-data-from-column-{"status":"200"}',
      );
    });

    it("falls back to row[column.id] when no value is passed", async () => {
      const wrapper = mountComponent();

      await wrapper.find("button").trigger("click");

      expect(wrapper.emitted("copy")?.[0]).toEqual(["200"]);
    });
  });

  describe("Props defaults", () => {
    it("defaults hideSearchTermActions to false", () => {
      const wrapper = mountComponent();
      expect(wrapper.props("hideSearchTermActions")).toBe(false);
    });

    it("defaults selectedStreamFields to empty array when not provided", () => {
      const wrapper = mountComponent({ selectedStreamFields: [] });
      expect(wrapper.props("selectedStreamFields")).toEqual([]);
    });
  });
});

describe("CellActions in-place copy", () => {
  const COPY_BTN = '[data-test="logs-cell-actions-copy-btn"]';
  const copiedLabel = () => i18n.global.t("common.copied");

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("copies the value itself through the shared Copied bubble instead of emitting", async () => {
    clipboardMock.mockResolvedValue(true);
    const wrapper = mountComponent({ copyInPlace: true });

    await wrapper.find(COPY_BTN).trigger("click");
    await flushPromises();

    expect(clipboardMock).toHaveBeenCalledWith("200", expect.any(Function));
    expect(wrapper.emitted("copy")).toBeUndefined();
    expect(wrapper.find(COPY_BTN).attributes("aria-label")).not.toBe(copiedLabel());
  });

  it("copies text values without surrounding quotes", async () => {
    clipboardMock.mockResolvedValue(true);
    const wrapper = mountComponent({
      copyInPlace: true,
      column: { id: "qh" },
      row: { qh: "slackb.com" },
    });

    await wrapper.find(COPY_BTN).trigger("click");
    await flushPromises();

    expect(clipboardMock).toHaveBeenCalledWith("slackb.com", expect.any(Function));
  });

  it("copies the source column's JSON text as is, not escaped again", async () => {
    clipboardMock.mockResolvedValue(true);
    const wrapper = mountComponent({
      copyInPlace: true,
      column: { id: "source" },
      row: { status: "200" },
      value: '{"status":"200"}',
      selectedStreamFields: [],
    });

    await wrapper.find(COPY_BTN).trigger("click");
    await flushPromises();

    expect(clipboardMock).toHaveBeenCalledWith('{"status":"200"}', expect.any(Function));
  });

  it("copies non-text values as JSON", async () => {
    clipboardMock.mockResolvedValue(true);
    const wrapper = mountComponent({
      copyInPlace: true,
      column: { id: "tags" },
      row: { tags: { env: "prod" } },
    });

    await wrapper.find(COPY_BTN).trigger("click");
    await flushPromises();

    expect(clipboardMock).toHaveBeenCalledWith('{"env":"prod"}', expect.any(Function));
  });

  it("keeps the copy label when the clipboard refuses", async () => {
    clipboardMock.mockResolvedValue(false);
    const wrapper = mountComponent({ copyInPlace: true });

    await wrapper.find(COPY_BTN).trigger("click");
    await flushPromises();

    expect(wrapper.find(COPY_BTN).attributes("aria-label")).toBe(
      i18n.global.t("logs.cellActions.copy"),
    );
  });

  it("still hands the value to the parent when not asked to copy in place", async () => {
    const wrapper = mountComponent();
    await wrapper.find(COPY_BTN).trigger("click");

    expect(clipboardMock).not.toHaveBeenCalled();
    expect(wrapper.emitted("copy")?.[0]).toEqual(["200"]);
  });
});

const enterAssistant = () => {
  env.on = true;
  mockStore.state.selectedOrganization.identifier = "org-b";
  clipboardMock.mockResolvedValue(true);
};
const leaveAssistant = () => {
  env.on = false;
  mockStore.state.selectedOrganization.identifier = "org-a";
  clipboardMock.mockReset();
};

const mountActions = (props: Record<string, unknown> = {}) =>
  mount(CellActions, {
    global: { plugins: [i18n] },
    props: {
      column: { id: "status" },
      row: { status: "200" },
      selectedStreamFields: [{ name: "status", isSchemaField: true }],
      ...props,
    },
  });

describe("CellActions AI button (main's sparkle)", () => {
  beforeEach(() => {
    enterAssistant();
    env.add.mockClear();
    env.gate.value = "available";
  });
  afterEach(leaveAssistant);

  it("adds the field bound to the org the host loaded the rows under, with the key captured at mount (W3)", async () => {
    const w = mountActions({ boundOrg: "org-a" });
    await w.get('[data-test="ai-sparkle-stub"]').trigger("click");
    expect(env.add).toHaveBeenCalledWith(
      expect.objectContaining({ objectKind: "log_field", boundOrg: "org-a" }),
      "u|org-a",
      null,
    );
  });

  it("names the table cell as the invoker, since its toolbar unmounts once focus leaves it", async () => {
    const cell = document.createElement("td");
    const w = mount(CellActions, {
      global: { plugins: [i18n], provide: { [OTableToolbarOwnerKey as symbol]: () => cell } },
      props: {
        column: { id: "status" },
        row: { status: "200" },
        selectedStreamFields: [{ name: "status", isSchemaField: true }],
      },
    });
    await w.get('[data-test="ai-sparkle-stub"]').trigger("click");
    expect(env.add).toHaveBeenCalledWith(expect.anything(), "u|org-a", cell);
  });

  it("holds copy, include, exclude and the AI button together in one toolbar, as on main", () => {
    const bar = mountActions().get(".table-cell-actions");
    expect(bar.find('[data-test="logs-cell-actions-copy-btn"]').exists()).toBe(true);
    expect(bar.find('[data-test="log-details-include-field-200"]').exists()).toBe(true);
    expect(bar.find('[data-test="log-details-exclude-field-200"]').exists()).toBe(true);
    expect(bar.findAll('[data-test="ai-sparkle-stub"]')).toHaveLength(1);
  });

  it("tells the host once the field was added, so its toolbar can close", async () => {
    const w = mountActions();
    await w.get('[data-test="ai-sparkle-stub"]').trigger("click");
    expect(env.add).toHaveBeenCalledTimes(1);
    expect(w.emitted("addToChat")).toHaveLength(1);
  });

  it("does not ask its host to close for copy, whose Copied confirmation sits on the button", async () => {
    const w = mountActions();
    await w.get('[data-test="logs-cell-actions-copy-btn"]').trigger("click");
    expect(w.emitted("addToChat")).toBeUndefined();
  });

  it("names the AI button for what it adds, like every other Add to chat entry point", () => {
    expect(mountActions().get('[data-test="ai-sparkle-stub"]').attributes("aria-label")).toBe(
      "Add field to chat",
    );
  });

  it("hides the AI button while the assistant is not configured", () => {
    env.gate.value = "not_configured";
    expect(mountActions().find('[data-test="ai-sparkle-stub"]').exists()).toBe(false);
  });
});

describe("CellActions copy with the assistant on", () => {
  beforeEach(enterAssistant);
  afterEach(leaveAssistant);

  it("copies in place through the shared Copied bubble, leaving the button as it was", async () => {
    const wrapper = mount(CellActions, {
      global: { plugins: [i18n] },
      props: {
        copyInPlace: true,
        column: { id: "status" },
        row: { status: "200" },
        selectedStreamFields: [],
      },
    });
    const button = wrapper.get('[data-test="logs-cell-actions-copy-btn"]');
    const icon = button.findComponent(OIcon);
    expect(button.attributes("aria-label")).toBe(i18n.global.t("logs.cellActions.copy"));
    expect(icon.props("name")).toBe("content-copy");
    await button.trigger("click");
    await flushPromises();
    expect(wrapper.emitted("copy")).toBeUndefined();
    expect(button.attributes("aria-label")).toBe(i18n.global.t("logs.cellActions.copy"));
    expect(icon.props("name")).toBe("content-copy");
    wrapper.unmount();
  });
});
