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
import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import OnCallResolveCauseForm from "@/components/oncall/OnCallResolveCauseForm.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import IncidentResolveDialog from "./IncidentResolveDialog.vue";
import { byTest } from "./incidentHeader.fixtures";

describe("IncidentResolveDialog", () => {
  let wrapper: VueWrapper;

  const openDialog = async (props = {}) => {
    wrapper = mount(IncidentResolveDialog, {
      props: { open: false, ...props },
      global: { plugins: [i18n, store] },
      attachTo: document.body,
    });
    await wrapper.setProps({ open: true });
    await flushPromises();
  };
  const primary = () => byTest("o-dialog-primary-btn") as HTMLButtonElement;
  const pickCause = async (cause = "genuine_defect") => {
    wrapper.findComponent(OSelect).vm.$emit("update:modelValue", cause);
    await flushPromises();
  };
  const write = async (note: string) => {
    wrapper.findComponent(OTextarea).vm.$emit("update:modelValue", note);
    await flushPromises();
  };
  const confirm = async () => {
    primary().click();
    await flushPromises();
  };

  afterEach(() => {
    wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("needs a cause, and the note is optional", async () => {
    await openDialog();
    expect(document.body.textContent).toContain("Resolve incident?");
    expect(primary().disabled).toBe(true);

    await pickCause();
    expect(primary().disabled).toBe(false);
    await write("   ");
    await confirm();
    expect(wrapper.emitted("resolve")).toEqual([[{ cause: "genuine_defect" }]]);
  });

  it("marks the cause as required and starts on it", async () => {
    await openDialog();
    expect(wrapper.findComponent(OSelect).props("required")).toBe(true);
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("combobox"));
    expect(wrapper.findComponent(OSelect).element.contains(document.activeElement)).toBe(true);
  });

  it("says what saving the cause does here, and pages keep their own words", async () => {
    await openDialog();
    const form = wrapper.findComponent(OnCallResolveCauseForm);
    expect(form.findComponent(OTooltip).props("content")).toBe(
      i18n.global.t("alerts.incidents.v8.header.resolveCauseHint"),
    );
    const { hint: _hint, ...props } = form.props();
    const page = mount(OnCallResolveCauseForm, { props, global: { plugins: [i18n, store] } });
    expect(page.findComponent(OTooltip).props("content")).toBe(
      i18n.global.t("oncall.resolveCauseHint"),
    );
    page.unmount();
  });

  it("sends the trimmed note", async () => {
    await openDialog();
    await pickCause();
    await write(" rolled back ");
    await confirm();
    expect(wrapper.emitted("resolve")).toEqual([
      [{ cause: "genuine_defect", note: "rolled back" }],
    ]);
  });

  it("refuses a note the server would refuse", async () => {
    await openDialog();
    await pickCause();
    await write("x".repeat(2001));
    expect(primary().disabled).toBe(true);
    expect(byTest("incident-resolve-note-error")!.textContent).toContain("2000");
    await write("x".repeat(2000));
    expect(primary().disabled).toBe(false);
  });

  it("fills the note from the AI's likely cause, only when there is one", async () => {
    await openDialog({ suggestedCause: "A new image uses more memory." });
    byTest("incident-resolve-use-ai-cause")!.click();
    await flushPromises();
    expect(wrapper.findComponent(OTextarea).props("modelValue")).toBe(
      "A new image uses more memory.",
    );
    await wrapper.setProps({ suggestedCause: null });
    expect(byTest("incident-resolve-use-ai-cause")).toBeNull();
  });

  it("starts empty each time, and sends once while it saves", async () => {
    await openDialog();
    await pickCause();
    await write("first");
    await wrapper.setProps({ submitting: true });
    wrapper.findComponent(ODialog).vm.$emit("click:primary");
    expect(wrapper.emitted("resolve")).toBeUndefined();

    await wrapper.setProps({ open: false, submitting: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(primary().disabled).toBe(true);
    expect(wrapper.findComponent(OTextarea).props("modelValue")).toBe("");
  });

  it("closes on cancel", async () => {
    await openDialog();
    byTest("o-dialog-secondary-btn")!.click();
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });

  it("sends a security case to its own page, which asks for the verdict", async () => {
    await openDialog({ isSecurityCase: true });
    expect(byTest("incident-resolve-case")!.textContent).toContain("verdict");
    expect(wrapper.findComponent(OSelect).exists()).toBe(false);
    await confirm();
    expect(wrapper.emitted("open-case")).toHaveLength(1);
    expect(wrapper.emitted("resolve")).toBeUndefined();
  });
});
