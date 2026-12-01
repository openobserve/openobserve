import { AxiosError, type AxiosResponse } from "axios";
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import incidents, { type IncidentWithAlerts } from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import TakeOwnershipButton from "./TakeOwnershipButton.vue";

vi.mock("@/services/incidents", () => ({
  default: { acknowledge: vi.fn(), get: vi.fn() },
}));
vi.mock("@/composables/useOrgUserNames", () => ({
  useOrgUserNames: () => ({
    nameOf: (email: string) => email.split("@")[0],
  }),
}));

const at = Date.UTC(2026, 10, 30, 14, 4) * 1000;
const incident: IncidentWithAlerts = {
  id: "ownership-test",
  org_id: "test-org",
  status: "open",
  phase: "open",
  severity: "P2",
  alert_count: 1,
  first_alert_at: at,
  last_alert_at: at,
  created_at: at,
  updated_at: at,
  alerts: [],
  triggers: [],
  rca: null,
};

function failure(status: number, data: object) {
  const response: AxiosResponse = { ...axiosReply(data), status };
  return new AxiosError("Request refused", undefined, undefined, undefined, response);
}

function render(fields: Partial<IncidentWithAlerts> = {}) {
  return mount(TakeOwnershipButton, {
    props: {
      incident: { ...incident, ...fields },
      timezone: "UTC",
      viewer: "Priya@example.com",
      inlineNotice: true,
    },
  });
}

describe("TakeOwnershipButton", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(incidents.acknowledge).mockResolvedValue({
      data: undefined,
      ack: {
        changed: true,
        acks: [],
        other_groups_unacked: 0,
        acked: "Priya@example.com",
        assigned_to: "Priya@example.com",
      },
    });
  });

  it("sends the expected empty holder and lead in one request", async () => {
    const wrapper = render();
    await wrapper.get('[data-test="incident-take-ownership-btn"]').trigger("click");
    await flushPromises();
    expect(incidents.acknowledge).toHaveBeenCalledExactlyOnceWith("test-org", incident.id, {
      assign_self: true,
      expected_holder: null,
      expected_lead: null,
    });
    wrapper.unmount();
  });

  it("keeps an existing lead when acknowledging without an explicit takeover", async () => {
    const wrapper = render({ assigned_to: "Marcus@example.com" });
    await wrapper.get('[data-test="incident-take-ownership-btn"]').trigger("click");
    await flushPromises();
    expect(incidents.acknowledge).toHaveBeenCalledExactlyOnceWith("test-org", incident.id, {
      assign_self: false,
      expected_holder: null,
      expected_lead: "Marcus@example.com",
    });
    wrapper.unmount();
  });

  it("uses the same fresh snapshot in the 409 prompt and explicit takeover", async () => {
    vi.mocked(incidents.acknowledge).mockRejectedValueOnce(
      failure(409, { acked: "Marcus@example.com", assigned_to: "Marcus@example.com" }),
    );
    vi.mocked(incidents.get).mockResolvedValue(
      axiosReply({
        ...incident,
        acknowledged_by: "Nora@example.com",
        assigned_to: "Morgan@example.com",
        acknowledged_at: at,
      }),
    );
    const wrapper = render();
    await wrapper.get('[data-test="incident-take-ownership-btn"]').trigger("click");
    await flushPromises();
    const status = wrapper.get('[role="status"]');
    expect(status.text()).toContain("Nora took it 14:04");
    expect(incidents.acknowledge).toHaveBeenCalledTimes(1);
    await status.get("button").trigger("click");
    await flushPromises();
    expect(incidents.acknowledge).toHaveBeenLastCalledWith("test-org", incident.id, {
      take_over: true,
      assign_self: true,
      expected_holder: "Nora@example.com",
      expected_lead: "Morgan@example.com",
    });
    wrapper.unmount();
  });

  it("shows who can act from the 403 response", async () => {
    vi.mocked(incidents.acknowledge).mockRejectedValueOnce(
      failure(403, { can_act: [{ email: "marcus@example.com", name: "Marcus" }], on_call: [] }),
    );
    const wrapper = render();
    await wrapper.get('[data-test="incident-take-ownership-btn"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toContain("Marcus");
    expect(wrapper.find('[role="status"] button').exists()).toBe(false);
    wrapper.unmount();
  });
});
