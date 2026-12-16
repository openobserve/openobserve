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
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

describe("SearchBar Cancel query while Drill down analyses", () => {
  let wrapper: VueWrapper<InstanceType<typeof SearchBar>> | undefined;

  const mountBar = async (toggle: string, drillDownAnalyzing: boolean, loading = false) => {
    wrapper = mount(SearchBar, {
      props: { drillDownAnalyzing },
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    const { searchObj } = wrapper.vm;
    searchObj.meta.logsVisualizeToggle = toggle;
    searchObj.loading = loading;
    searchObj.loadingHistogram = false;
    await flushPromises();
  };

  const runButton = () => wrapper!.find('[data-test="logs-search-bar-refresh-btn"]');

  afterEach(() => {
    wrapper!.vm.searchObj.loading = false;
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("shows Cancel query while Drill down analyses with no page search running", async () => {
    await mountBar("drilldown", true);

    expect(wrapper!.vm.isGridInFlight).toBe(true);
    expect(runButton().text()).toBe(i18n.global.t("search.cancel"));
  });

  it("cancels the analysis and leaves the idle search engine alone", async () => {
    await mountBar("drilldown", true);
    const cancelGeneration = vi.spyOn(wrapper!.vm.autoRun.engine, "cancelGeneration");

    await runButton().trigger("click");

    expect(wrapper!.emitted("cancelDrillDown")).toHaveLength(1);
    expect(cancelGeneration).not.toHaveBeenCalled();
  });

  it("cancels both the page search and the analysis when both run", async () => {
    await mountBar("drilldown", true, true);
    const cancelGeneration = vi.spyOn(wrapper!.vm.autoRun.engine, "cancelGeneration");

    await runButton().trigger("click");

    expect(wrapper!.emitted("cancelDrillDown")).toHaveLength(1);
    expect(cancelGeneration).toHaveBeenCalledWith(null, { cause: "user" });
  });

  it("drops a refresh tick held by the analysis when the user cancels", async () => {
    await mountBar("drilldown", true);
    const { engine } = wrapper!.vm.autoRun;
    let held = true;
    const release = engine.registerRefreshPause(() => held);
    const requestRun = vi.spyOn(engine, "requestRun");

    expect(engine.tick()).toBe("paused");
    expect(engine.hasMissedTick()).toBe(true);
    await runButton().trigger("click");
    held = false;

    expect(engine.hasMissedTick()).toBe(false);
    expect(engine.checkRefreshResume()).toBe(false);
    expect(requestRun).not.toHaveBeenCalled();
    release();
  });

  it("returns to Run query once the analysis ends", async () => {
    await mountBar("drilldown", true);

    await wrapper!.setProps({ drillDownAnalyzing: false });

    expect(wrapper!.vm.isGridInFlight).toBe(false);
    expect(runButton().text()).toContain(i18n.global.t("search.runQuery"));
  });

  it("ignores the analysis flag outside Drill down", async () => {
    await mountBar("logs", true);

    expect(wrapper!.vm.isGridInFlight).toBe(false);
  });

  it("keeps the Search cancel path unchanged", async () => {
    await mountBar("logs", false, true);
    const cancelGeneration = vi.spyOn(wrapper!.vm.autoRun.engine, "cancelGeneration");

    await runButton().trigger("click");

    expect(cancelGeneration).toHaveBeenCalledWith(null, { cause: "user" });
    expect(wrapper!.emitted("cancelDrillDown")).toBeUndefined();
  });
});
