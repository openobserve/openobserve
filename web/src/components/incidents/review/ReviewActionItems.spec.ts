// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import incidents from "@/services/incidents";
import oncall from "@/services/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";
import type { ActionItem } from "@/ts/interfaces/incidentReview";
import ReviewActionItemForm from "./ReviewActionItemForm.vue";
import ReviewActionItems from "./ReviewActionItems.vue";

vi.mock("@/composables/useOrgUserNames", () => ({
  useOrgUserNames: () => ({ nameOf: (email: string) => email }),
}));

const dueAt = 1_797_273_600_000_000;
const proposal: ActionItem = {
  id: "action",
  org_id: "org",
  incident_id: "incident",
  title: "Add an alert for checkout",
  detail: null,
  kind: "detect",
  priority: "P2",
  state: "proposed",
  owner_email: null,
  owner_team_id: null,
  due_at: null,
  done_at: null,
  done_by: null,
  done_proof: null,
  tracker_kind: null,
  tracker_key: null,
  tracker_url: null,
  tracker_state: null,
  origin: "ai",
  origin_ref: null,
  cause_class: null,
  service_name: null,
  created_by: "owner@example.org",
  created_at: 1,
  updated_at: 1,
  deleted_at: null,
  suggested_owner_email: "owner@example.org",
  suggested_due_at: dueAt,
  overdue: false,
};

function render(item = proposal, readonly = false) {
  return mount(ReviewActionItems, {
    props: {
      items: [item],
      incidentId: item.incident_id,
      org: item.org_id,
      timezone: "UTC",
      readonly,
    },
    global: {
      stubs: {
        OPopover: {
          props: ["open"],
          emits: ["update:open"],
          template: `
            <div @click="$emit('update:open', true)"><slot name="trigger" /></div>
            <div v-if="open"><slot /></div>
          `,
        },
      },
    },
  });
}

describe("ReviewActionItems", () => {
  afterEach(() => vi.restoreAllMocks());

  it("accepts in one click with the suggested owner and due date", async () => {
    const accept = vi
      .spyOn(incidents, "acceptActionItem")
      .mockResolvedValue(axiosReply<ActionItem>({ ...proposal, state: "open" }));
    const wrapper = render();

    await wrapper.get('[data-test="review-action-accept"]').trigger("click");
    await flushPromises();

    expect(accept).toHaveBeenCalledExactlyOnceWith("org", "action", {
      owner_email: "owner@example.org",
      owner_team_id: undefined,
      due_at: dueAt,
    });
    expect(wrapper.findComponent(ReviewActionItemForm).exists()).toBe(false);
    wrapper.unmount();
  });

  it("asks for the missing owner and keeps the suggested due date", async () => {
    const accept = vi.spyOn(incidents, "acceptActionItem");
    vi.spyOn(oncall, "listTeams").mockResolvedValue(axiosReply([]));
    const wrapper = render({ ...proposal, suggested_owner_email: null });

    await wrapper.get('[data-test="review-action-accept-details"]').trigger("click");

    expect(accept).not.toHaveBeenCalled();
    expect(wrapper.getComponent(ReviewActionItemForm).props("mode")).toBe("accept");
    expect(wrapper.find('input[type="email"]').exists()).toBe(true);
    expect(wrapper.find('input[type="date"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps the proposal readable when archived and hides Accept", () => {
    const wrapper = render(proposal, true);

    expect(wrapper.text()).toContain(proposal.title);
    expect(wrapper.find('[data-test="review-action-accept"]').exists()).toBe(false);
    expect(wrapper.find("button").exists()).toBe(false);
    wrapper.unmount();
  });
});
