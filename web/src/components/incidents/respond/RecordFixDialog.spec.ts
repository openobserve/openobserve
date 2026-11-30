import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import OInput from "@/lib/forms/Input/OInput.vue";
import type { IncidentDefaultRecoveryCondition } from "@/services/incidents";
import RecordFixDialog from "./RecordFixDialog.vue";

const preview: IncidentDefaultRecoveryCondition = {
  state: "ready",
  expect_effect_secs: 900,
  volume_floor_pct: 50,
  scopes: 1,
  signal: { kind: "traces_red", ref: "orders" },
  comparator: "gt",
  unit: "%",
  recover_threshold: 1,
  alert_threshold: 2,
};

function render(condition?: IncidentDefaultRecoveryCondition) {
  return mount(RecordFixDialog, {
    props: { preview: condition, now: 1_700_000_000_000, timezone: "UTC" },
    global: { stubs: { DialogPortal: { template: "<slot />" } } },
  });
}

it("sends edited thresholds and timing after the editor is collapsed", async () => {
  const wrapper = render(preview);
  try {
    await wrapper.get("textarea").setValue("Rolled back checkout");
    const edit = wrapper.get('button[aria-expanded="false"]');
    await edit.trigger("click");
    const [recover, alert, minutes] = wrapper.findAllComponents(OInput);
    recover.vm.$emit("update:modelValue", 0.5);
    alert.vm.$emit("update:modelValue", 1.5);
    minutes.vm.$emit("update:modelValue", 20);
    await edit.trigger("click");
    expect(wrapper.text()).toContain("Server error rate (5xx) under 0.5%");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("record")?.[0]).toEqual([
      {
        summary: "Rolled back checkout",
        kind: "fix",
        watch: { recover_threshold: 0.5, alert_threshold: 1.5 },
        expect_effect_secs: 1_200,
      },
    ]);
  } finally {
    wrapper.unmount();
  }
});

it("shows a late preview’s timing and only sends an explicit effect edit", async () => {
  const wrapper = render();
  try {
    await wrapper.get("textarea").setValue("Rolled back checkout");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("record")?.[0]?.[0]).toMatchObject({ expect_effect_secs: undefined });

    await wrapper.setProps({ preview });
    expect(wrapper.text()).toContain("Expect effect within 15 min");
    await wrapper.get('button[aria-expanded="false"]').trigger("click");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("record")?.[1]?.[0]).toMatchObject({
      expect_effect_secs: undefined,
      watch: undefined,
    });
  } finally {
    wrapper.unmount();
  }
});
