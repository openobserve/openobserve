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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { h } from "vue";
import { createStore } from "vuex";
import { createMemoryHistory, createRouter } from "vue-router";
import { queryClient } from "@/composables/query/queryClient";
import llmPromptsService from "@/services/llm-prompts.service";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import PromptsPage from "./PromptsPage.vue";

vi.mock("@/services/llm-prompts.service", () => ({
  default: { list: vi.fn(), getSettings: vi.fn(), archive: vi.fn(), get: vi.fn() },
}));
vi.mock("@/utils/commons", () => ({ getFoldersListByType: vi.fn(async () => []) }));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));

const folder = (folderId: string) => ({ folderId, name: folderId, description: "" });

const makeStore = (promptFolders: unknown) =>
  createStore({
    state: {
      theme: "light",
      selectedOrganization: { identifier: "test-org" },
      userInfo: { email: "me@x.io", role: "admin" },
      timezone: "UTC",
      zoConfig: { version: "v1" },
      organizationData: { foldersByType: { prompts: promptFolders } },
    },
  });

let wrapper: VueWrapper | null = null;

const mountPage = async (promptFolders: unknown) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/ai/prompts", name: "aiPrompts", component: { render: () => h("div") } }],
  });
  await router.push("/ai/prompts?folder=empty");
  wrapper = mount(PromptsPage, {
    global: {
      plugins: [router, makeStore(promptFolders)],
      stubs: {
        OPageLayout: { template: `<main><slot name="actions" /><slot /></main>` },
        FolderList: true,
        PromptDetailDrawer: true,
        PromptSettingsDrawer: true,
        SelectFolderDropDown: true,
      },
    },
  });
  await flushPromises();
};

const emptyState = () => wrapper!.findComponent(OEmptyState);

describe("PromptsPage empty state", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(llmPromptsService.list).mockResolvedValue([]);
    vi.mocked(llmPromptsService.getSettings).mockResolvedValue({
      protectedLabels: ["production"],
    } as never);
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("says the folder is empty when other folders exist", async () => {
    await mountPage([folder("default"), folder("empty")]);
    expect(emptyState().props("preset")).toBe("no-prompts-in-folder");
    expect(emptyState().text()).toContain("No prompts in this folder");
    expect(emptyState().text()).toContain("New prompt");
  });

  it("says the folder is empty when the folder list is not loaded", async () => {
    await mountPage(undefined);
    expect(emptyState().props("preset")).toBe("no-prompts-in-folder");
  });

  it("invites the first prompt when the only folder is empty", async () => {
    await mountPage([folder("empty")]);
    expect(emptyState().props("preset")).toBe("no-prompts");
    expect(emptyState().text()).toContain("Create your first prompt");
  });

  it("invites the first prompt when all folders come back empty", async () => {
    await mountPage([folder("default"), folder("empty")]);
    await wrapper!.find('[data-test="prompt-folder-scope-all"]').trigger("click");
    await flushPromises();
    expect(llmPromptsService.list).toHaveBeenLastCalledWith("test-org", {
      includeArchived: true,
      folderId: undefined,
    });
    expect(emptyState().props("preset")).toBe("no-prompts");
  });

  it("shows no-results copy for a search with no matches", async () => {
    await mountPage([folder("default"), folder("empty")]);
    await wrapper!.find('[data-test="prompt-search"] input').setValue("nothing");
    await flushPromises();
    expect(emptyState().props("filtered")).toBe(true);
    expect(emptyState().text()).toContain("No prompts found");
  });

  it("shows no-results copy for the Archived filter", async () => {
    await mountPage([folder("default"), folder("empty")]);
    await wrapper!.find('[data-test="prompt-status-archived"]').trigger("click");
    await flushPromises();
    expect(emptyState().props("filtered")).toBe(true);
    expect(emptyState().text()).toContain("No prompts found");
  });
});
