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

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createRouter, createMemoryHistory } from "vue-router";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { resetLogsAutoRunForTests } from "@/composables/useLogs/logsAutoRun";

const { getStream, toastMock, getViewDetail } = vi.hoisted(() => ({
  getStream: vi.fn(),
  toastMock: vi.fn(),
  getViewDetail: vi.fn(),
}));

vi.mock("@/services/saved_views", async () => {
  const actual = await vi.importActual<any>("@/services/saved_views");
  return { default: { ...actual.default, getViewDetail } };
});

vi.mock("@/lib/feedback/Toast/useToast", async () => {
  const actual = await vi.importActual<any>("@/lib/feedback/Toast/useToast");
  return { ...actual, toast: toastMock };
});

vi.mock("@/composables/useLogs/useStreamFields", async () => {
  const actual = await vi.importActual<any>("@/composables/useLogs/useStreamFields");
  return {
    ...actual,
    default: () => ({ ...actual.default(), extractFields: vi.fn(async () => undefined) }),
  };
});

vi.mock("@/composables/useStreams", async () => {
  const actual = await vi.importActual<any>("@/composables/useStreams");
  return {
    ...actual,
    default: (...args: any[]) => ({
      ...actual.default(...args),
      getStreams: vi.fn(async () => ({
        list: [
          { name: "app_logs", schema: [] },
          { name: "web_logs", schema: [] },
        ],
      })),
      getStream,
    }),
  };
});

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

const SQL = 'SELECT * FROM "app_logs"';
const streamDetail = { name: "app_logs", schema: [], settings: {} };

describe("SearchBar - streams selected by a saved view", { timeout: 30_000 }, () => {
  let wrapper: VueWrapper<any> | undefined;

  const setup = async () => {
    wrapper = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    wrapper.vm.dateTimeRef = { setSavedDate: vi.fn() };
    const { searchObj } = wrapper.vm;
    searchObj.loadingStream = false;
    searchObj.meta.logsVisualizeToggle = "logs";
    searchObj.meta.sqlMode = false;
    searchObj.data.query = "";
    searchObj.data.stream.streamType = "logs";
    searchObj.data.stream.selectedStream = ["web_logs"];
    const names = ["app_logs", "web_logs"];
    searchObj.data.stream.streamLists = names.map((name) => ({ label: name, value: name }));
    searchObj.data.streamResults = { list: names.map((name) => ({ name, schema: [] })) };
    await flushPromises();
    return searchObj;
  };

  const viewFor = (streams: string[], query = "") => {
    const view = JSON.parse(JSON.stringify(wrapper!.vm.getSearchObj()));
    view.data.stream.selectedStream = streams;
    view.data.resultGrid = { ...(view.data.resultGrid ?? {}), colOrder: {}, colSizes: {} };
    view.data.query = query;
    view.meta.sqlMode = query !== "";
    return { status: 200, data: { data: view } };
  };

  const settled = (searchObj: any) =>
    vi.waitFor(() => expect(searchObj.shouldIgnoreWatcher).toBe(false), { timeout: 10_000 });

  beforeEach(() => {
    resetLogsAutoRunForTests();
    toastMock.mockClear();
    getViewDetail.mockReset();
    getStream.mockReset().mockResolvedValue(streamDetail);
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.restoreAllMocks();
  });

  it("selects the stream once when the editor reports the query mid-apply", async () => {
    const searchObj = await setup();
    getViewDetail.mockResolvedValueOnce(viewFor(["app_logs"], SQL));
    let duringApply: string[] = [];
    getStream.mockImplementationOnce(async () => {
      wrapper!.vm.updateQueryValue(SQL);
      duringApply = [...searchObj.data.stream.selectedStream];
      return streamDetail;
    });
    await wrapper!.vm.applySavedView({ view_id: "v1", view_name: "view" });
    await settled(searchObj);
    expect(duringApply).toEqual(["app_logs"]);
    expect(searchObj.data.stream.selectedStream).toEqual(["app_logs"]);
  });

  it("applies only the last view when two are applied back to back", async () => {
    const searchObj = await setup();
    const first = viewFor(["app_logs"]);
    const second = viewFor(["web_logs"]);
    getViewDetail.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    wrapper!.vm.applySavedView({ view_id: "v1", view_name: "first" });
    wrapper!.vm.applySavedView({ view_id: "v2", view_name: "second" });
    await settled(searchObj);
    expect(searchObj.data.stream.selectedStream).toEqual(["web_logs"]);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("lets the last view win when the first is already partly applied", async () => {
    const searchObj = await setup();
    const second = viewFor(["web_logs"]);
    getViewDetail.mockResolvedValueOnce(viewFor(["app_logs"])).mockResolvedValueOnce(second);
    getStream.mockImplementationOnce(async () => {
      wrapper!.vm.applySavedView({ view_id: "v2", view_name: "second" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return streamDetail;
    });
    await wrapper!.vm.applySavedView({ view_id: "v1", view_name: "first" });
    await settled(searchObj);
    expect(searchObj.data.stream.selectedStream).toEqual(["web_logs"]);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("selects a stream once when the view was saved with it repeated", async () => {
    const searchObj = await setup();
    getViewDetail.mockResolvedValueOnce(viewFor(["app_logs", "app_logs", "web_logs"]));
    await wrapper!.vm.applySavedView({ view_id: "v1", view_name: "view" });
    await settled(searchObj);
    expect(searchObj.data.stream.selectedStream).toEqual(["app_logs", "web_logs"]);
  });
});
