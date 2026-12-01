import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { Incident, IncidentEvent } from "@/services/incidents";
import RecoveryCard from "./RecoveryCard.vue";

const incident: Incident = {
  id: "incident-1",
  org_id: "org",
  status: "acknowledged",
  phase: "open",
  severity: "P2",
  first_alert_at: 1,
  last_alert_at: 2,
  created_at: 1,
  updated_at: 3,
  fix_attempt_id: "attempt-1",
  alert_count: 1,
  rca: null,
};
const budgetRefusal: IncidentEvent = {
  type: "FixApplied",
  timestamp: 3,
  data: { attempt_id: "attempt-1", watch_refused: "budget" },
};

describe("Recovery watch budget", () => {
  it("opens merge when the current watch was refused for budget", async () => {
    const wrapper = mount(RecoveryCard, {
      props: {
        org: "org",
        incident,
        layout: { state: "footer", held: false },
        now: 1,
        timezone: "UTC",
        events: [budgetRefusal],
        mergeAvailable: true,
      },
    });
    const state = () => wrapper.get('[data-test="incident-recovery-state"]').text();
    expect(state()).toMatch(/Recovery watch limit reached \(50\) · cancel one or\s+merge/);
    await wrapper.get('[data-test="incident-recovery-merge"]').trigger("click");
    expect(wrapper.emitted("merge")).toHaveLength(1);

    await wrapper.setProps({ mergeAvailable: false });
    expect(state()).toBe("Recovery watch limit reached (50) · cancel one");
    expect(wrapper.find('[data-test="incident-recovery-merge"]').exists()).toBe(false);

    await wrapper.setProps({ incident: { ...incident, fix_attempt_id: "attempt-2" } });
    expect(state()).toContain("No recovery signal");
    wrapper.unmount();
  });
});
