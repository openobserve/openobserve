import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import incidents from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import PageTeamAction from "./PageTeamAction.vue";

vi.mock("@/services/incidents", () => ({
  default: { pageTeam: vi.fn() },
  incidentRequestError: () => undefined,
}));

function render() {
  return mount(PageTeamAction, {
    props: {
      org: "test-org",
      incidentId: "incident",
      teamId: "team",
      team: "Data platform",
      optionSlot: 1,
      timezone: "UTC",
      alreadyOnIncident: false,
      claimActors: [],
    },
  });
}

const shippedAt = Date.parse("2026-11-30T14:18:00Z") * 1_000;

it("keeps a pending page retryable and shows Paged only after sent", async () => {
  const page = vi.mocked(incidents.pageTeam).mockReset();
  page
    .mockResolvedValueOnce(axiosReply({ state: "pending", paged_at: shippedAt }))
    .mockResolvedValueOnce(axiosReply({ state: "sent", paged_at: shippedAt }));
  const wrapper = render();
  const action = () => wrapper.get('[data-test="incident-page-team-1"]');
  try {
    await action().trigger("click");
    expect(page).not.toHaveBeenCalled();
    await action().trigger("click");
    await flushPromises();

    expect(wrapper.get('[role="status"]').text()).toBe("Paging Data platform…");
    expect(action().text()).toContain("Retry page");
    await wrapper.setProps({ alreadyOnIncident: true });
    await action().trigger("click");
    await action().trigger("click");
    await flushPromises();

    expect(page).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[role="status"]').text()).toBe("Paged 14:18");
    expect(wrapper.find('[data-test="incident-page-team-1"]').exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});

it.each([
  [14, true],
  [15, false],
] as const)("treats a %i-minute-old conflict as paged: %s", async (minutes, sent) => {
  const now = vi.spyOn(Date, "now").mockReturnValue(shippedAt / 1_000 + minutes * 60_000);
  vi.mocked(incidents.pageTeam)
    .mockReset()
    .mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { paged_at: shippedAt } },
    });
  const wrapper = render();
  try {
    const action = wrapper.get('[data-test="incident-page-team-1"]');
    await action.trigger("click");
    await action.trigger("click");
    await flushPromises();
    expect(wrapper.text().includes("Paged 14:18")).toBe(sent);
    expect(wrapper.find('[data-test="incident-page-team-1"]').exists()).toBe(!sent);
  } finally {
    wrapper.unmount();
    now.mockRestore();
  }
});
