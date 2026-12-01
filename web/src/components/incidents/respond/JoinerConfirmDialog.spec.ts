import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import type { IncidentCurrentAttempt } from "@/services/incidents";
import JoinerConfirmDialog from "./JoinerConfirmDialog.vue";

const now = Date.parse("2026-11-30T14:13:00Z");
const attempt: IncidentCurrentAttempt = {
  attempt_id: "attempt-1",
  applied_by: null,
  at: (now - 60_000) * 1_000,
  summary: null,
  check_at: null,
  value: 11.2,
};

it.each([
  [{ kind: "rollback", unit: "%" }, "Priya recorded a rollback 1 min ago · now 11.2%"],
  [{}, "Priya recorded a fix 1 min ago · now 11.2"],
] as const)("shows the current attempt kind and unit when supplied (%j)", (fields, text) => {
  const wrapper = mount(JoinerConfirmDialog, {
    props: {
      attempt: { ...attempt, ...fields },
      name: "Priya",
      kind: "failover",
      action: "fail over",
      now,
      timezone: "UTC",
      phone: false,
      busy: false,
    },
    global: { stubs: { ODialog: { template: "<div><slot /></div>" } } },
  });
  try {
    expect(wrapper.get("p").text()).toBe(text);
  } finally {
    wrapper.unmount();
  }
});
