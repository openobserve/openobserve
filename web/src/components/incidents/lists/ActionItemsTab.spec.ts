// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import { queryClient } from "@/composables/query/queryClient";
import incidents from "@/services/incidents";
import { userKeys } from "@/services/users.querykeys";
import { axiosReply } from "@/test/unit/helpers/mockService";
import type { ActionItem } from "@/ts/interfaces/incidentReview";
import ReviewActionItemForm from "../review/ReviewActionItemForm.vue";
import ActionItemsTab from "./ActionItemsTab.vue";

vi.mock("@/services/incidents");
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const dueAt = 1_797_273_600_000_000;
const proposal: ActionItem = {
  id: "action-1",
  org_id: "org",
  incident_id: "incident-1",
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

beforeEach(() => vi.resetAllMocks());

async function render(fields: Partial<ActionItem> = {}, archived = false) {
  const item = { ...proposal, ...fields };
  vi.mocked(incidents.listActionItems).mockResolvedValue(
    axiosReply({ items: [item], next_cursor: null }),
  );
  vi.mocked(incidents.get).mockResolvedValue(
    axiosReply({
      id: item.incident_id,
      created_at: Date.now() * 1_000,
      ...(archived ? { archived_at: Date.now() * 1_000 } : {}),
    }),
  );
  vi.mocked(incidents.listPage).mockResolvedValue(axiosReply({ incidents: [] }));
  queryClient.setQueryData(userKeys.users(item.org_id), []);
  const blank = { render: () => null };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/incidents", name: "incidentList", component: blank },
      { path: "/incidents/:id", name: "incidentDetail", component: blank },
    ],
  });
  await router.push({ name: "incidentList", query: { incidentTab: "action-items" } });
  const store = createStore({
    state: {
      selectedOrganization: { identifier: item.org_id },
      timezone: "UTC",
      zoConfig: { incidents_v2_enabled: true },
    },
  });
  const wrapper = mount(ActionItemsTab, {
    props: { org: item.org_id },
    global: {
      plugins: [router, store],
      stubs: { PopoverPortal: { template: "<slot />" } },
    },
  });
  onTestFinished(() => wrapper.unmount());
  await flushPromises();
  return wrapper;
}

it("accepts a proposal with its suggested owner and date in one click", async () => {
  vi.mocked(incidents.acceptActionItem).mockResolvedValue(
    axiosReply({ ...proposal, state: "open" }),
  );
  const wrapper = await render();

  await wrapper.get('[data-test="action-item-accept"]').trigger("click");
  await flushPromises();

  expect(incidents.acceptActionItem).toHaveBeenCalledExactlyOnceWith(
    proposal.org_id,
    proposal.id,
    expect.objectContaining({ owner_email: proposal.suggested_owner_email, due_at: dueAt }),
  );
  expect(wrapper.findComponent(ReviewActionItemForm).exists()).toBe(false);
});

it.each([
  [{ suggested_owner_email: null }, "email", "date"],
  [{ suggested_due_at: null }, "date", "email"],
] as const)("asks only for the missing field (%j)", async (fields, missing, prefilled) => {
  const wrapper = await render(fields);

  await wrapper.get('[data-test="action-item-accept-more"]').trigger("click");
  await flushPromises();

  expect(incidents.acceptActionItem).not.toHaveBeenCalled();
  const form = wrapper.getComponent(ReviewActionItemForm);
  expect(form.props("mode")).toBe("accept");
  expect(form.find(`input[type="${missing}"]`).exists()).toBe(true);
  expect(form.find(`input[type="${prefilled}"]`).exists()).toBe(false);
});

it("keeps an archived proposal readable without offering Accept", async () => {
  const wrapper = await render({}, true);

  expect(wrapper.text()).toContain(proposal.title);
  expect(wrapper.find('[data-test="action-item-accept"]').exists()).toBe(false);
  expect(wrapper.find('[data-test="action-item-accept-more"]').exists()).toBe(false);
});
