// Copyright 2026 OpenObserve Inc.
// @vitest-environment jsdom
import { flushPromises, shallowMount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt, PromptVersion } from "@/services/llm-prompts.service";

const mocks = vi.hoisted(() => ({
  listVersions: vi.fn(),
  moveLabel: vi.fn(),
  get: vi.fn(),
  deleteLabel: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("@/services/llm-prompts.service", () => ({ default: mocks }));
vi.mock("@/types/i18n", () => ({
  useI18nTyped: () => ({ t: (key: string) => key }),
  raw: (value: string) => value,
}));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";
import PromptDetailDrawer from "./PromptDetailDrawer.vue";
import PromptLabelsPanel from "./PromptLabelsPanel.vue";
import PromptVersionDiff from "./PromptVersionDiff.vue";
import OTable from "@/lib/core/Table/OTable.vue";

const prompt: Prompt = {
  entityId: "prompt-1",
  name: "summary",
  folderId: "default",
  type: "text",
  description: null,
  tags: [],
  status: "active",
  latestVersion: 2,
  createdBy: "user",
  createdAt: 0,
  updatedBy: "user",
  updatedAt: 0,
  labels: [{ name: "production", version: 1, deletedAt: null, updatedBy: "user", updatedAt: 0 }],
};
function version(number: number): PromptVersion {
  return {
    id: `version-${number}`,
    entityId: prompt.entityId,
    version: number,
    payload: `Prompt ${number}`,
    config: { model: null, params: null, tools: null, responseFormat: null },
    commitMessage: "Change",
    source: "ui",
    baseVersion: null,
    contentHash: "hash",
    createdBy: "user",
    createdAt: 0,
  };
}
const ODialogStub = {
  name: "ODialog",
  props: ["open", "title", "primaryButtonLabel", "primaryButtonVariant"],
  emits: ["click:primary", "click:secondary", "update:open"],
  template: "<div v-if='open'><slot /></div>",
};

function mountDrawer(initialVersion = 1, initialTab = "labels", showPlayground?: boolean) {
  return shallowMount(PromptDetailDrawer, {
    props: {
      open: true,
      orgId: "org",
      prompt,
      initialTab,
      initialVersion,
      protectedLabels: ["production"],
      ...(showPlayground === undefined ? {} : { showPlayground }),
    },
    global: {
      stubs: {
        ODrawer: { template: "<div><slot /><slot name='footer' /></div>" },
        OContent: { template: "<div><slot /></div>" },
        ODialog: ODialogStub,
        "i18n-t": false,
      },
    },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listVersions.mockResolvedValue([version(2), version(1)]);
  mocks.confirm.mockResolvedValue(true);
  mocks.get.mockResolvedValue({ ...prompt, labels: [{ ...prompt.labels[0], version: 2 }] });
  mocks.moveLabel.mockResolvedValue({ ...prompt.labels[0], version: 2 });
});

describe("prompt detail navigation and labels", () => {
  it("preserves the viewed version and refreshes the prompt after moving a label", async () => {
    const wrapper = mountDrawer();
    await flushPromises();
    const panel = wrapper.findComponent(PromptLabelsPanel);
    await panel.props("saveLabel")("production", 2);
    await flushPromises();
    expect(mocks.moveLabel).toHaveBeenCalledWith("org", "prompt-1", "production", 2, 1);
    expect(analytics.track).toHaveBeenCalledWith("llm_prompt_label_moved", { protected: true });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(wrapper.findComponent(PromptLabelsPanel).props("selectedVersion")).toBe(1);
    expect(wrapper.emitted("updated")).toHaveLength(1);
  });

  it("does not mutate protected labels after cancelling confirmation", async () => {
    mocks.confirm.mockResolvedValue(false);
    const wrapper = mountDrawer();
    await flushPromises();
    expect(await wrapper.findComponent(PromptLabelsPanel).props("saveLabel")("production", 2)).toBe(
      false,
    );
    expect(mocks.moveLabel).not.toHaveBeenCalled();
  });

  it("asks before deleting a label, naming it in bold with a destructive confirm", async () => {
    mocks.deleteLabel.mockResolvedValue(undefined);
    const wrapper = mountDrawer();
    await flushPromises();
    wrapper.findComponent(PromptLabelsPanel).vm.$emit("remove", prompt.labels[0]);
    await flushPromises();

    const dialog = wrapper.findComponent(ODialogStub);
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("primaryButtonVariant")).toBe("destructive");
    expect(wrapper.find('[data-test="prompt-detail-delete-label-name"]').text()).toBe("production");
    expect(dialog.text()).toContain("Delete the protected production label from v1?");
    expect(mocks.deleteLabel).not.toHaveBeenCalled();

    dialog.vm.$emit("click:primary");
    await flushPromises();
    expect(mocks.deleteLabel).toHaveBeenCalledWith("org", "prompt-1", "production", 1);
    expect(analytics.track).toHaveBeenCalledWith("llm_prompt_label_deleted", { protected: true });
    expect(wrapper.findComponent(ODialogStub).props("open")).toBe(false);
  });

  it("keeps the label when the delete is cancelled", async () => {
    const wrapper = mountDrawer();
    await flushPromises();
    wrapper.findComponent(PromptLabelsPanel).vm.$emit("remove", prompt.labels[0]);
    await flushPromises();
    wrapper.findComponent(ODialogStub).vm.$emit("click:secondary");
    await flushPromises();
    expect(mocks.deleteLabel).not.toHaveBeenCalled();
    expect(analytics.track).not.toHaveBeenCalledWith("llm_prompt_label_deleted", expect.anything());
    expect(wrapper.findComponent(ODialogStub).props("open")).toBe(false);
  });

  it("refreshes versions when a new version is saved for the same prompt", async () => {
    const wrapper = mountDrawer();
    await flushPromises();
    mocks.listVersions.mockResolvedValue([version(3), version(2), version(1)]);
    await wrapper.setProps({ prompt: { ...prompt, latestVersion: 3 } });
    await flushPromises();
    expect(wrapper.findComponent(PromptLabelsPanel).props("versions")).toHaveLength(3);
  });

  it("ignores an old detail response after switching to another prompt", async () => {
    let resolveOld: (versions: PromptVersion[]) => void = () => undefined;
    mocks.listVersions.mockReturnValueOnce(
      new Promise<PromptVersion[]>((resolve) => {
        resolveOld = resolve;
      }),
    );
    const wrapper = mountDrawer();
    await wrapper.setProps({ prompt: { ...prompt, entityId: "prompt-2", latestVersion: 3 } });
    await flushPromises();
    resolveOld([version(99)]);
    await flushPromises();
    expect(wrapper.find('[data-test="prompt-detail-version-select"]').exists()).toBe(true);
    expect(
      wrapper
        .findComponent(PromptLabelsPanel)
        .props("versions")
        .map((entry: PromptVersion) => entry.version),
    ).toEqual([2, 1]);
  });

  it("caps comparison at two versions and diffs the older one on the left", async () => {
    mocks.listVersions.mockResolvedValue([version(3), version(2), version(1)]);
    const wrapper = mountDrawer(1, "versions");
    await flushPromises();
    const table = wrapper.findComponent(OTable);
    table.vm.$emit("update:selected-ids", ["version-3", "version-1"]);
    await flushPromises();
    const isSelectable = table.props("isRowSelectable") as (row: PromptVersion) => boolean;
    expect(isSelectable(version(2))).toBe(false);
    expect(isSelectable(version(3))).toBe(true);
    (wrapper.vm as unknown as { openCompare: () => void }).openCompare();
    await flushPromises();
    const diff = wrapper.findComponent(PromptVersionDiff);
    expect(diff.props("left").version).toBe(1);
    expect(diff.props("right").version).toBe(3);
    expect(analytics.track).toHaveBeenCalledWith("llm_prompt_versions_compared");
    (wrapper.vm as unknown as { swapCompared: () => void }).swapCompared();
    await flushPromises();
    expect(wrapper.findComponent(PromptVersionDiff).props("left").version).toBe(3);
  });
});

describe("prompt detail Playground entry", () => {
  it("shows the Playground action by default", async () => {
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-test="prompt-detail-playground"]').exists()).toBe(true);
  });

  it("hides the Playground action when Playground is unavailable", async () => {
    const wrapper = mountDrawer(1, "labels", false);
    await flushPromises();
    expect(wrapper.find('[data-test="prompt-detail-playground"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="prompt-detail-create-experiment"]').exists()).toBe(false);
  });

  it("asks for an experiment on the version being viewed", async () => {
    const wrapper = mountDrawer(1);
    await flushPromises();

    wrapper
      .findAllComponents({ name: "OButton" })
      .find((button) => button.attributes("data-test") === "prompt-detail-create-experiment")!
      .vm.$emit("click");

    expect(wrapper.emitted("create-experiment")?.[0]).toEqual([version(1)]);
  });
});
