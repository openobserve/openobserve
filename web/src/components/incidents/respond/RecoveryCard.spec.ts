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
const budgetRefusal: IncidentEvent<"FixApplied"> = {
  type: "FixApplied",
  timestamp: 3,
  data: {
    attempt_id: "attempt-1",
    summary: "Roll back the deployment",
    kind: "rollback",
    actor: "responder",
    watch_refused: "budget",
    watch_cap: 5,
    watch_limit: "attempt",
  },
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
    expect(state()).toMatch(
      /Recovery watch limit for this fix reached \(5\) · cancel one or\s+merge/,
    );
    await wrapper.get('[data-test="incident-recovery-merge"]').trigger("click");
    expect(wrapper.emitted("merge")).toHaveLength(1);

    await wrapper.setProps({ mergeAvailable: false });
    expect(state()).toBe("Recovery watch limit for this fix reached (5) · cancel one");
    expect(wrapper.find('[data-test="incident-recovery-merge"]').exists()).toBe(false);

    await wrapper.setProps({
      events: [
        { ...budgetRefusal, data: { ...budgetRefusal.data, watch_cap: 24, watch_limit: "org" } },
      ],
    });
    expect(state()).toBe("Recovery watch limit reached (24) · cancel one");

    await wrapper.setProps({
      events: [
        {
          ...budgetRefusal,
          data: { ...budgetRefusal.data, watch_cap: undefined, watch_limit: undefined },
        },
      ],
    });
    expect(state()).toBe("Recovery watch limit reached · cancel one");

    await wrapper.setProps({ incident: { ...incident, fix_attempt_id: "attempt-2" } });
    expect(state()).toContain("No recovery signal");
    wrapper.unmount();
  });
});
