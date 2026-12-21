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
//
// AddRole is migrated to OForm + Zod (AddRole.schema.ts). These tests mount the
// REAL <OForm> (only ODialog is stubbed) so the schema actually gates the submit.
// They assert behavior (validation + service call + emits), not removed internals
// (showNameError / isValidRoleName / nameErrorMessage / the disabled gate).

import { mount, flushPromises } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import AddRole from "@/components/iam/roles/AddRole.vue";
import { JOB_PRESETS } from "@/components/iam/roles/jobPresets";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    createRole: vi.fn(),
    updateRole: vi.fn(),
  });
});

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";

vi.mock("@/services/reodotdev_analytics", () => ({
  useReo: () => ({ track: vi.fn() }),
}));

const { mockToast } = vi.hoisted(() => ({
  mockToast: vi.fn(),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

const ODialogStub = {
  name: "ODialog",
  props: ["open", "size", "title", "primaryButtonLabel", "secondaryButtonLabel", "formId"],
  emits: ["update:open", "click:primary", "click:secondary"],
  template: `
    <div data-test-stub="o-dialog" :data-open="open" :data-title="title" :data-form-id="formId">
      <div data-test-stub="o-dialog-body"><slot /></div>
      <div data-test-stub="o-dialog-footer">
        <slot name="footer" />
        <button
          v-if="secondaryButtonLabel"
          data-test="o-dialog-secondary-btn"
          @click="$emit('click:secondary')"
        >{{ secondaryButtonLabel }}</button>
        <button
          v-if="primaryButtonLabel"
          data-test="o-dialog-primary-btn"
          @click="$emit('click:primary')"
        >{{ primaryButtonLabel }}</button>
      </div>
    </div>
  `,
  inheritAttrs: false,
};

function mountComp(props: Record<string, any> = {}) {
  return mount(AddRole, {
    global: {
      plugins: [store, i18n],
      stubs: { ODialog: ODialogStub },
    },
    props: {
      open: true,
      role: null,
      org_identifier: "test-org",
      ...props,
    },
  });
}

const getForm = (wrapper: any) => wrapper.findComponent({ name: "OForm" });
const getNameInput = (wrapper: any) =>
  wrapper.find('[data-test="add-role-rolename-input-btn"] input');

const submitForm = async (wrapper: any) => {
  await getForm(wrapper).vm.form.handleSubmit();
  await flushPromises();
};

describe("AddRole", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    wrapper = mountComp();
  });

  afterEach(() => {
    try {
      wrapper?.unmount();
    } catch {
      // teleported components can throw during unmount in jsdom
    }
  });

  describe("rendering", () => {
    it("renders the dialog and role name input", () => {
      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test="add-role-section"]').exists()).toBe(true);
      expect(getNameInput(wrapper).exists()).toBe(true);
    });

    it("wires the OForm to the dialog via form-id", () => {
      expect(getForm(wrapper).exists()).toBe(true);
      expect(wrapper.find('[data-test-stub="o-dialog"]').attributes("data-form-id")).toBe(
        "add-role-form",
      );
    });

    it("passes a Zod schema to OForm", () => {
      expect(getForm(wrapper).props("schema")).toBeDefined();
    });

    it("seeds blank default-values in create mode", () => {
      expect(getForm(wrapper).props("defaultValues")).toEqual({
        name: "",
        startFrom: "custom",
      });
    });

    it("seeds the role name when a role prop is provided", () => {
      const w = mountComp({ role: { name: "existing_role" } });
      expect(getForm(w).props("defaultValues")).toEqual({
        name: "existing_role",
        startFrom: "custom",
      });
      w.unmount();
    });

    it("offers every start-from preset in one dropdown, the RUM presets included", () => {
      const select = wrapper.findComponent({ name: "OSelect" });
      expect(select.exists()).toBe(true);
      expect(wrapper.findAll('[type="radio"], [role="radio"]')).toHaveLength(0);
      expect((select.props("options") as { value: string }[]).map((o) => o.value)).toEqual([
        "custom",
        "readonly",
        "dbm",
        "k8s",
        "rum_viewer",
        "rum_editor",
        ...JOB_PRESETS.map((preset) => preset.id),
      ]);
      const labels = (select.props("options") as { label: string }[]).map((o) => o.label);
      expect(labels).toContain(i18n.global.t("iam.role.startFrom.rum_viewer"));
      expect(labels).toContain(i18n.global.t("iam.role.startFrom.rum_editor"));
    });

    it("preserves the maxlength attribute on the input", () => {
      expect(getNameInput(wrapper).attributes("maxlength")).toBe("100");
    });

    it("shows the start-from presets", () => {
      expect(wrapper.find('[data-test="add-role-start-from-section"]').exists()).toBe(true);
    });

    it("lists the Security presets, so a SOC role can start from one", () => {
      const values = (
        wrapper.findComponent({ name: "OSelect" }).props("options") as { value: string }[]
      ).map((o) => o.value);
      for (const id of ["security_viewer", "soc_analyst", "detection_engineer", "security_admin"]) {
        expect(values).toContain(id);
      }
    });

    it("opens on the preset a deep link names, and on custom for an unknown one", () => {
      const linked = mountComp({ startFrom: "soc_analyst" });
      expect(linked.findComponent({ name: "OSelect" }).props("modelValue")).toBe("soc_analyst");
      linked.unmount();
      const unknown = mountComp({ startFrom: "nope" });
      expect(unknown.findComponent({ name: "OSelect" }).props("modelValue")).toBe("custom");
      unknown.unmount();
    });

    it("starts the dropdown on the custom preset", () => {
      expect(wrapper.findComponent({ name: "OSelect" }).props("modelValue")).toBe("custom");
      expect(wrapper.find('[data-test="add-role-start-from-select"]').text()).toContain(
        i18n.global.t("iam.role.startFrom.custom"),
      );
    });

    it("keeps Save enabled (R3 — no disabled gate)", () => {
      const saveBtn = wrapper.find('[data-test="o-dialog-primary-btn"]');
      expect(saveBtn.attributes("disabled")).toBeUndefined();
    });

    it("renders the dialog title", () => {
      expect(wrapper.find('[data-test-stub="o-dialog"]').attributes("data-title")).toBeTruthy();
    });

    it("reflects the open prop on the dialog and defaults it to false", async () => {
      expect(wrapper.find('[data-test-stub="o-dialog"]').attributes("data-open")).toBe("true");
      await wrapper.setProps({ open: false });
      expect(wrapper.find('[data-test-stub="o-dialog"]').attributes("data-open")).toBe("false");

      const w = mount(AddRole, {
        global: { plugins: [store, i18n], stubs: { ODialog: ODialogStub } },
      });
      expect(w.props("open")).toBe(false);
      w.unmount();
    });
  });

  describe("schema validation (real OForm)", () => {
    it("does not validate before the first submit", async () => {
      await getNameInput(wrapper).setValue("invalid name");
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it("blocks submit and does NOT call createRole when name is empty", async () => {
      const { createRole } = await import("@/services/iam");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(false);
      expect(createRole).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain("Role name is required.");
    });

    it("blocks submit for a name with invalid characters (restored regex rule)", async () => {
      const { createRole } = await import("@/services/iam");
      await getNameInput(wrapper).setValue("invalid role!");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(false);
      expect(createRole).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain(
        "Use letters, numbers and underscores only, without spaces.",
      );
    });

    it("submits and calls createRole once when the name is valid", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(true);
      expect(createRole).toHaveBeenCalledTimes(1);
      expect(createRole).toHaveBeenCalledWith(
        "test_role",
        store.state.selectedOrganization.identifier,
      );
    });

    it("trims the submitted name", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

      await getNameInput(wrapper).setValue("  test_role  ");
      await submitForm(wrapper);

      expect(createRole).toHaveBeenCalledWith(
        "test_role",
        store.state.selectedOrganization.identifier,
      );
    });

    it("blocks submit when the name exceeds 100 characters (restored max rule)", async () => {
      const { createRole } = await import("@/services/iam");
      // maxlength caps typing, so set the value directly to exercise the schema.
      getForm(wrapper).vm.form.setFieldValue("name", "a".repeat(101));
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(false);
      expect(createRole).not.toHaveBeenCalled();
    });
  });

  describe("role creation behavior", () => {
    it("tracks role_created once the role is created", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(analytics.track).toHaveBeenCalledWith("role_created");
    });

    it("does not track role_created when creation fails", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockRejectedValue({ response: { status: 400, data: {} } });
      vi.mocked(analytics.track).mockClear();

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(createRole).toHaveBeenCalled();
      expect(analytics.track).not.toHaveBeenCalled();
    });

    it("emits update:open(false) + added:role and shows success toast on success", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(wrapper.emitted("added:role")).toBeTruthy();
      const updateOpen = wrapper.emitted("update:open");
      expect(updateOpen[updateOpen.length - 1]).toEqual([false]);
      expect(mockToast).toHaveBeenCalledWith({
        message: 'Role "test_role" Created Successfully!',
        variant: "success",
      });
    });

    it("emits startFrom: custom by default", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(wrapper.emitted("added:role")[0]).toEqual([
        { role_name: "test_role", startFrom: "custom" },
      ]);
    });

    it("emits startFrom: k8s when the Kubernetes-viewer preset is selected", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

      await getNameInput(wrapper).setValue("k8s_role");
      getForm(wrapper).vm.form.setFieldValue("startFrom", "k8s");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(true);
      expect(wrapper.emitted("added:role")[0]).toEqual([
        { role_name: "k8s_role", startFrom: "k8s" },
      ]);
    });

    it.each(["k8s", "rum_viewer", "rum_editor"])(
      "emits startFrom: %s when it is picked from the dropdown",
      async (preset) => {
        const { createRole } = await import("@/services/iam");
        vi.mocked(createRole).mockResolvedValue({ data: {} } as any);

        await getNameInput(wrapper).setValue("picked");
        wrapper.findComponent({ name: "OSelect" }).vm.$emit("update:modelValue", preset);
        await flushPromises();
        await submitForm(wrapper);

        expect(wrapper.emitted("added:role")[0]).toEqual([
          { role_name: "picked", startFrom: preset },
        ]);
      },
    );

    it("shows an error toast on a non-403 failure and does not emit added:role", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockRejectedValue({
        response: { status: 400, data: { message: "Role exists" } },
      });

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(mockToast).toHaveBeenCalledWith({
        message: "Role exists",
        variant: "error",
      });
      expect(wrapper.emitted("added:role")).toBeFalsy();
    });

    it("falls back to its own message when a 400 carries none, and still stays on the dialog", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockRejectedValue({ response: { status: 400, data: {} } });

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).toHaveBeenCalledWith({
        message: "Could not create the role.",
        variant: "error",
      });
      expect(wrapper.emitted("added:role")).toBeFalsy();
      expect(wrapper.emitted("update:open")).toBeFalsy();
    });

    it("blocks a name already in the loaded role list before calling the server", async () => {
      const { createRole } = await import("@/services/iam");
      wrapper.unmount();
      wrapper = mountComp({ existingRoles: ["Admin", "Viewer"] });

      await getNameInput(wrapper).setValue(" Viewer ");
      await submitForm(wrapper);

      expect(createRole).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain("A role with this name already exists.");
      expect(wrapper.emitted("added:role")).toBeFalsy();
    });

    it("lets a name that is not in the loaded list through", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockResolvedValue({ data: {} });
      wrapper.unmount();
      wrapper = mountComp({ existingRoles: ["Admin"] });

      await getNameInput(wrapper).setValue("Auditor");
      await submitForm(wrapper);

      expect(createRole).toHaveBeenCalledWith(
        "Auditor",
        store.state.selectedOrganization.identifier,
      );
    });

    it("does not show an error toast for a 403 failure", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockRejectedValue({ response: { status: 403 } });

      await getNameInput(wrapper).setValue("test_role");
      await submitForm(wrapper);

      expect(mockToast).not.toHaveBeenCalled();
    });

    it("retains the entered name after a failed save (form not reset on error)", async () => {
      const { createRole } = await import("@/services/iam");
      vi.mocked(createRole).mockRejectedValue({
        response: { status: 500, data: { message: "x" } },
      });

      await getNameInput(wrapper).setValue("keep_me");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.values.name).toBe("keep_me");
      expect(wrapper.emitted("added:role")).toBeFalsy();
    });
  });

  describe("dialog interactions", () => {
    it("emits update:open(false) when cancel is clicked", async () => {
      await wrapper.find('[data-test="o-dialog-secondary-btn"]').trigger("click");
      const emitted = wrapper.emitted("update:open");
      expect(emitted[emitted.length - 1]).toEqual([false]);
    });

    it("re-emits update:open from the dialog's update:open event", async () => {
      await wrapper.findComponent(ODialogStub).vm.$emit("update:open", false);
      const emitted = wrapper.emitted("update:open");
      expect(emitted[emitted.length - 1]).toEqual([false]);
    });
  });
});
