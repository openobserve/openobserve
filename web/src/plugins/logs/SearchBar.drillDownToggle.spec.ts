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
import config from "@/aws-exports";
import SearchBar from "@/plugins/logs/SearchBar.vue";

// Spy on the logs search entry point SearchBar takes from useLogs.
const handleRunQuery = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useLogs", async () => {
  const actual =
    await vi.importActual<typeof import("@/composables/useLogs")>("@/composables/useLogs");
  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => ({
      ...actual.default(...args),
      handleRunQuery,
    }),
  };
});

// A light in-memory router: the app router lazy-loads real pages on navigation.
const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

describe("SearchBar — Drill down mode toggle", () => {
  let wrapper: VueWrapper<InstanceType<typeof SearchBar>> | undefined;
  const originalIsEnterprise = config.isEnterprise;
  const originalTimechart = store.state.zoConfig.timechart_enabled;

  // jsdom reports zero widths, which collapses the toggle group into the narrow-width dropdown.
  const mountSearchBar = (toolbarWidth = 0) => {
    if (toolbarWidth) {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        const isToolbarBar =
          this.classList.contains("border-border-default") &&
          this.classList.contains("overflow-hidden");
        return { width: isToolbarBar ? toolbarWidth : 0 } as DOMRect;
      });
    }
    return mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
      },
    });
  };

  const toggleTestIds = () =>
    wrapper!
      .findAll('[data-test$="-toggle"]')
      .map((el) => el.attributes("data-test"))
      .filter((id) => /^logs-(logs|visualize|build|drilldown|patterns)-toggle$/.test(id ?? ""));

  afterEach(() => {
    // searchObj is a module singleton, so the stream and run state a test writes would leak into the next.
    const searchObj = wrapper?.vm.searchObj;
    wrapper?.unmount();
    wrapper = undefined;
    if (searchObj) {
      searchObj.meta.executed = null;
      searchObj.meta.logsVisualizeToggle = "logs";
      searchObj.data.stream.selectedStream = [];
      searchObj.data.stream.streamType = "logs";
    }
    (config as { isEnterprise: string }).isEnterprise = originalIsEnterprise;
    store.state.zoConfig.timechart_enabled = originalTimechart;
    vi.restoreAllMocks();
  });

  it("renders Drill down right after Visualize (build) and before Patterns", async () => {
    (config as { isEnterprise: string }).isEnterprise = "true";
    wrapper = mountSearchBar(1600);
    await flushPromises();

    const ids = toggleTestIds();
    expect(ids).toContain("logs-drilldown-toggle");
    expect(ids.indexOf("logs-drilldown-toggle")).toBe(ids.indexOf("logs-build-toggle") + 1);
    expect(ids.indexOf("logs-patterns-toggle")).toBe(ids.indexOf("logs-drilldown-toggle") + 1);
  });

  it("names every icon-only view toggle for screen readers and on hover, a locked one included", async () => {
    (config as { isEnterprise: string }).isEnterprise = "false";
    wrapper = mountSearchBar(400);
    await flushPromises();
    expect(wrapper.vm.toolbarToggleIconOnly).toBe(true);
    expect(wrapper.find('[data-test="logs-patterns-toggle"] .lock-chip').exists()).toBe(true);

    const items = wrapper
      .findAllComponents({ name: "OToggleGroupItem" })
      .filter((item) =>
        /^logs-(logs|build|drilldown|patterns)-toggle$/.test(String(item.vm.$attrs["data-test"])),
      );
    expect(items.map((item) => item.vm.$attrs["data-test"])).toEqual([
      "logs-logs-toggle",
      "logs-build-toggle",
      "logs-drilldown-toggle",
      "logs-patterns-toggle",
    ]);
    for (const item of items) {
      expect(item.vm.$attrs["aria-label"]).toBeTruthy();
      expect(item.props("tooltip")).toBe(item.vm.$attrs["aria-label"]);
    }
  });

  it("turns SQL mode on and off through setSqlMode, which the Drill down message also calls", async () => {
    wrapper = mountSearchBar(1600);
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    wrapper.vm.searchObj.meta.sqlMode = false;
    await flushPromises();

    wrapper.vm.setSqlMode(true);
    expect(wrapper.vm.searchObj.meta.sqlMode).toBe(true);
    wrapper.vm.setSqlMode(false);
    expect(wrapper.vm.searchObj.meta.sqlMode).toBe(false);

    const streams = wrapper.vm.searchObj.data.stream.selectedStream;
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "visualize";
    wrapper.vm.searchObj.data.stream.selectedStream = ["a", "b"];
    wrapper.vm.setSqlMode(true);
    expect(wrapper.vm.searchObj.meta.sqlMode).toBe(false);
    wrapper.vm.searchObj.data.stream.selectedStream = streams;
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
  });

  it("labels the toggle 'Drill down'", async () => {
    wrapper = mountSearchBar(1600);
    await flushPromises();

    expect(wrapper.find('[data-test="logs-drilldown-toggle"]').text()).toContain("Drill down");
  });

  it("lists Drill down in the narrow-width view-mode dropdown, disabled in SQL mode", async () => {
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.meta.sqlMode = false;
    await flushPromises();

    const option = () =>
      wrapper!.vm.toggleViewOptions.find((o: { value: string }) => o.value === "drilldown");
    expect(option()).toMatchObject({ label: "Drill down", disabled: false });

    wrapper.vm.searchObj.meta.sqlMode = true;
    await flushPromises();
    expect(option().disabled).toBe(true);
  });

  it("switches to drill down mode on click and records it in the URL", async () => {
    await router.replace({ name: "logs", query: {} });
    expect(router.currentRoute.value.query.logs_visualize_toggle).toBeUndefined();
    wrapper = mountSearchBar(1600);
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    wrapper.vm.searchObj.meta.sqlMode = false;
    wrapper.vm.searchObj.data.queryResults = { hits: [{ _timestamp: 1 }] };
    await flushPromises();

    await wrapper.find('[data-test="logs-drilldown-toggle"]').trigger("click");
    await flushPromises();

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("drilldown");
    expect(router.currentRoute.value.query.logs_visualize_toggle).toBe("drilldown");
  });

  it.each(["traces", "metrics"])(
    "disables Patterns on a %s stream, which it cannot mine",
    async (streamType) => {
      (config as { isEnterprise: string }).isEnterprise = "true";
      wrapper = mountSearchBar();
      wrapper.vm.searchObj.data.stream.streamType = streamType;
      await flushPromises();

      const option = wrapper.vm.toggleViewOptions.find(
        (o: { value: string }) => o.value === "patterns",
      );
      expect(option.disabled).toBe(true);
    },
  );

  it("leaves the Patterns view when the stream switches to a traces stream", async () => {
    (config as { isEnterprise: string }).isEnterprise = "true";
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "patterns";
    await flushPromises();

    wrapper.vm.searchObj.data.stream.streamType = "traces";
    await flushPromises();

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("keeps Patterns enabled on a logs stream", async () => {
    (config as { isEnterprise: string }).isEnterprise = "true";
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    await flushPromises();

    const option = wrapper.vm.toggleViewOptions.find(
      (o: { value: string }) => o.value === "patterns",
    );
    expect(option.disabled).toBe(false);
  });

  // Without a completed run the "Run your query first" reason would block Timechart on its own.
  const markExecuted = () => {
    wrapper!.vm.searchObj.meta.executed = {
      generation: 1,
      signature: wrapper!.vm.autoRun.readSignature(),
      req: {},
      complete: true,
    };
  };

  const timechartHolder = () =>
    wrapper!.get('[data-test="logs-visualize-toggle"]').element.closest('[aria-disabled="true"]');

  it.each(["traces", "metrics"])(
    "disables Timechart on a %s stream with the logs-only reason",
    async (streamType) => {
      store.state.zoConfig.timechart_enabled = true;
      wrapper = mountSearchBar(1600);
      wrapper.vm.searchObj.data.stream.streamType = streamType;
      markExecuted();
      await flushPromises();

      expect(timechartHolder()?.textContent ?? "").toContain(
        i18n.global.t("search.timechartLogsOnly"),
      );
      const option = wrapper.vm.toggleViewOptions.find(
        (o: { value: string }) => o.value === "visualize",
      );
      expect(option.disabled).toBe(true);
    },
  );

  it("refuses the Timechart view on a metrics stream", async () => {
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.data.stream.streamType = "metrics";
    wrapper.vm.searchObj.data.stream.selectedStream = ["cpu_usage"];
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    markExecuted();
    await flushPromises();

    await wrapper.vm.onLogsVisualizeToggleUpdate("visualize");
    await flushPromises();

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("leaves the Timechart view when the stream switches to a metrics stream", async () => {
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "visualize";
    await flushPromises();

    wrapper.vm.searchObj.data.stream.streamType = "metrics";
    await flushPromises();

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("keeps Timechart enabled on a logs stream", async () => {
    store.state.zoConfig.timechart_enabled = true;
    wrapper = mountSearchBar(1600);
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    markExecuted();
    await flushPromises();

    expect(timechartHolder()).toBeNull();
    expect(wrapper.vm.visualizeReason).toBeNull();
  });

  it("names the logs-only reason before the SQL-mode one on several metrics streams", async () => {
    store.state.zoConfig.timechart_enabled = true;
    wrapper = mountSearchBar(1600);
    wrapper.vm.searchObj.meta.sqlMode = false;
    wrapper.vm.searchObj.data.stream.streamType = "metrics";
    wrapper.vm.searchObj.data.stream.selectedStream = ["cpu_usage", "mem_usage"];
    await flushPromises();

    const reason = timechartHolder()?.textContent ?? "";
    expect(reason).toContain(i18n.global.t("search.timechartLogsOnly"));
    expect(reason).not.toContain(i18n.global.t("search.enableSqlModeOrSelectSingleStream"));
  });

  it("keeps the SQL-mode reason on several logs streams without SQL mode", async () => {
    store.state.zoConfig.timechart_enabled = true;
    wrapper = mountSearchBar(1600);
    wrapper.vm.searchObj.meta.sqlMode = false;
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    wrapper.vm.searchObj.data.stream.selectedStream = ["app_logs", "app_logs_b"];
    markExecuted();
    await flushPromises();

    expect(timechartHolder()?.textContent ?? "").toContain(
      i18n.global.t("search.enableSqlModeOrSelectSingleStream"),
    );
    const option = wrapper.vm.toggleViewOptions.find(
      (o: { value: string }) => o.value === "visualize",
    );
    expect(option.disabled).toBe(true);
  });

  it("sends a Timechart view applied onto an open metrics stream back to Search", async () => {
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.data.stream.streamType = "metrics";
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    await flushPromises();

    // A saved view merges its view mode in without changing the stream type.
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "visualize";
    await flushPromises();

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("leaves Timechart on mount when the stream is already a metrics stream", async () => {
    wrapper = mountSearchBar();
    const { searchObj } = wrapper.vm;
    wrapper.unmount();
    searchObj.data.stream.streamType = "metrics";
    searchObj.meta.logsVisualizeToggle = "visualize";

    wrapper = mountSearchBar();
    await flushPromises();

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("extracts patterns when switching from drill down to patterns", async () => {
    (config as { isEnterprise: string }).isEnterprise = "true";
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "drilldown";
    await flushPromises();

    const patterns = vi.fn();
    wrapper.vm.autoRun.setExecutors({ patterns });
    wrapper.vm.searchObj.data.stream.streamLists = [{ label: "s", value: "s" }];
    wrapper.vm.searchObj.data.stream.selectedStream = ["s"];

    await wrapper.vm.onLogsVisualizeToggleUpdate("patterns");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("patterns");
    expect(patterns).toHaveBeenCalledTimes(1);
    expect(patterns.mock.calls[0][0]).toMatchObject({ reason: "patterns", op: "patterns" });
  });

  it.each([
    ["logs", "drilldown"],
    ["drilldown", "logs"],
  ])("does not re-run the loaded search when switching %s to %s", async (from, to) => {
    handleRunQuery.mockClear();
    wrapper = mountSearchBar();
    const { searchObj } = wrapper.vm;
    searchObj.meta.logsVisualizeToggle = from;
    searchObj.data.stream.selectedStream = ["app_logs"];
    searchObj.data.queryResults = { hits: [{ _timestamp: 1 }] };
    await flushPromises();
    const run = vi.spyOn(wrapper.vm.autoRun.engine, "requestRun");
    const request = vi.spyOn(wrapper.vm.autoRun, "request");

    await wrapper.vm.onLogsVisualizeToggleUpdate(to);
    await flushPromises();

    expect(searchObj.meta.logsVisualizeToggle).toBe(to);
    expect(run).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(handleRunQuery).not.toHaveBeenCalled();
  });

  it("runs the logs search on Run query instead of delegating to the page", async () => {
    wrapper = mountSearchBar();
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "drilldown";
    await flushPromises();

    wrapper.vm.handleRunQueryFn();

    expect(handleRunQuery).toHaveBeenCalledWith(false);
    expect(wrapper.emitted("handleRunQueryFn")).toBeFalsy();
  });

  it("re-runs the logs search when the date changes in drill down", async () => {
    store.state.zoConfig.query_on_stream_selection = false;
    wrapper = mountSearchBar();
    const { searchObj } = wrapper.vm;
    searchObj.meta.logsVisualizeToggle = "drilldown";
    searchObj.data.stream.selectedStream = ["app_logs"];
    searchObj.loading = false;
    searchObj.runQuery = false;
    await flushPromises();

    await wrapper.vm.updateDateTime({
      valueType: "relative",
      relativeTimePeriod: "1h",
      startTime: 1_000,
      endTime: 2_000,
      userChangedValue: true,
    });

    expect(searchObj.runQuery).toBe(true);
    expect(wrapper.emitted("searchdata")).toBeTruthy();
  });
});
