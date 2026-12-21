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

import { describe, expect, it, beforeEach, vi, afterEach, onTestFinished } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import router from "@/test/unit/helpers/router";
import { queryClient } from "@/composables/query/queryClient";
import {
  clearForbiddenReads,
  isForbiddenRead,
  rememberForbiddenRead,
} from "@/utils/forbiddenReads";

vi.mock("@/components/ingestion/FirstDataPanel.vue", () => ({
  __esModule: true,
  default: {
    name: "FirstDataPanel",
    template: '<div data-test="first-data-stub"><slot layout="status" /></div>',
  },
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

const mountIndex = async () => {
  (store.state as any).logs = { isInitialized: true, logs: {} };
  vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
  const wrapper: any = mount(Index, {
    attachTo: "#app",
    global: { provide: { store }, plugins: [i18n, router] },
  });
  await flushPromises();
  return wrapper;
};

const settle = async (
  wrapper: any,
  {
    streams,
    denied,
    failed = false,
    selected = streams,
  }: { streams: string[]; denied: boolean; failed?: boolean; selected?: string[] },
) => {
  const { searchObj } = wrapper.vm;
  searchObj.meta.logsVisualizeToggle = "logs";
  searchObj.data.stream.streamType = "logs";
  searchObj.data.stream.streamLists = streams.map((name) => ({ label: name, value: name }));
  searchObj.data.stream.selectedStream = selected;
  searchObj.data.streamListDenied = denied;
  searchObj.data.streamListFailed = failed;
  searchObj.loadingStream = false;
  searchObj.loading = false;
  await flushPromises();
  await vi.dynamicImportSettled();
  await flushPromises();
};

const DENIED = '[data-test="logs-stream-list-denied"]';
const FAILED = '[data-test="logs-stream-list-failed"]';
const ONBOARDING = '[data-test="logs-search-no-streams-in-org-text"]';

describe("Logs Index: a role that cannot list log streams", { timeout: 30000 }, () => {
  let wrapper: any;

  beforeEach(async () => {
    wrapper = await mountIndex();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
  });

  it("says the role cannot list streams instead of calling the org empty", async () => {
    await settle(wrapper, { streams: [], denied: true });

    expect(wrapper.find(DENIED).exists()).toBe(true);
    expect(wrapper.find(DENIED).text()).toContain("streams");
    expect(wrapper.find(ONBOARDING).exists()).toBe(false);
    expect(wrapper.find('[data-test="first-data-stub"]').exists()).toBe(false);
  });

  it("names the stream list request of the open stream type in the denial", () => {
    const [denial] = wrapper.vm.streamListDenials;
    expect(denial.requests[0]).toMatch(/^GET \/api\/[^/]+\/streams\?type=logs$/);
  });

  it("still shows the empty-org onboarding when the list is readable and empty", async () => {
    await settle(wrapper, { streams: [], denied: false });

    expect(wrapper.find(ONBOARDING).exists()).toBe(true);
    expect(wrapper.find(DENIED).exists()).toBe(false);
  });

  it("shows a load error with Retry, not the onboarding, when the list failed to load", async () => {
    await settle(wrapper, { streams: [], denied: false, failed: true });

    expect(wrapper.find(FAILED).exists()).toBe(true);
    expect(wrapper.find(FAILED).find('[data-test="o2-empty-state-action-retry"]').exists()).toBe(
      true,
    );
    expect(wrapper.find(ONBOARDING).exists()).toBe(false);
    expect(wrapper.find(DENIED).exists()).toBe(false);
  });

  it("asks for the stream list again when Retry is pressed", async () => {
    await settle(wrapper, { streams: [], denied: false, failed: true });
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery").mockResolvedValue([] as never);

    await wrapper.find(FAILED).find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();

    expect(fetchQuery).toHaveBeenCalled();
    expect(wrapper.vm.searchObj.data.streamListFailed).toBe(false);
  });

  it("forgets this org's remembered refusals when Retry is pressed, so the server is asked again", async () => {
    const org = (store.state as any).selectedOrganization.identifier;
    onTestFinished(() => clearForbiddenReads());
    rememberForbiddenRead(`${org}/streams/logs`);
    rememberForbiddenRead("other-org/streams/logs");
    await settle(wrapper, { streams: [], denied: false, failed: true });
    vi.spyOn(queryClient, "fetchQuery").mockResolvedValue([] as never);

    await wrapper.find(FAILED).find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();

    expect(isForbiddenRead(`${org}/streams/logs`)).toBe(false);
    expect(isForbiddenRead("other-org/streams/logs")).toBe(true);
  });

  it("replaces the pick-a-stream hint in the field pane with a short denial", async () => {
    await settle(wrapper, { streams: [], denied: true });

    expect(wrapper.find('[data-test="logs-search-no-stream-selected"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="logs-stream-list-denied-hint"]').text()).toBe(
      "You can't view streams",
    );
  });

  it("keeps the pick-a-stream hint when streams are listed but none is selected", async () => {
    await settle(wrapper, { streams: ["app"], denied: false, selected: [] });

    expect(wrapper.find('[data-test="logs-search-no-stream-selected"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="logs-stream-list-denied-hint"]').exists()).toBe(false);
  });

  it("shows neither message when the URL's stream was opened despite the refusal", async () => {
    await settle(wrapper, { streams: ["readable"], denied: true });

    expect(wrapper.find(DENIED).exists()).toBe(false);
    expect(wrapper.find(ONBOARDING).exists()).toBe(false);
  });
});
