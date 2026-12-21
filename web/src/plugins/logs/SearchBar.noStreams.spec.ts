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

import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import config from "@/aws-exports";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";

// An org with no user stream has nothing to query, so the query actions explain that instead of doing nothing.
describe("SearchBar — query actions before any stream exists", () => {
  let wrapper: VueWrapper<any> | undefined;

  // jsdom reports zero widths, which collapses the toggle group into the narrow-width menu.
  const widenToolbar = () =>
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const isToolbarBar =
        this.classList.contains("border-border-default") &&
        this.classList.contains("overflow-hidden");
      return { width: isToolbarBar ? 1600 : 0 } as DOMRect;
    });

  const mountSearchBar = (props: Record<string, unknown> = {}) =>
    mount(SearchBar, {
      props,
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: {
          QueryEditor: true,
          DateTime: { name: "DateTime", props: ["disable"], template: "<div />" },
          // Inline, so the view-mode menu jsdom's zero-width toolbar collapses to is readable.
          ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
          ODropdownItem: {
            name: "ODropdownItem",
            props: ["disabled"],
            template: "<div v-bind='$attrs'><slot /></div>",
          },
          ODropdownSub: { template: "<div><slot name='trigger' /><slot /></div>" },
          ODropdownSeparator: { template: "<hr />" },
          ODropdownGroup: { template: "<div><slot /></div>" },
        },
      },
    });

  const runButton = () =>
    wrapper!
      .findAllComponents({ name: "OButton" })
      .find((b) => b.attributes("data-cy") === "search-bar-refresh-button")!;
  const caret = () =>
    wrapper!
      .findAllComponents({ name: "OButton" })
      .find((b) => b.attributes("data-test") === "logs-search-bar-refresh-cache-dropdown-trigger")!;
  const viewMode = (value: string) =>
    wrapper!
      .findAllComponents({ name: "ODropdownItem" })
      .find((b) => b.attributes("data-test") === `logs-view-mode-${value}-item`)!;
  const tooltips = () =>
    wrapper!.findAllComponents({ name: "OTooltip" }).map((c) => c.props("content"));

  const originalIsEnterprise = config.isEnterprise;

  afterEach(() => {
    if (wrapper) wrapper.vm.searchObj.data.streamListDenied = false;
    wrapper?.unmount();
    wrapper = undefined;
    store.state.zoConfig.timechart_enabled = undefined;
    (config as any).isEnterprise = originalIsEnterprise;
    vi.restoreAllMocks();
  });

  it("disables Run query, Visualize, Patterns and the time range, and says why", async () => {
    store.state.zoConfig.timechart_enabled = true;
    (config as any).isEnterprise = "true";
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    await nextTick();

    expect(runButton().props("disabled")).toBe(true);
    expect(viewMode("visualize").props("disabled")).toBe(true);
    expect(viewMode("patterns").props("disabled")).toBe(true);
    expect(wrapper.vm.visualizeReason).toBe("Send data to create a stream first");
    expect(wrapper.findComponent({ name: "DateTime" }).props("disable")).toBe(true);
    expect(tooltips()).toContain("Send data to create a stream first");
  });

  it("names the missing permission, not a send-data hint, when the stream list is refused", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    wrapper.vm.searchObj.data.streamListDenied = true;
    await nextTick();

    expect(wrapper.vm.noDataReason).toBe("You can't view streams");
    expect(tooltips()).toContain("You can't view streams");
    expect(tooltips()).not.toContain("Send data to create a stream first");
  });

  it("does not tell a role that cannot list streams to select one", async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    const { searchObj } = wrapper.vm;
    searchObj.data.editorValue = "";
    searchObj.meta.queryEditorPlaceholderFlag = true;
    searchObj.data.stream.selectedStream = [];
    searchObj.data.streamListDenied = true;
    await nextTick();
    const typed = async () => {
      await vi.advanceTimersByTimeAsync(5000);
      return wrapper!.find('[data-test="logs-search-bar-query-placeholder"]').text();
    };

    expect(await typed()).toBe("You can't view streams");

    searchObj.data.streamListDenied = false;
    await nextTick();
    expect(await typed()).toBe("Select a stream first");
  });

  it("adds the missing permission under the title on the disabled Run query tooltip", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    wrapper.vm.searchObj.data.streamListDenied = true;
    await nextTick();

    const tip = wrapper
      .findAllComponents({ name: "OTooltip" })
      .find((c) => c.props("content") === "You can't view streams" && c.props("side") === "bottom");
    expect(tip).toBeDefined();
    expect(wrapper.vm.noDataReasonDetail).toBe(
      "Your role is missing the List permission on Streams.",
    );
    expect(tip!.vm.$slots.content).toBeDefined();
  });

  it("keeps the plain one-line tooltip when the org simply has no streams", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    await nextTick();

    expect(wrapper.vm.noDataReasonDetail).toBeNull();
  });

  it("keeps Run query reachable by keyboard, with the reason as its description", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    await nextTick();

    const run = runButton();
    expect(run.props("focusableUnavailable")).toBe(true);
    expect(run.attributes("disabled")).toBeUndefined();
    expect(run.attributes("aria-disabled")).toBe("true");
    const reason = wrapper.find(`[id="${run.attributes("aria-describedby")}"]`);
    expect(reason.text()).toBe("Send data to create a stream first");
  });

  // The forced primary fill would hide OButton's disabled look and make the dead button read as live.
  it("draws Run query and its menu caret in the disabled fill while no stream exists", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    await nextTick();

    expect(runButton().classes()).toContain("bg-button-primary-disabled");
    expect(runButton().classes()).not.toContain("bg-button-primary!");
    expect(runButton().classes()).not.toContain("hover:opacity-90");
    expect(caret().props("variant")).toBe("primary");
    expect(caret().attributes("disabled")).toBeDefined();
    expect(caret().classes()).not.toContain("bg-button-primary!");
  });

  it("keeps Patterns focusable while unavailable, so its reason can be reached", async () => {
    // Patterns renders only on Enterprise builds.
    (config as any).isEnterprise = "true";
    widenToolbar();
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    await flushPromises();

    const patterns = wrapper
      .findAllComponents({ name: "OToggleGroupItem" })
      .find((item) => item.props("value") === "patterns")!;
    expect(patterns.props("focusableUnavailable")).toBe(true);
    expect(patterns.props("disabled")).toBe(true);
    expect(patterns.props("tooltip")).toBe("Send data to create a stream first");
    const reachable = patterns.find('[tabindex="0"][aria-disabled="true"]');
    expect(reachable.exists()).toBe(true);
    const reason = wrapper.find(`[id="${reachable.attributes("aria-describedby")}"]`);
    expect(reason.text()).toBe("Send data to create a stream first");
  });

  it("runs nothing from the keyboard or a panel view while no stream exists", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: true });
    const requestRun = vi.spyOn(useLogsAutoRun().engine, "requestRun");
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    await nextTick();

    wrapper.vm.handleKeyDown(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }));
    wrapper.vm.handleRunQueryFn();
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "visualize";
    wrapper.vm.handleRunQueryFn();

    expect(requestRun).not.toHaveBeenCalled();
    expect(wrapper.emitted("handleRunQueryFn")).toBeUndefined();
  });

  it("keeps Run query enabled once a stream exists, and asks for one while none is picked", async () => {
    wrapper = mountSearchBar({ noStreamsInOrg: false });
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    wrapper.vm.searchObj.data.stream.selectedStream = [];
    await nextTick();

    expect(runButton().props("disabled")).toBe(false);
    expect(runButton().classes()).toContain("bg-button-primary!");
    expect(wrapper.findComponent({ name: "DateTime" }).props("disable")).toBeFalsy();
    expect(tooltips()).toContain("Select a stream first");
  });
});
