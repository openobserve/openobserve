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

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import i18n from "@/locales";
import incidentInsights from "@/services/incidentInsights";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";
import IncidentListFilterBar from "./IncidentListFilterBar.vue";
import IncidentListToolbar from "./IncidentListToolbar.vue";
import { changeListState, defaultListState, type IncidentListState } from "./incidentListState";
import { labelKey } from "./labelKeys";

const labels = vi.spyOn(incidentInsights, "labels");
const global = { plugins: [i18n, store] };
const stateOf = (patch: Partial<IncidentListState> = {}) =>
  changeListState(defaultListState(), patch);

beforeEach(() => {
  queryClient.clear();
  labels.mockReset();
  labels.mockResolvedValue(
    axiosReply({ labels: [{ key: "app", value: "api", count: 4 }], cut: true }),
  );
});

describe("IncidentListFilterBar", () => {
  const mountBar = (state: Partial<IncidentListState> = {}, props: object = {}) =>
    mount(IncidentListFilterBar, {
      props: {
        org: "default",
        state: stateOf(state),
        me: "me@x.io",
        people: [{ email: "p@x.io", name: "Priya" }],
        unsupported: false,
        ...props,
      },
      global,
    });
  type Bar = ReturnType<typeof mountBar>;
  const select = (wrapper: Bar, name: string) =>
    wrapper
      .findAllComponents(OSelect)
      .find((each) => each.attributes("data-test") === name || each.html().includes(`"${name}`))!;
  const values = (wrapper: Bar, name: string) =>
    (select(wrapper, name).props("options") as { value: string }[]).map((option) => option.value);

  it("reads the labels of the view only when the menu opens", async () => {
    const wrapper = mountBar({ view: "open" });
    await flushPromises();
    expect(labels).not.toHaveBeenCalled();

    select(wrapper, "incident-filter-label").vm.$emit("open");
    await flushPromises();
    expect(labels).toHaveBeenCalledWith("default", ["open"]);
    expect(values(wrapper, "incident-filter-label")).toEqual([labelKey("app", "api")]);
  });

  it("does not offer the internal ids of an on-call page or a finding", async () => {
    labels.mockResolvedValue(
      axiosReply({
        labels: [
          { key: "oncall_response_id", value: "r1", count: 1 },
          { key: "autoobserve_entity", value: "e1", count: 1 },
        ],
        cut: false,
      }),
    );
    const wrapper = mountBar({ view: "open" });
    select(wrapper, "incident-filter-label").vm.$emit("open");
    await flushPromises();
    expect(values(wrapper, "incident-filter-label")).toEqual([]);
  });

  it("keeps a linked label the view does not list, so it can be cleared", async () => {
    const wrapper = mountBar({ labels: { zone: ["b"] } });
    expect(values(wrapper, "incident-filter-label")).toEqual([labelKey("zone", "b")]);
    expect(wrapper.text()).toContain("Label: zone=b");
  });

  it("shows a filter only a link sets, with a way to remove it", async () => {
    const resolvedSince = Date.UTC(2026, 11, 21) * 1000;
    const alert = { id: "a1", name: "Disk full" };
    const wrapper = mountBar({ view: "resolved", alert, resolvedSince });
    const byAlert = wrapper.get('[data-test="incident-filter-alert"]');
    expect(byAlert.text()).toBe("Opened by Disk full");
    await byAlert.trigger("click");
    const since = wrapper.get('[data-test="incident-filter-resolved-since"]');
    expect(since.text()).toContain("Resolved since Dec 2");
    await since.trigger("click");
    expect(wrapper.emitted("change")).toEqual([[{ alert: null }], [{ resolvedSince: null }]]);
    expect(wrapper.find('[data-test="incident-filters-clear"]').exists()).toBe(true);
  });

  it("sends each filter as its own change", async () => {
    const wrapper = mountBar();
    select(wrapper, "incident-filter-label").vm.$emit("update:modelValue", [labelKey("a", "b")]);
    select(wrapper, "incident-filter-ai").vm.$emit("update:modelValue", ["failed", "root_cause"]);
    select(wrapper, "incident-filter-owner").vm.$emit("update:modelValue", "none");
    select(wrapper, "incident-filter-owner").vm.$emit("update:modelValue", "all");
    select(wrapper, "incident-list-sort").vm.$emit("update:modelValue", "opened:asc");

    expect(wrapper.emitted("change")).toEqual([
      [{ labels: { a: ["b"] } }],
      [{ ai: ["root_cause", "failed"] }],
      [{ owner: "none" }],
      [{ owner: "" }],
    ]);
    expect(wrapper.emitted("sort")).toEqual([[{ field: "opened", order: "asc" }]]);
  });

  it("offers everybody, nobody, the viewer, people, and an owner only a link knows", () => {
    expect(values(mountBar({ owner: "gone@x.io" }), "incident-filter-owner")).toEqual([
      "all",
      "none",
      "me",
      "gone@x.io",
      "p@x.io",
    ]);
  });

  it("names what is set, and shows Clear only then", async () => {
    expect(mountBar().find('[data-test="incident-filters-clear"]').exists()).toBe(false);

    const wrapper = mountBar({ owner: "none", ai: ["failed", "running"] });
    expect(wrapper.text()).toContain("Owner: Nobody");
    expect(wrapper.text()).toContain("AI analysis: 2 selected");
    await wrapper.get('[data-test="incident-filters-clear"]').trigger("click");
    expect(wrapper.emitted("clear")).toHaveLength(1);
  });

  it("Recurring is a pressed toggle, and has no sort menu when the server cannot order it", async () => {
    const wrapper = mountBar({ view: "recurring" }, { sortable: false });
    const toggle = wrapper.get('[data-test="incident-recurring-toggle"]');

    expect(toggle.attributes("aria-pressed")).toBe("true");
    expect(wrapper.findAllComponents(OSelect)).toHaveLength(3);
    await toggle.trigger("click");
    expect(wrapper.emitted("recurring")).toHaveLength(1);
  });

  it("Recurring sorts by its own three orders", async () => {
    const wrapper = mountBar({ view: "recurring" });
    expect(values(wrapper, "incident-list-sort")).toEqual([
      "incidents:desc",
      "severity:asc",
      "last_alert:desc",
    ]);
    expect(select(wrapper, "incident-list-sort").text()).toContain("Most incidents");
    select(wrapper, "incident-list-sort").vm.$emit("update:modelValue", "last_alert:desc");
    expect(wrapper.emitted("sort")).toEqual([[{ field: "last_alert", order: "desc" }]]);
  });

  it("disables everything an older server cannot do", async () => {
    const wrapper = mountBar({}, { unsupported: true });
    expect(wrapper.findAllComponents(OSelect).every((each) => each.props("disabled"))).toBe(true);
    expect(
      wrapper.get('[data-test="incident-recurring-toggle"]').attributes("disabled"),
    ).toBeDefined();
  });
});

describe("IncidentListToolbar", () => {
  const mountToolbar = (props: object = {}) =>
    mount(IncidentListToolbar, {
      props: {
        state: stateOf(),
        counts: { P1: 2, P3: 1 },
        loading: false,
        unsupported: false,
        ...props,
      },
      global,
    });
  const counts = (wrapper: ReturnType<typeof mountToolbar>) =>
    wrapper
      .getComponent(OStatStrip)
      .props("items")
      .map((item) => item.value);

  it("shows the server's counts, zero for a severity it left out", () => {
    expect(counts(mountToolbar())).toEqual(["3", "2", "0", "1", "0"]);
    expect(counts(mountToolbar({ counts: { P1: 1200, P2: 800 } }))[0]).toBe("2,000");
  });

  it("names a severity by its short code, with the full name in its tooltip", () => {
    const items = mountToolbar().getComponent(OStatStrip).props("items");
    expect(items.map((item) => item.label)).toEqual(["All", "P1", "P2", "P3", "P4"]);
    expect(items[1].description).toBe("P1 · Critical");
  });

  it("keeps the same chips on an older server, without counts and saying why they do nothing", async () => {
    const wrapper = mountToolbar({ counts: null, unsupported: true });
    const chip = wrapper.get('[data-test="incident-severity-p1"]');

    expect(chip.text()).toBe("P1");
    expect(chip.attributes("aria-disabled")).toBe("true");
    await chip.trigger("click");
    expect(wrapper.emitted("severity")).toBeUndefined();
  });

  it("shows no number when the server sent none", () => {
    expect(counts(mountToolbar({ counts: null }))).toEqual(["—", "—", "—", "—", "—"]);
  });

  it("reports the view and the severities in order, ignoring anything else", () => {
    const wrapper = mountToolbar();
    const group = wrapper.getComponent(OToggleGroup);
    group.vm.$emit("update:modelValue", "resolved");
    group.vm.$emit("update:modelValue", undefined);
    wrapper.getComponent(OStatStrip).vm.$emit("update:selectedKeys", ["P3", "P1", "total"]);

    expect(wrapper.emitted("view")).toEqual([["resolved"]]);
    expect(wrapper.emitted("severity")).toEqual([[["P1", "P3"]]]);
  });

  it("shows Acknowledged only while a link opened the list on it", () => {
    const shown = (wrapper: ReturnType<typeof mountToolbar>) =>
      wrapper.find('[data-test="incident-status-filter-acknowledged"]').exists();
    expect(shown(mountToolbar())).toBe(false);
    expect(shown(mountToolbar({ state: { ...stateOf(), view: "acknowledged" } }))).toBe(true);
  });

  it("waits for a pause in typing before it searches", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountToolbar();
      const input = wrapper.get("input");
      await input.setValue("cp");
      await input.setValue("cpu");
      expect(wrapper.emitted("search")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(400);
      expect(wrapper.emitted("search")).toEqual([["cpu"]]);
    } finally {
      vi.useRealTimers();
    }
  });
});
