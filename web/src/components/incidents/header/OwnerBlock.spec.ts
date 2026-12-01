import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import type { Incident, IncidentEvent } from "@/services/incidents";
import type { OnCallResponse } from "@/ts/interfaces/oncall";
import OwnerBlock from "./OwnerBlock.vue";

const { response } = vi.hoisted(() => ({ response: vi.fn() }));
vi.mock("@/services/oncall.queries", () => ({
  oncallTeamsQuery: () => ({ queryKey: ["owner-test-teams"], queryFn: async () => [] }),
  responseQuery: (org: string, id: string) => ({ queryKey: [org, id], queryFn: response }),
  responseProgressQuery: (org: string, id: string) => ({
    queryKey: [org, "progress", id],
    queryFn: async () => ({
      fired: [{ after_micros: 0 }, { after_micros: 300_000_000 }],
    }),
  }),
}));
vi.mock("@/composables/useOrgUserNames", () => ({
  useOrgUserNames: () => ({ nameOf: (email: string) => email.split("@")[0] }),
}));

const now = Date.UTC(2026, 10, 30, 14, 11);
const at = (now - 360_000) * 1000;
const incident: Incident = {
  id: "owner-test",
  org_id: "test-org",
  status: "open",
  phase: "open",
  severity: "P2",
  first_alert_at: at,
  last_alert_at: at,
  alert_count: 1,
  created_at: at,
  updated_at: at,
  rca: null,
};
const page: OnCallResponse = {
  id: "page",
  org_id: "test-org",
  team_id: null,
  subject: { subject_type: "incident", source_id: incident.id, firing: 1 },
  priority: 2,
  state: "triggered",
  opened_at: at,
  responder_role: "owner",
};
const assignment: IncidentEvent = {
  type: "AssignmentChanged",
  timestamp: at,
  data: { to: "Priya@example.com", via: "ack" },
};

function render(fields: Partial<InstanceType<typeof OwnerBlock>["$props"]> = {}) {
  return mount(OwnerBlock, {
    props: {
      org: incident.org_id,
      incident,
      viewer: "Priya@example.com",
      now,
      timezone: "UTC",
      ...fields,
    },
    global: {
      stubs: {
        ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
        ODropdownItem: { template: "<div><slot /></div>" },
      },
    },
  });
}

it("shows an unacknowledged page's age and reached escalation level", async () => {
  const wrapper = render({ responses: [{ ...page, id: "escalated" }] });
  await flushPromises();
  expect(wrapper.get('[data-test="incident-owner-lead"]').text()).toContain(
    "Unacknowledged 6m · escalated to level 2",
  );
  wrapper.unmount();
});

it("attributes a Slack acknowledgement to its response entry", async () => {
  response.mockResolvedValue({
    events: [{ kind: "ack", actor: "Priya@example.com", channel: "slack", at }],
  });
  const wrapper = render({
    incident: { ...incident, status: "acknowledged", assigned_to: "Priya@example.com" },
    responses: [{ ...page, id: "slack-owned", state: "acknowledged", acked_at: at }],
  });
  await flushPromises();
  expect(wrapper.get('[data-test="incident-owner-lead"]').text()).toContain("Acked in Slack 14:05");
  expect(wrapper.find('[data-test="incident-take-over-item"]').exists()).toBe(false);
  wrapper.unmount();
});

it("shows when ownership was taken and offers takeover to a different viewer", async () => {
  const wrapper = render({
    incident: { ...incident, status: "acknowledged", assigned_to: "Priya@example.com" },
    events: [assignment],
    viewer: "Marcus@example.com",
  });
  expect(wrapper.get('[data-test="incident-owner-lead"]').text()).toContain("Owned 14:05");
  expect(wrapper.get('[data-test="incident-take-over-item"]').text()).toBe("Take over");
  wrapper.unmount();
});

it("shows the restarted escalation ahead of an earlier assignment", async () => {
  const wrapper = render({
    incident: { ...incident, assigned_to: "Priya@example.com" },
    events: [assignment],
    responses: [
      { ...page, id: "acknowledged", state: "acknowledged", acked_at: at },
      { ...page, id: "relapse", opened_at: at - 600_000_000, ladder_anchor: at },
    ],
  });
  await flushPromises();
  const lead = wrapper.get('[data-test="incident-owner-lead"]');
  expect(lead.text()).toContain("Unacknowledged 6m · escalated to level 2");
  expect(lead.text()).not.toContain("Owned 14:05");
  wrapper.unmount();
});
