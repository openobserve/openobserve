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

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import i18n from "@/locales";
import RunFeedbackDialog from "./RunFeedbackDialog.vue";

const ODialogStub = {
  template: "<div><slot /><slot name='footer' /></div>",
};

function mountDialog(props: Partial<InstanceType<typeof RunFeedbackDialog>["$props"]> = {}) {
  return mount(RunFeedbackDialog, {
    props: { mode: "feedback", verdict: null, canRerun: true, ...props },
    global: { plugins: [i18n], stubs: { ODialog: ODialogStub } },
  });
}

describe("RunFeedbackDialog", () => {
  it("requires the viewer to choose a verdict before saving", async () => {
    const wrapper = mountDialog();
    const save = wrapper.get('[data-test="run-feedback-save"]');

    expect(wrapper.find('[role="radio"][aria-checked="true"]').exists()).toBe(false);
    expect(save.attributes("disabled")).toBeDefined();
    await wrapper.getComponent(ORadioGroup).vm.$emit("update:modelValue", "cannot_tell");
    await save.trigger("click");

    expect(wrapper.emitted("save")).toEqual([[{ verdict: "cannot_tell", rerun: false }]]);
  });

  it.each([
    ["run-feedback-save", false],
    ["run-feedback-save-and-rerun", true],
  ])("submits the viewer's correction through %s", async (button, rerun) => {
    const wrapper = mountDialog({ verdict: "partly" });
    expect(
      wrapper.get('[data-test="run-feedback-save-and-rerun"]').attributes("disabled"),
    ).toBeDefined();

    await wrapper.get("textarea").setValue("  Check the health check restarts.  ");
    await wrapper.getComponent(OToggleGroup).vm.$emit("update:modelValue", "genuine_defect");
    await wrapper.get(`[data-test="${button}"]`).trigger("click");

    expect(wrapper.emitted("save")).toEqual([
      [
        {
          verdict: "partly",
          causeClass: "genuine_defect",
          text: "Check the health check restarts.",
          rerun,
        },
      ],
    ]);
    expect(wrapper.emitted("confirm")).toBeUndefined();
  });

  it("confirms the prefilled cause through a separate action", async () => {
    const wrapper = mountDialog({
      mode: "confirm",
      causeClass: "dependency_failure",
      text: "The upstream timed out.",
    });

    expect(wrapper.findComponent(ORadioGroup).exists()).toBe(false);
    expect(wrapper.find('[data-test="run-feedback-save-and-rerun"]').exists()).toBe(false);
    expect(wrapper.get("textarea").element.value).toBe("The upstream timed out.");
    await wrapper.get('[data-test="incident-confirm-cause-save"]').trigger("click");

    expect(wrapper.emitted("confirm")).toEqual([
      [{ cause_class: "dependency_failure", cause_text: "The upstream timed out." }],
    ]);
    expect(wrapper.emitted("save")).toBeUndefined();
  });
});
