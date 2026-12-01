import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { expect, it } from "vitest";
import { createStore } from "vuex";
import type { IncidentEvent } from "@/services/incidents";
import RecordRail from "./RecordRail.vue";

it("shows the viewer's new rows immediately and keeps them seen", async () => {
  const store = createStore({
    state: { userInfo: { email: "priya@example.com", id: "viewer-1" } },
    mutations: {
      clearViewer(state) {
        state.userInfo = { email: "", id: "" };
      },
    },
  });
  const openedAt = 1_700_000_000_000_000;
  const wrapper = mount(RecordRail, {
    props: {
      events: [],
      openedAt,
      nameOf: (email) => email,
      filter: "all",
      org: "test-org",
      incident: "incident-1",
      timezone: "UTC",
    },
    global: { plugins: [store] },
  });
  const events: IncidentEvent[] = [
    {
      type: "Restored",
      seq: 1,
      timestamp: openedAt + 1_000_000,
      data: { user_id: "Priya@example.com" },
    },
    {
      type: "Comment",
      seq: 2,
      timestamp: openedAt + 2_000_000,
      data: { user_id: "viewer-1", comment: "Verified the fix." },
    },
    {
      type: "Comment",
      seq: 3,
      timestamp: openedAt + 3_000_000,
      data: { user_id: "sam@example.com", comment: "Watching the rollout." },
    },
    { type: "RecoveryVerified", seq: 4, timestamp: openedAt + 4_000_000 },
  ];
  const visible = () => wrapper.findAll("li").map((row) => row.get("span:last-child").text());
  const ownRows = ["Priya@example.com restored the incident", "viewer-1: Verified the fix."];
  try {
    await wrapper.setProps({ events });
    expect(visible()).toEqual(ownRows);
    expect(wrapper.text()).toContain("2 new");

    store.commit("clearViewer");
    await nextTick();
    expect(visible()).toEqual(ownRows);
    expect(wrapper.text()).toContain("2 new");
  } finally {
    wrapper.unmount();
  }
});
