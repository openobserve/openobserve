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

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import IncidentChangesCard from "./IncidentChangesCard.vue";
import { change, changesOf, FIRST, MINUTE } from "./overview.fixtures";
import type { IncidentChangesView } from "./useIncidentChanges";

const show = (changes: Partial<IncidentChangesView>) =>
  mount(IncidentChangesCard, {
    props: { changes: changesOf(changes), zone: "UTC", firstFiring: FIRST },
    global: { plugins: [i18n] },
  });
const rows = Array.from({ length: 11 }, (_, i) => change(`R${i}`, FIRST - (11 - i) * MINUTE));

describe("IncidentChangesCard", () => {
  it("shows the changes closest to the first firing, and the earlier ones on demand", async () => {
    const wrapper = show({ rows });
    const reasons = () =>
      wrapper.findAll('[data-test="incident-change"]').map((row) => row.text().match(/R\d+/)?.[0]);
    expect(reasons()).toEqual(["R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10"]);
    const more = wrapper.get('[data-test="incident-changes-more"]');
    expect(more.text()).toBe("Show 3 earlier");
    await more.trigger("click");
    expect(reasons()).toHaveLength(11);
  });

  it("names the object once, and opens the cluster events", async () => {
    const wrapper = show({
      rows: [change("A", 1, { object: "ledger-1" }), change("B", 2, { object: "happened" })],
    });
    expect(wrapper.text().match(/ledger-1/g)).toHaveLength(1);
    expect(wrapper.text().match(/happened/g)).toHaveLength(2);
    await wrapper.get('[data-test="incident-overview-card-link"]').trigger("click");
    expect(wrapper.emitted("open-tab")).toEqual([["logs", "cluster-events"]]);
  });

  it("offers no cluster events when the Logs tab has none", () => {
    const wrapper = mount(IncidentChangesCard, {
      props: { changes: changesOf({ rows }), zone: "UTC", firstFiring: FIRST, noLogsTab: true },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find('[data-test="incident-overview-card-link"]').exists()).toBe(false);
  });

  it("offers no cluster events when only deploys are known", () => {
    const wrapper = show({
      eventsState: "none",
      deploysState: "ready",
      rows: [change("Deploy", 1)],
    });
    expect(wrapper.find('[data-test="incident-overview-card-link"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="incident-overview-card-note"]').text()).toBe(
      "From deploy records · UTC",
    );
  });

  it("keeps what it found when one source fails, and does not call it empty", async () => {
    const retry = vi.fn();
    const wrapper = show({ eventsState: "failed", deploysState: "ready", retry });
    expect(wrapper.find('[data-test="incident-changes-empty"]').exists()).toBe(false);
    await wrapper.get('[data-test="incident-overview-retry"]').trigger("click");
    expect(retry).toHaveBeenCalled();
    expect(show({ eventsState: "failed", rows }).text()).toContain(
      "Some changes could not be loaded.",
    );
  });

  it("says that nothing changed only once both were read", () => {
    expect(show({}).get('[data-test="incident-changes-empty"]').text()).toBe(
      "Nothing changed in the 6 h before the first firing.",
    );
    const loading = show({ eventsState: "loading" });
    expect(loading.find('[data-test="incident-changes-empty"]').exists()).toBe(false);
    expect(loading.find('[data-test="incident-changes-loading"]').exists()).toBe(true);
  });
});
