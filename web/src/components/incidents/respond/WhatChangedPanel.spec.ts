import { mount, RouterLinkStub } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { ChangeRow, RcaRunSummary } from "@/services/incidents";
import WhatChangedPanel from "./WhatChangedPanel.vue";

const onset = Date.parse("2026-11-30T13:57:00Z") * 1000;
const change: ChangeRow = {
  at_us: onset + 60_000_000,
  kind: "deploy",
  service: "orders",
  onset_relation: "about",
  source: "detected_ci",
  ref: "v2",
  from_ref: "v1",
  verdict: "regressed",
  integration_id: "integration",
  integration_created_by: "Sam Patel",
};
const run: RcaRunSummary = {
  run_id: "run",
  state: "completed",
  state_version: "1",
  not_modified: false,
  legacy: false,
  card: {
    suspect_change: {
      kind: "deploy",
      reference: "v2",
      occurred_at: change.at_us,
      shown_state: "confirmed",
    },
  },
  timeline: [],
  hypotheses: [],
  evidence: [],
  unverified: [],
  blind_spots: [],
};
const props = { changes: [change], timezone: "UTC", onset };
const global = { stubs: { RouterLink: RouterLinkStub } };

describe("WhatChangedPanel", () => {
  it("uses the wire precision band and never calls an in-band change after onset", async () => {
    const wrapper = mount(WhatChangedPanel, { props, global });
    expect(wrapper.text()).toContain("about when errors began 13:57 · detected · CI");
    expect(wrapper.text()).toContain("created by Sam Patel");
    await wrapper.setProps({ changes: [{ ...change, onset_relation: "after" }] });
    expect(wrapper.text()).toContain("after errors began 13:57");
    wrapper.unmount();
  });

  it("shows the three latest changes in descending time order", () => {
    const wrapper = mount(WhatChangedPanel, {
      props: {
        ...props,
        changes: [
          change,
          {
            ...change,
            service: "flag-service",
            kind: "flag",
            summary: "checkout.express_pay 25% → 50%",
            onset_relation: "before",
            at_us: onset - 120_000_000,
          },
          { ...change, service: "after", onset_relation: "after", at_us: onset + 240_000_000 },
          { ...change, service: "old", at_us: onset - 240_000_000 },
        ],
      },
      global,
    });
    const labels = wrapper.findAll('[data-test="incident-change-row"]').map((row) => row.text());
    expect(labels).toHaveLength(3);
    expect(labels[0]).toContain("after");
    expect(labels[1]).toContain("orders");
    expect(labels[2]).toContain("checkout.express_pay 25% → 50%");
    expect(labels[2]).not.toContain("flag-service");
    expect(labels[2]).not.toContain("errors began");
    expect(labels[2]).not.toContain("detected");
    wrapper.unmount();
  });

  it("only shows AI suspect on the matching change from a completed run", async () => {
    const wrapper = mount(WhatChangedPanel, {
      props: { ...props, run: { ...run, state: "running" } },
      global,
    });
    expect(wrapper.text()).not.toContain("AI suspect");
    await wrapper.setProps({ run });
    expect(wrapper.text()).toContain("AI suspect");
    await wrapper.setProps({ changes: [{ ...change, ref: "v3" }] });
    expect(wrapper.text()).not.toContain("AI suspect");
    wrapper.unmount();
  });
});
