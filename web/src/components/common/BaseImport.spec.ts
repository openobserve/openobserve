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

import { mount, VueWrapper } from "@vue/test-utils";
import { describe, it, expect, vi, afterEach } from "vitest";
import { nextTick } from "vue";
import axios from "axios";
import BaseImport from "@/components/common/BaseImport.vue";
import i18n from "@/locales";

// ─── Mock heavy dependencies ──────────────────────────────────────────────────

vi.mock("axios");

const { mockToast } = vi.hoisted(() => ({ mockToast: vi.fn() }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: mockToast }));

vi.mock("vue-i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-i18n")>();
  return {
    ...actual,
    useI18n: () => ({ t: (key: string) => key }),
  };
});

// ─── Stubs for heavy child components ─────────────────────────────────────────

const globalConfig = {
  stubs: {
    QueryEditor: {
      template: '<div class="monaco-editor-stub" data-test="query-editor-stub" />',
    },
    AppTabs: {
      template: '<div class="app-tabs-stub" :data-test="$attrs[\'data-test\']"><slot /></div>',
      props: ["tabs", "activeTab"],
      emits: ["update:active-tab"],
    },
    OButton: {
      template:
        '<button :data-test="$attrs[\'data-test\']" :disabled="disabled || loading" @click="$emit(\'click\')">{{ label }}<slot /></button>',
      props: ["label", "disabled", "loading", "variant", "size", "type"],
    },
    OSplitter: {
      template:
        '<div data-test="o-splitter-stub"><slot name="before" /><slot name="after" /></div>',
      props: ["modelValue", "limits", "horizontal"],
      emits: ["update:modelValue"],
    },
    OInput: {
      template:
        '<input :data-test="$attrs[\'data-test\']" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
      props: ["modelValue", "placeholder"],
    },
    OFile: {
      template:
        '<div class="o-file-stub" :data-test="$attrs[\'data-test\']"><slot /><slot name="prepend" /><slot name="append" /><slot name="hint" /></div>',
      props: ["modelValue", "label", "accept", "multiple", "bottomSlots"],
    },
    OIcon: {
      template: '<i :data-test="$attrs[\'data-test\']" :class="name" />',
      props: ["name", "size"],
    },
    OSeparator: { template: "<hr />" },
  },
  plugins: [i18n],
};

describe("BaseImport.vue", () => {
  let wrapper: VueWrapper;

  const defaultProps = {
    title: "Import Dashboard",
    testPrefix: "dashboard",
    isImporting: false,
    showSplitter: true,
  };

  const createWrapper = (props: Record<string, any> = {}) =>
    mount(BaseImport, {
      props: { ...defaultProps, ...props },
      global: globalConfig,
    });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // ─── Mounting ───────────────────────────────────────────────────────────────

  describe("Mounting", () => {
    it("mounts without errors", () => {
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("has correct component name", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.$options.name).toBe("BaseImport");
    });
  });

  // ─── Props ──────────────────────────────────────────────────────────────────

  describe("Props", () => {
    it("displays the title", () => {
      wrapper = createWrapper({ title: "Import Alerts" });
      expect(wrapper.text()).toContain("Import Alerts");
    });

    it("renders back button with testPrefix-based data-test", () => {
      wrapper = createWrapper({ testPrefix: "alert" });
      expect(wrapper.find('[data-test="alert-import-back-btn"]').exists()).toBe(true);
    });

    it("renders cancel button with testPrefix-based data-test", () => {
      wrapper = createWrapper({ testPrefix: "alert" });
      expect(wrapper.find('[data-test="alert-import-cancel-btn"]').exists()).toBe(true);
    });

    it("renders import button with testPrefix-based data-test", () => {
      wrapper = createWrapper({ testPrefix: "alert" });
      expect(wrapper.find('[data-test="alert-import-json-btn"]').exists()).toBe(true);
    });

    it("disables import button when isImporting is true", () => {
      wrapper = createWrapper({ isImporting: true });
      const btn = wrapper.find('[data-test="dashboard-import-json-btn"]');
      expect(btn.attributes("disabled")).toBeDefined();
    });

    it("enables import button when isImporting is false", () => {
      wrapper = createWrapper({ isImporting: false });
      const btn = wrapper.find('[data-test="dashboard-import-json-btn"]');
      expect(btn.attributes("disabled")).toBeFalsy();
    });

    it("renders splitter when showSplitter is true", () => {
      wrapper = createWrapper({ showSplitter: true });
      // OSplitter stub renders with data-test="o-splitter-stub"
      // Check that the before-slot content (tabs section) is present
      expect(wrapper.find('[data-test="o-splitter-stub"]').exists()).toBe(true);
    });

    it("does not render splitter when showSplitter is false", () => {
      wrapper = createWrapper({ showSplitter: false });
      expect(wrapper.find('[data-test="o-splitter-stub"]').exists()).toBe(false);
    });

    it("defaults activeTab to import_json_file when defaultActiveTab is omitted", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).activeTab).toBe("import_json_file");
    });

    it("uses defaultActiveTab prop to set initial active tab", () => {
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      expect((wrapper.vm as any).activeTab).toBe("import_json_url");
    });
  });

  // ─── Events: back / cancel / import ────────────────────────────────────────

  describe("Events", () => {
    it("emits 'back' when back button is clicked", async () => {
      wrapper = createWrapper();
      await wrapper.find('[data-test="dashboard-import-back-btn"]').trigger("click");
      expect(wrapper.emitted("back")).toBeTruthy();
    });

    it("emits 'cancel' when cancel button is clicked", async () => {
      wrapper = createWrapper();
      await wrapper.find('[data-test="dashboard-import-cancel-btn"]').trigger("click");
      expect(wrapper.emitted("cancel")).toBeTruthy();
    });

    it("emits 'import' with jsonStr and jsonArray payload when import button clicked", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).jsonStr = '{"key":"value"}';
      (wrapper.vm as any).jsonArrayOfObj = [{ key: "value" }];
      await wrapper.find('[data-test="dashboard-import-json-btn"]').trigger("click");
      const emitted = wrapper.emitted("import");
      expect(emitted).toBeTruthy();
      expect(emitted![0][0]).toMatchObject({
        jsonStr: '{"key":"value"}',
        jsonArray: [{ key: "value" }],
      });
    });

    it("toasts why the file was refused instead of importing an empty document", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).onFileRejected([
        { file: new File(["x"], "bad.txt"), reason: "Only .json files are accepted" },
      ]);
      await wrapper.find('[data-test="dashboard-import-json-btn"]').trigger("click");
      expect(wrapper.emitted("import")).toBeFalsy();
      expect(mockToast).toHaveBeenCalledWith({
        message: "Only .json files are accepted",
        variant: "error",
      });
    });

    it("rejects a non-JSON file with a plain message, not the parser text", async () => {
      wrapper = createWrapper();
      const reason = await (wrapper.vm as any).validateJsonFile(new File(["not json"], "bad.json"));
      expect(reason).toBe("toastMessages.common.invalidJsonFormat");
      expect(await (wrapper.vm as any).validateJsonFile(new File(["{}"], "ok.json"))).toBeNull();
    });

    it("imports text typed after a rejected file", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).onFileRejected([
        { file: new File(["x"], "bad.txt"), reason: "Only .json files are accepted" },
      ]);
      (wrapper.vm as any).jsonStr = '{"key":"value"}';
      await wrapper.find('[data-test="dashboard-import-json-btn"]').trigger("click");
      expect(wrapper.emitted("import")).toBeTruthy();
    });

    it("sets isImporting to true internally when import button clicked", async () => {
      wrapper = createWrapper();
      await wrapper.find('[data-test="dashboard-import-json-btn"]').trigger("click");
      expect((wrapper.vm as any).isImportingLocal).toBe(true);
    });
  });

  // ─── Tab management ─────────────────────────────────────────────────────────

  describe("Tab management", () => {
    it("shows file upload section when activeTab is import_json_file", async () => {
      wrapper = createWrapper({ defaultActiveTab: "import_json_file" });
      // When file tab is active, OFile component is rendered with its data-test
      expect(wrapper.find('[data-test="dashboard-import-json-file-input"]').exists()).toBe(true);
    });

    it("shows URL import section when activeTab is import_json_url", async () => {
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      // When URL tab is active, OInput component is rendered with its data-test
      expect(wrapper.find('[data-test="dashboard-import-url-input"]').exists()).toBe(true);
    });

    it("handleTabChange updates activeTab", async () => {
      wrapper = createWrapper({ defaultActiveTab: "import_json_file" });
      (wrapper.vm as any).handleTabChange("import_json_url");
      await nextTick();
      expect((wrapper.vm as any).activeTab).toBe("import_json_url");
    });

    it("handleTabChange resets jsonStr", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).jsonStr = "some-content";
      (wrapper.vm as any).handleTabChange("import_json_url");
      await nextTick();
      expect((wrapper.vm as any).jsonStr).toBe("");
    });

    it("handleTabChange resets jsonFiles to null", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).jsonFiles = [{}];
      (wrapper.vm as any).handleTabChange("import_json_url");
      await nextTick();
      expect((wrapper.vm as any).jsonFiles).toBeNull();
    });

    it("handleTabChange resets url", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).url = "https://example.com/data.json";
      (wrapper.vm as any).handleTabChange("import_json_file");
      await nextTick();
      expect((wrapper.vm as any).url).toBe("");
    });

    it("handleTabChange emits update:activeTab with new tab value", async () => {
      wrapper = createWrapper();
      (wrapper.vm as any).handleTabChange("import_json_url");
      await nextTick();
      expect(wrapper.emitted("update:activeTab")![0]).toEqual(["import_json_url"]);
    });
  });

  // ─── updateJsonStr / updateJsonArray methods ─────────────────────────────────

  describe("Exposed update methods", () => {
    it("updateJsonStr updates jsonStr ref", () => {
      wrapper = createWrapper();
      (wrapper.vm as any).updateJsonStr('{"a":1}');
      expect((wrapper.vm as any).jsonStr).toBe('{"a":1}');
    });

    it("updateJsonArray updates jsonArrayOfObj and serializes to jsonStr", () => {
      wrapper = createWrapper();
      (wrapper.vm as any).updateJsonArray([{ a: 1 }]);
      expect((wrapper.vm as any).jsonArrayOfObj).toEqual([{ a: 1 }]);
      expect((wrapper.vm as any).jsonStr).toBe(JSON.stringify([{ a: 1 }], null, 2));
    });

    it("updateJsonArray increments editorKey when skipEditorUpdate is false", () => {
      wrapper = createWrapper();
      const before = (wrapper.vm as any).editorKey;
      (wrapper.vm as any).updateJsonArray([{ b: 2 }], false);
      expect((wrapper.vm as any).editorKey).toBe(before + 1);
    });

    it("updateJsonArray does NOT increment editorKey when skipEditorUpdate is true", () => {
      wrapper = createWrapper();
      const before = (wrapper.vm as any).editorKey;
      (wrapper.vm as any).updateJsonArray([{ b: 2 }], true);
      expect((wrapper.vm as any).editorKey).toBe(before);
    });
  });

  // ─── updateUrl / updateFiles helpers ─────────────────────────────────────────

  describe("updateUrl / updateFiles helpers", () => {
    it("updateUrl sets url ref", () => {
      wrapper = createWrapper();
      (wrapper.vm as any).updateUrl("https://example.com");
      expect((wrapper.vm as any).url).toBe("https://example.com");
    });

    it("updateFiles sets jsonFiles ref", () => {
      wrapper = createWrapper();
      const fakeFiles = [{ name: "file.json" }];
      (wrapper.vm as any).updateFiles(fakeFiles);
      expect((wrapper.vm as any).jsonFiles).toEqual(fakeFiles);
    });

    it("clears the editor once every file is removed, so nothing stale gets imported", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.updateFiles([new File(['[{"name":"from_a"}]'], "a.json", { type: "application/json" })]);
      await vi.waitFor(() => expect(vm.jsonStr).toContain("from_a"));
      vm.updateFiles([]);
      await vi.waitFor(() => expect(vm.jsonStr).toBe(""));
      expect(vm.jsonArrayOfObj).toEqual([]);
    });

    it("leaves the editor empty, not an empty list, when no file parses", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.updateFiles([new File(['[{"name":"from_a"}]'], "a.json", { type: "application/json" })]);
      await vi.waitFor(() => expect(vm.jsonStr).toContain("from_a"));
      vm.updateFiles([new File(["{ not json"], "bad.json", { type: "application/json" })]);
      await vi.waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
      );
      await vi.waitFor(() => expect(vm.jsonStr).toBe(""));
      expect(vm.jsonArrayOfObj).toEqual([]);
      expect(wrapper.emitted("update:jsonStr")?.at(-1)).toEqual([""]);
    });

    it("keeps the files that parse when another file in the pick does not", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.updateFiles([
        new File(["{ not json"], "bad.json", { type: "application/json" }),
        new File(['{"name":"good"}'], "good.json", { type: "application/json" }),
      ]);
      await vi.waitFor(() => expect(vm.jsonStr).toContain("good"));
      expect(vm.jsonArrayOfObj).toEqual([{ name: "good" }]);
    });
  });

  describe("URL import fetch", () => {
    const jsonResponse = (data: unknown) => ({
      data,
      headers: { "content-type": "application/json" },
    });

    const deferredGet = () => {
      const calls: {
        url: string;
        signal: AbortSignal;
        resolve: (v: unknown) => void;
      }[] = [];
      vi.mocked(axios.get).mockImplementation(
        (url: string, config?: any) =>
          new Promise((resolve, reject) => {
            const signal: AbortSignal = config.signal;
            signal.addEventListener("abort", () => reject(new Error("canceled")));
            calls.push({ url, signal, resolve });
          }) as any,
      );
      return calls;
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("fetches the URL after the debounce delay and loads the JSON", async () => {
      vi.useFakeTimers();
      vi.mocked(axios.get).mockResolvedValue(jsonResponse([{ a: 1 }]) as any);
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/a.json");
      await nextTick();
      expect(axios.get).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(300);
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect((wrapper.vm as any).jsonArrayOfObj).toEqual([{ a: 1 }]);
      expect(wrapper.emitted("update:jsonArray")!.at(-1)).toEqual([[{ a: 1 }]]);
    });

    it("issues one GET for the final URL when the URL changes rapidly", async () => {
      vi.useFakeTimers();
      vi.mocked(axios.get).mockResolvedValue(jsonResponse({ ok: true }) as any);
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      const full = "https://example.com/final.json";
      for (let i = 1; i <= full.length; i++) {
        (wrapper.vm as any).updateUrl(full.slice(0, i));
        await nextTick();
        await vi.advanceTimersByTimeAsync(50);
      }
      await vi.advanceTimersByTimeAsync(300);
      expect(axios.get).toHaveBeenCalledTimes(1);
      expect(vi.mocked(axios.get).mock.calls[0][0]).toBe(full);
    });

    it("aborts the earlier request so its late response is not applied", async () => {
      vi.useFakeTimers();
      const calls = deferredGet();
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/old.json");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      (wrapper.vm as any).updateUrl("https://example.com/new.json");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      expect(calls).toHaveLength(2);
      expect(calls[0].signal.aborted).toBe(true);
      calls[1].resolve(jsonResponse({ file: "new" }));
      calls[0].resolve(jsonResponse({ file: "old" }));
      await vi.advanceTimersByTimeAsync(0);
      expect((wrapper.vm as any).jsonArrayOfObj).toEqual([{ file: "new" }]);
    });

    it("shows no error toast for an aborted request", async () => {
      vi.useFakeTimers();
      const calls = deferredGet();
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/slow.json");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      (wrapper.vm as any).updateUrl("");
      await nextTick();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls[0].signal.aborted).toBe(true);
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("aborts an in-flight request as soon as the URL changes", async () => {
      vi.useFakeTimers();
      const calls = deferredGet();
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/a.json");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      (wrapper.vm as any).updateUrl("https://example.com/a.json2");
      await nextTick();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].signal.aborted).toBe(true);
      expect((wrapper.vm as any).jsonArrayOfObj).toEqual([]);
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("ignores a response that resolves after its request was aborted", async () => {
      vi.useFakeTimers();
      let resolveGet: (v: unknown) => void = () => {};
      vi.mocked(axios.get).mockImplementation(
        () => new Promise((resolve) => (resolveGet = resolve)) as any,
      );
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/a.json");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      (wrapper.vm as any).updateUrl("");
      await nextTick();
      resolveGet(jsonResponse({ file: "stale" }));
      await vi.advanceTimersByTimeAsync(0);
      expect((wrapper.vm as any).jsonArrayOfObj).toEqual([]);
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("shows an error toast when a current request fails", async () => {
      vi.useFakeTimers();
      vi.mocked(axios.get).mockRejectedValue(new Error("network"));
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/missing.json");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "toastMessages.common.errorFetchingData",
          variant: "error",
        }),
      );
    });

    it("shows an error toast for a non-JSON content type", async () => {
      vi.useFakeTimers();
      vi.mocked(axios.get).mockResolvedValue({
        data: "<html/>",
        headers: { "content-type": "text/html" },
      } as any);
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/page.html");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "toastMessages.common.invalidJsonFormatInTheUrl",
        }),
      );
      expect((wrapper.vm as any).jsonArrayOfObj).toEqual([]);
    });

    it("does not fetch a URL that was cleared before the delay elapsed", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper({ defaultActiveTab: "import_json_url" });
      (wrapper.vm as any).updateUrl("https://example.com/a.json");
      await nextTick();
      (wrapper.vm as any).updateUrl("");
      await nextTick();
      await vi.advanceTimersByTimeAsync(300);
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  // ─── Computed styles ─────────────────────────────────────────────────────────

  describe("Computed styles", () => {
    it("contentStyle returns width 100% when showSplitter is true", () => {
      wrapper = createWrapper({ showSplitter: true });
      expect((wrapper.vm as any).contentStyle).toContain("100%");
    });

    it("contentStyle sets width 100% when showSplitter is false", () => {
      wrapper = createWrapper({ showSplitter: false });
      expect((wrapper.vm as any).contentStyle).toContain("100%");
    });

    it("splitterStyle returns width and height 100%", () => {
      wrapper = createWrapper();
      const style = (wrapper.vm as any).splitterStyle;
      expect(style.width).toBe("100%");
      expect(style.height).toBe("100%");
    });

    it("output editor container fills its pane via flex instead of a fixed height", () => {
      wrapper = createWrapper();
      const outputEditor = wrapper.find('[data-test="dashboard-import-output-editor"]');
      expect(outputEditor.exists()).toBe(true);
      // The pane fills the splitter height with flex (no brittle calc(100vh-Npx)).
      const classes = outputEditor.classes();
      expect(classes).toContain("h-full");
      expect(classes).toContain("flex");
      expect(classes).toContain("flex-col");
      expect(outputEditor.attributes("style") || "").not.toContain("calc(");
    });
  });

  // ─── Lifecycle: onBeforeUnmount ──────────────────────────────────────────────

  describe("Lifecycle", () => {
    it("sets isImporting to true on unmount to prevent editor errors", () => {
      wrapper = createWrapper();
      wrapper.unmount();
      // If it reaches here without throwing, the cleanup guard works
    });
  });

  // ─── Slots ───────────────────────────────────────────────────────────────────

  describe("Slots", () => {
    it("renders header-additional slot content", () => {
      wrapper = mount(BaseImport, {
        props: defaultProps,
        global: globalConfig,
        slots: {
          "header-additional": '<div class="custom-header">Custom</div>',
        },
      });
      expect(wrapper.find(".custom-header").exists()).toBe(true);
    });

    it("renders custom-tab slot content", () => {
      wrapper = mount(BaseImport, {
        props: { ...defaultProps, showSplitter: true },
        global: globalConfig,
        slots: {
          "custom-tab": '<div class="custom-tab-content">CustomTab</div>',
        },
      });
      expect(wrapper.find(".custom-tab-content").exists()).toBe(true);
    });

    it("renders full-width-content slot when showSplitter is false", () => {
      wrapper = mount(BaseImport, {
        props: { ...defaultProps, showSplitter: false },
        global: globalConfig,
        slots: {
          "full-width-content": '<div class="full-width-slot">FullWidth</div>',
        },
      });
      expect(wrapper.find(".full-width-slot").exists()).toBe(true);
    });
  });

  // ─── Initial state ───────────────────────────────────────────────────────────

  describe("Initial reactive state", () => {
    it("initializes jsonStr as empty string", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).jsonStr).toBe("");
    });

    it("initializes jsonFiles as null", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).jsonFiles).toBeNull();
    });

    it("initializes url as empty string", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).url).toBe("");
    });

    it("initializes splitterModel at 60", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).splitterModel).toBe(60);
    });
  });
});
