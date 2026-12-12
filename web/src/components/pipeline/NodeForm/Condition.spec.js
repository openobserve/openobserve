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

// Condition.vue is CHROME ONLY: the drawer + Save/Cancel/Delete + addNode + the
// pipeline stream-field loading. The condition tree itself (FilterGroup, the
// V0/V1 -> V2 conversion, the zod schema and its validation matrix) is the
// SHARED ConditionBuilder — covered in
// components/flow/forms/ConditionBuilder.spec.ts, which the workflow Condition
// node exercises through the very same component. Here we drive the builder via
// a stub and assert only this drawer's own responsibilities.

import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import Condition from "./Condition.vue";
import useDnD from "@/plugins/pipelines/useDnD";

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

const mockAddNode = vi.fn();
const mockDeletePipelineNode = vi.fn();

vi.mock("@/plugins/pipelines/useDnD", () => ({ default: vi.fn() }));
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { search: vi.fn() } });
});
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: vi.fn().mockResolvedValue({
      schema: [{ name: "level", type: "Utf8" }],
      settings: {},
    }),
    getStreams: vi.fn().mockResolvedValue({ list: [] }),
  }),
}));

// Builder stub: submit() resolves whatever the test queues, and conditionGroup
// backs the drawer's discard-changes comparison.
let builderPayload = null;
// reactive so the stub's computed re-evaluates when a test mutates it
const builderGroup = ref({ filterType: "group", conditions: [] });

const ConditionBuilderStub = {
  name: "ConditionBuilder",
  props: ["fields", "initialConditions", "module", "allowCustomColumns", "normalizeOperators"],
  template: '<div class="condition-builder-stub"><slot name="guidelines" /></div>',
  computed: {
    conditionGroup: () => builderGroup.value,
  },
  methods: {
    submit: () => Promise.resolve(builderPayload),
  },
};

const ODrawerStub = {
  name: "ODrawer",
  props: [
    "open",
    "title",
    "width",
    "showClose",
    "persistent",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "neutralButtonVariant",
    "secondaryButtonVariant",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div class="o-drawer-stub">
      <slot />
      <button v-if="primaryButtonLabel" data-test="save-btn" @click="$emit('click:primary')">{{ primaryButtonLabel }}</button>
      <button v-if="secondaryButtonLabel" data-test="cancel-btn" @click="$emit('click:secondary')">{{ secondaryButtonLabel }}</button>
      <button v-if="neutralButtonLabel" data-test="delete-btn" @click="$emit('click:neutral')">{{ neutralButtonLabel }}</button>
    </div>
  `,
};

// Real overlays portal into document.body, and a wrapper left mounted can open real
// dialogs in a later test: unmount every wrapper, even when an assertion fails.
enableAutoUnmount(afterEach);

function createWrapper(
  pipelineObjOverrides = {},
  { realBuilder = false, realOverlays = false } = {},
) {
  const mockPipelineObj = {
    currentSelectedNodeData: { data: {}, type: "condition" },
    currentSelectedNodeID: "node-123",
    currentSelectedPipeline: { nodes: [] },
    userClickedNode: {},
    userSelectedNode: { id: "x" },
    isEditNode: false,
    ...pipelineObjOverrides,
  };

  vi.mocked(useDnD).mockImplementation(() => ({
    pipelineObj: mockPipelineObj,
    addNode: mockAddNode,
    deletePipelineNode: mockDeletePipelineNode,
  }));

  return mount(Condition, {
    props: { open: true },
    attachTo: realOverlays ? document.body : undefined,
    global: {
      plugins: [i18n, store],
      stubs: {
        ...(realOverlays ? {} : { ConfirmDialog: true, ODrawer: ODrawerStub }),
        ...(realBuilder ? {} : { ConditionBuilder: ConditionBuilderStub }),
      },
    },
  });
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const zIndexOf = (selector) => Number(document.querySelector(selector)?.style.zIndex);

describe("Condition.vue (drawer chrome)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    builderGroup.value = { filterType: "group", conditions: [] };
    builderPayload = {
      version: 2,
      conditions: {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [{ column: "level", operator: "=", value: "error" }],
      },
    };
  });

  it("mounts and renders the shared ConditionBuilder as its body", () => {
    const wrapper = createWrapper();
    expect(wrapper.find(".condition-builder-stub").exists()).toBe(true);
  });

  it("hands the saved rule to the builder when editing", () => {
    const saved = { filterType: "group", conditions: [] };
    const wrapper = createWrapper({
      isEditNode: true,
      currentSelectedNodeData: { data: { conditions: saved } },
    });
    expect(wrapper.findComponent({ name: "ConditionBuilder" }).props("initialConditions")).toEqual(
      saved,
    );
  });

  it("renders the pipeline guidelines into the builder's slot", () => {
    const wrapper = createWrapper();
    expect(wrapper.text()).toContain("If conditions are not met");
  });

  // ── Save ────────────────────────────────────────────────────────────────
  it("adds the node with the correct payload on save", async () => {
    const wrapper = createWrapper();
    await wrapper.find('[data-test="save-btn"]').trigger("click");
    await tick();

    expect(mockAddNode).toHaveBeenCalledWith(
      expect.objectContaining({
        node_type: "condition",
        version: 2,
        conditions: builderPayload.conditions,
      }),
    );
    expect(wrapper.emitted("cancel:hideform")).toBeTruthy();
  });

  it("does NOT add a node when the builder blocks the save (invalid rule)", async () => {
    builderPayload = null; // schema rejected it; the builder shows the error inline
    const wrapper = createWrapper();
    await wrapper.find('[data-test="save-btn"]').trigger("click");
    await tick();

    expect(mockAddNode).not.toHaveBeenCalled();
    expect(wrapper.emitted("cancel:hideform")).toBeFalsy();
  });

  // ── Buttons ─────────────────────────────────────────────────────────────
  it("always renders save and cancel", () => {
    const wrapper = createWrapper();
    expect(wrapper.find('[data-test="save-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="cancel-btn"]').exists()).toBe(true);
  });

  it("shows delete only when editing a node", () => {
    expect(createWrapper({ isEditNode: false }).find('[data-test="delete-btn"]').exists()).toBe(
      false,
    );
    expect(createWrapper({ isEditNode: true }).find('[data-test="delete-btn"]').exists()).toBe(
      true,
    );
  });

  // ── Cancel (discard-changes prompt) ─────────────────────────────────────
  it("closes straight away when the rule is unchanged", async () => {
    const wrapper = createWrapper();
    await tick(); // let the mount snapshot settle
    await wrapper.find('[data-test="cancel-btn"]').trigger("click");
    expect(wrapper.vm.dialog.show).toBe(false);
  });

  it("prompts to discard when the rule was edited", async () => {
    const wrapper = createWrapper();
    await tick();
    builderGroup.value = { filterType: "group", conditions: [{ column: "changed" }] };
    await wrapper.find('[data-test="cancel-btn"]').trigger("click");
    expect(wrapper.vm.dialog.show).toBe(true);
    expect(wrapper.vm.dialog.title).toBe("Discard changes");
  });

  const savedRule = () => ({
    filterType: "group",
    logicalOperator: "AND",
    groupId: "g1",
    conditions: [
      {
        filterType: "condition",
        column: "level",
        operator: "=",
        value: "error",
        logicalOperator: "AND",
        id: "c1",
      },
    ],
  });

  it("closes an untouched saved rule even when the builder lists its keys in another order", async () => {
    const saved = savedRule();
    const { conditions, ...rest } = saved;
    const reversed = Object.fromEntries(Object.entries(conditions[0]).reverse());
    expect(Object.keys(reversed)).not.toEqual(Object.keys(conditions[0]));
    builderGroup.value = { conditions: [reversed], ...rest };
    const wrapper = createWrapper({
      isEditNode: true,
      currentSelectedNodeData: { data: { conditions: saved } },
    });
    await wrapper.find('[data-test="cancel-btn"]').trigger("click");
    expect(wrapper.vm.dialog.show).toBe(false);
  });

  it("prompts when a saved rule's value was changed", async () => {
    const saved = savedRule();
    builderGroup.value = { ...saved, conditions: [{ ...saved.conditions[0], value: "warn" }] };
    const wrapper = createWrapper({
      isEditNode: true,
      currentSelectedNodeData: { data: { conditions: saved } },
    });
    await wrapper.find('[data-test="cancel-btn"]').trigger("click");
    expect(wrapper.vm.dialog.show).toBe(true);
  });

  it("closes an untouched saved rule with the real builder mounted in the drawer", async () => {
    const wrapper = createWrapper(
      { isEditNode: true, currentSelectedNodeData: { data: { conditions: savedRule() } } },
      { realBuilder: true },
    );
    await tick();
    expect(wrapper.findComponent({ name: "ConditionBuilder" }).exists()).toBe(true);
    await wrapper.find('[data-test="cancel-btn"]').trigger("click");
    expect(wrapper.vm.dialog.show).toBe(false);
  });

  it("stacks the discard prompt above the drawer without dimming the page a second time", async () => {
    createWrapper({}, { realOverlays: true });
    await flushPromises();
    builderGroup.value = { filterType: "group", conditions: [{ column: "changed" }] };
    document.querySelector('[data-test="o-drawer-secondary-btn"]').click();
    await flushPromises();
    expect(zIndexOf('[data-test="o-dialog-overlay"]')).toBeGreaterThan(
      zIndexOf("[data-o2-drawer]"),
    );
    expect(document.querySelector('[data-test="o-dialog-overlay"]').classList).not.toContain(
      "bg-dialog-overlay",
    );
  });

  describe("Escape and outside clicks with the discard prompt inside the drawer", () => {
    const drawerOpen = () => !!document.querySelector("[data-o2-drawer] .condition-builder-stub");
    const promptOpen = () => !!document.querySelector('[data-test="o-dialog-overlay"]');
    const pressEscape = async () => {
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await flushPromises();
    };
    const pointerDownOn = async (selector) => {
      document
        .querySelector(selector)
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      await flushPromises();
    };
    const openEdited = async () => {
      const wrapper = createWrapper({}, { realOverlays: true });
      await flushPromises();
      await tick(); // reka binds its outside-pointer listener a tick after opening
      builderGroup.value = { filterType: "group", conditions: [{ column: "changed" }] };
      return wrapper;
    };
    const cancelFromDrawer = async () => {
      document.querySelector('[data-test="o-drawer-secondary-btn"]').click();
      await flushPromises();
      await tick();
    };

    it("never closes the edited drawer on its own", async () => {
      const wrapper = await openEdited();
      await pressEscape();
      expect(drawerOpen()).toBe(true);
      await pointerDownOn('[data-test="o-drawer-overlay"]');
      expect(drawerOpen()).toBe(true);
      expect(promptOpen()).toBe(false);
      expect(wrapper.emitted("cancel:hideform")).toBeFalsy();
    });

    it("closes only the prompt, keeping the drawer and the edit", async () => {
      const wrapper = await openEdited();
      await cancelFromDrawer();
      expect(promptOpen()).toBe(true);
      await pressEscape();
      expect(promptOpen()).toBe(false);
      expect(drawerOpen()).toBe(true);

      await cancelFromDrawer();
      await pointerDownOn('[data-test="o-dialog-overlay"]');
      expect(promptOpen()).toBe(false);
      expect(drawerOpen()).toBe(true);
      expect(wrapper.vm.dialog.show).toBe(false);
      expect(wrapper.emitted("cancel:hideform")).toBeFalsy();
    });

    it("closes through Discard and hands the form back, so the node opens again", async () => {
      const wrapper = await openEdited();
      await cancelFromDrawer();
      document.querySelector('[data-test="o-dialog-primary-btn"]').click();
      await new Promise((r) => setTimeout(r, 350));
      await flushPromises();
      expect(drawerOpen()).toBe(false);
      expect(wrapper.emitted("cancel:hideform")).toHaveLength(1);
    });
  });

  it("clears the selected/clicked node when closing", () => {
    const wrapper = createWrapper();
    wrapper.vm.closeDialog();
    expect(wrapper.vm.pipelineObj.userSelectedNode).toEqual({});
    expect(wrapper.vm.pipelineObj.userClickedNode).toEqual({});
  });

  // ── Delete ──────────────────────────────────────────────────────────────
  it("opens the delete confirmation with the expected copy", async () => {
    const wrapper = createWrapper({ isEditNode: true });
    await wrapper.find('[data-test="delete-btn"]').trigger("click");
    expect(wrapper.vm.dialog.show).toBe(true);
    expect(wrapper.vm.dialog.title).toBe("Delete Node");
    expect(typeof wrapper.vm.dialog.okCallback).toBe("function");
  });

  it("deletes the node when the deletion is confirmed", () => {
    const wrapper = createWrapper({ isEditNode: true });
    wrapper.vm.deleteRoute();
    expect(mockDeletePipelineNode).toHaveBeenCalledWith("node-123");
  });
});
