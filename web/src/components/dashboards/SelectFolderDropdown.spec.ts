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

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import SelectFolderDropdown from "./SelectFolderDropdown.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import i18n from "@/locales";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";

// Stub ODialog so tests are deterministic (no Portal/Reka teleport) and so we
// can assert on the props the component forwards + emit the click events
// the component listens to.
const ODialogStub = {
  name: "ODialog",
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
    "formId",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="o-dialog-stub"
      :data-open="String(open)"
      :data-width="width"
      :data-title="title"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test="o-dialog-stub-primary"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        data-test="o-dialog-stub-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

// Stub AddFolder so we don't pull in its dependencies and we can spy on
// `submit()` (which the SelectFolderDropdown calls via a template ref when
// the ODrawer primary button is clicked).
const addFolderSubmitSpy = vi.fn();
const AddFolderStub = {
  name: "AddFolder",
  props: ["editMode"],
  emits: ["update:modelValue"],
  template: `<div data-test="add-folder-stub"></div>`,
  setup() {
    return { submit: addFolderSubmitSpy };
  },
};

const createWrapper = (props: Record<string, any> = {}, store: any, router: any) =>
  mount(SelectFolderDropdown, {
    props,
    global: {
      plugins: [i18n, store, router],
      stubs: {
        ODialog: ODialogStub,
        AddFolder: AddFolderStub,
      },
    },
  });

describe("SelectFolderDropdown", () => {
  let store: any;
  let router: any;

  beforeEach(() => {
    addFolderSubmitSpy.mockReset();

    store = createStore({
      state: {
        organizationData: {
          folders: [
            { name: "default", folderId: "default" },
            { name: "Folder 1", folderId: "folder1" },
            { name: "Folder 2", folderId: "folder2" },
          ],
        },
      },
    });

    router = createRouter({
      history: createWebHistory(),
      routes: [
        {
          path: "/dashboards",
          name: "dashboards",
          component: { template: "<div>Dashboards</div>" },
        },
      ],
    });

    router.push("/dashboards");
  });

  it("should render the component", () => {
    const wrapper = createWrapper({}, store, router);
    expect(wrapper.exists()).toBe(true);
  });

  it("should render folder dropdown", () => {
    const wrapper = createWrapper({}, store, router);

    const dropdown = wrapper.find('[data-test="index-dropdown-stream_type"]');
    expect(dropdown.exists()).toBe(true);
  });

  it("should render add folder button", () => {
    const wrapper = createWrapper({}, store, router);

    const addButton = wrapper.find('[data-test="dashboard-folder-move-new-add"]');
    expect(addButton.exists()).toBe(true);
  });

  it("should open add folder dialog when add button is clicked", async () => {
    const wrapper = createWrapper({}, store, router);

    expect(wrapper.vm.showAddFolderDialog).toBe(false);

    const addButton = wrapper.find('[data-test="dashboard-folder-move-new-add"]');
    await addButton.trigger("click");

    expect(wrapper.vm.showAddFolderDialog).toBe(true);
  });

  it("should emit folder-selected when selectedFolder changes", async () => {
    const wrapper = createWrapper({}, store, router);

    // selectedFolder is now a primitive string id; the watcher emits the
    // backward-compatible {label, value} object to listeners.
    wrapper.vm.selectedFolder = "folder1";
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("folder-selected")).toBeTruthy();
    expect(wrapper.emitted("folder-selected")!.at(-1)).toEqual([
      { label: "Folder 1", value: "folder1" },
    ]);
  });

  it("should select default folder initially", () => {
    const wrapper = createWrapper({}, store, router);

    // selectedFolder is a primitive id string, not an option object.
    expect(wrapper.vm.selectedFolder).toBe("default");
  });

  it("should select active folder if provided", () => {
    const wrapper = createWrapper({ activeFolderId: "folder1" }, store, router);

    expect(wrapper.vm.selectedFolder).toBe("folder1");
  });

  it("follows an activeFolderId that changes after mount", async () => {
    const wrapper = createWrapper({ activeFolderId: "default" }, store, router);

    await wrapper.setProps({ activeFolderId: "folder2" });

    expect(wrapper.vm.selectedFolder).toBe("folder2");
    expect(wrapper.emitted("folder-selected")!.at(-1)).toEqual([
      { label: "Folder 2", value: "folder2" },
    ]);
  });

  it("keeps a just-created folder when the parent passes it back before the list has it", async () => {
    const wrapper = createWrapper({ activeFolderId: "default" }, store, router);

    await wrapper.vm.updateFolderList({ data: { name: "New Folder", folderId: "newFolder123" } });
    await wrapper.setProps({ activeFolderId: "newFolder123" });

    expect(wrapper.vm.selectedFolder).toBe("newFolder123");
  });

  it("should update folder list after adding new folder", async () => {
    const wrapper = createWrapper({}, store, router);

    const newFolder = {
      data: { name: "New Folder", folderId: "newFolder123" },
    };
    await wrapper.vm.updateFolderList(newFolder);

    expect(wrapper.vm.showAddFolderDialog).toBe(false);
    expect(wrapper.vm.selectedFolder).toBe("newFolder123");
  });

  it("should handle null newFolder data gracefully", async () => {
    const wrapper = createWrapper({}, store, router);

    const currentFolder = wrapper.vm.selectedFolder;
    await wrapper.vm.updateFolderList(null);

    expect(wrapper.vm.showAddFolderDialog).toBe(false);
    expect(wrapper.vm.selectedFolder).toEqual(currentFolder);
  });

  it("should show folder options from store", () => {
    createWrapper({}, store, router);

    const folders = store.state.organizationData.folders;
    expect(folders).toHaveLength(3);
    expect(folders[0].name).toBe("default");
  });

  it("should handle activeFolderId as null", () => {
    const wrapper = createWrapper({ activeFolderId: null }, store, router);

    expect(wrapper.vm.selectedFolder).toBe("default");
  });

  // ── ODrawer migration coverage ─────────────────────────────────────────

  describe("ODrawer Prop Forwarding", () => {
    it("should render the ODrawer wrapper", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.exists()).toBe(true);
    });

    it("should forward open=false to ODrawer initially", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("open")).toBe(false);
    });

    it("should forward open=true to ODrawer when the add folder button is clicked", async () => {
      const wrapper = createWrapper({}, store, router);

      await wrapper.find('[data-test="dashboard-folder-move-new-add"]').trigger("click");

      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("open")).toBe(true);
    });

    it("should forward the localized title to ODrawer", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("title")).toBe(i18n.global.t("common.addFolder"));
    });

    it("should forward size=sm to ODialog", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("size")).toBe("sm");
    });

    it("should forward the localized save label to ODrawer primary button", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("primaryButtonLabel")).toBe(i18n.global.t("dashboard.save"));
    });

    it("should forward the localized cancel label to ODrawer secondary button", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("secondaryButtonLabel")).toBe(i18n.global.t("dashboard.cancel"));
    });

    it("should attach the data-test attribute on the ODrawer", () => {
      const wrapper = createWrapper({}, store, router);
      const drawer = wrapper.find('[data-test="dashboard-folder-move-dialog"]');
      expect(drawer.exists()).toBe(true);
    });
  });

  describe("ODrawer Event Wiring", () => {
    it("should close the drawer when ODrawer emits click:secondary", async () => {
      const wrapper = createWrapper({}, store, router);

      // open it first
      await wrapper.find('[data-test="dashboard-folder-move-new-add"]').trigger("click");
      expect(wrapper.vm.showAddFolderDialog).toBe(true);

      const drawer = wrapper.findComponent(ODialogStub);
      await drawer.vm.$emit("click:secondary");

      expect(wrapper.vm.showAddFolderDialog).toBe(false);
    });

    it("should pass form-id to ODialog for native form submission", async () => {
      const wrapper = createWrapper({}, store, router);

      // open the drawer so the AddFolder ref is mounted
      await wrapper.find('[data-test="dashboard-folder-move-new-add"]').trigger("click");

      const drawer = wrapper.findComponent(ODialogStub);
      expect(drawer.props("formId")).toBe("add-folder-dashboards-form");
    });

    it("should safely handle click:primary when the AddFolder ref is null (optional chaining)", async () => {
      const wrapper = createWrapper({}, store, router);

      // Force the ref to null to simulate the closed-drawer state. The
      // component uses `addFolderRef?.submit()` so this must not throw.
      wrapper.vm.addFolderRef = null;
      await wrapper.vm.$nextTick();

      const drawer = wrapper.findComponent(ODialogStub);
      expect(() => drawer.vm.$emit("click:primary")).not.toThrow();
    });
  });

  describe("Drawer slot content", () => {
    it("should render the AddFolder component inside the drawer with edit-mode=false", () => {
      const wrapper = createWrapper({}, store, router);
      const addFolder = wrapper.findComponent(AddFolderStub);
      expect(addFolder.exists()).toBe(true);
      expect(addFolder.props("editMode")).toBe(false);
    });

    it("should call updateFolderList when AddFolder emits update:modelValue", async () => {
      const wrapper = createWrapper({}, store, router);

      // ensure drawer is open
      wrapper.vm.showAddFolderDialog = true;
      await wrapper.vm.$nextTick();

      const addFolder = wrapper.findComponent(AddFolderStub);
      await addFolder.vm.$emit("update:modelValue", {
        data: { name: "Brand New", folderId: "brand-new" },
      });

      expect(wrapper.vm.showAddFolderDialog).toBe(false);
      expect(wrapper.vm.selectedFolder).toBe("brand-new");
    });
  });

  describe("disabled prop", () => {
    it("locks the folder select and the new-folder button when disabled", () => {
      const wrapper = createWrapper({ disabled: true }, store, router);

      expect(wrapper.findComponent(OSelect).props("disabled")).toBe(true);
      expect(
        wrapper.find('[data-test="dashboard-folder-move-new-add"]').attributes("disabled"),
      ).toBeDefined();
    });

    it("leaves both controls enabled by default", () => {
      const wrapper = createWrapper({}, store, router);

      expect(wrapper.findComponent(OSelect).props("disabled")).toBe(false);
      expect(
        wrapper.find('[data-test="dashboard-folder-move-new-add"]').attributes("disabled"),
      ).toBeUndefined();
    });

    it("shows no folder and locks both controls while the folder list loads", async () => {
      const wrapper = createWrapper({ activeFolderId: "folder1", loading: true }, store, router);
      const select = wrapper.findComponent(OSelect);

      expect(select.props("loading")).toBe(true);
      expect(select.props("disabled")).toBe(true);
      expect(select.props("modelValue")).toBeUndefined();
      expect(
        wrapper.find('[data-test="dashboard-folder-move-new-add"]').attributes("disabled"),
      ).toBeDefined();

      await wrapper.setProps({ loading: false });

      expect(select.props("modelValue")).toBe("folder1");
      expect(select.props("disabled")).toBe(false);
    });
  });

  describe("Reactive folder list", () => {
    it("should refresh selectedFolder when the store folders list changes and current id no longer exists", async () => {
      const wrapper = createWrapper({ activeFolderId: "folder1" }, store, router);

      expect(wrapper.vm.selectedFolder).toBe("folder1");

      // mutate folders so 'folder1' is no longer present — should fall back
      // to the default placeholder.
      store.state.organizationData.folders = [{ name: "Folder 2", folderId: "folder2" }];
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.selectedFolder).toBe("default");
    });

    it("computedStyle returns an empty string", () => {
      const wrapper = createWrapper({}, store, router);
      expect(wrapper.vm.computedStyle).toBe("");
    });
  });
});
