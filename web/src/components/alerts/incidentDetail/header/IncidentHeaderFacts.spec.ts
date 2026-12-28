// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.
import { afterEach, describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import IncidentHeaderFacts from "./IncidentHeaderFacts.vue";
import { firingFixture, HOUR_US, incidentFixture, OPENED_AT } from "./incidentHeader.fixtures";

const ME = store.state.userInfo.email as string;
const live = (over = {}) =>
  ({ now: OPENED_AT + 20 * HOUR_US, zone: "UTC", chip: null, ...over }) as IncidentLiveView;

describe("IncidentHeaderFacts", () => {
  let wrapper: VueWrapper;
  const mountFacts = (incident: Partial<IncidentWithAlerts> = {}, props = {}) => {
    wrapper = mount(IncidentHeaderFacts, {
      props: { incident: incidentFixture(incident), triggers: [], live: live(), ...props },
      global: { plugins: [i18n, store] },
    });
  };
  const fact = (id: string) => {
    const el = wrapper.find(`[data-test="incident-header-fact-${id}"]`);
    return el.exists() ? el.text().replace(/\s+/g, " ") : null;
  };
  afterEach(() => wrapper.unmount());

  it("shows where it is, how long it is open and when it last fired", () => {
    mountFacts();
    expect(fact("cluster")).toContain("dev-a");
    expect(fact("open-for")).toMatch(/20 ?h/);
    expect(fact("last-firing")).toContain("19");
    expect(fact("acknowledged-by")).toBeNull();
    expect(fact("resolved")).toBeNull();
  });

  it("leaves out a cluster it does not know", () => {
    mountFacts({ group_values: { service: "checkout" } });
    expect(fact("cluster")).toBeNull();
  });

  it("names who acknowledged it, and the viewer as you", async () => {
    mountFacts({ status: "acknowledged", acknowledged_by: "zoe@example.com" });
    expect(fact("acknowledged-by")).toContain("zoe");
    await wrapper.setProps({ incident: incidentFixture({ acknowledged_by: ME }) });
    expect(fact("acknowledged-by")).toContain("You");
  });

  it.each([
    [{ resolved_by: "zoe@example.com" }, "by zoe at"],
    [{ resolved_by: ME }, "by you at"],
    [{ resolved_by: "system@openobserve.ai" }, "automatically at"],
    [{ resolved_by: null }, "18:03"],
  ])("says how it closed: %o", (over, text) => {
    mountFacts({ status: "resolved", resolved_at: OPENED_AT + 2 * HOUR_US, ...over });
    expect(fact("resolved")).toContain(text);
    expect(fact("resolved")).toContain("18:03");
    expect(fact("open-for")).toBeNull();
  });

  it("shows the cause, or that nobody recorded one", async () => {
    const resolved = { status: "resolved" as const, resolved_by: ME };
    mountFacts({ ...resolved, resolve_cause: "genuine_defect" });
    expect(fact("cause")).not.toContain("Not recorded");
    expect(fact("resolved")).toContain("Not recorded");
    await wrapper.setProps({ incident: incidentFixture(resolved) });
    expect(fact("cause")).toContain("Not recorded");
    // It closed on its own, so nobody was asked.
    await wrapper.setProps({
      incident: incidentFixture({ ...resolved, resolved_by: "system@openobserve.ai" }),
    });
    expect(fact("cause")).toBeNull();
  });

  it("shows what fires now, and a placeholder while it is read", async () => {
    mountFacts({}, { live: live({ chip: "loading" }), triggers: [firingFixture()] });
    const chip = () => wrapper.find('[data-test="incident-detail-live-chip"]');
    expect(chip().exists()).toBe(false);
    expect(wrapper.find('[aria-label="Loading..."], [aria-label="Loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="incident-detail-firings-chip"]').text()).toContain("1 firing");

    await wrapper.setProps({ live: live({ chip: { firing: true, label: "Firing now 1 of 2" } }) });
    expect(chip().text()).toBe("Firing now 1 of 2");
  });
});
