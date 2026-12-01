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

import { describe, it, expect, afterEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import VariablePicker from "./VariablePicker.vue";
import {
  COMMON_CHIPS,
  openBraceBefore,
  variableCompletions,
  variableOptions,
} from "./variableOptions";

const groups = [
  { name: "common", variables: ["alert_name", "alert_status", "group.<label>"] },
  { name: "synthetics", variables: ["check_name"] },
  { name: "anomaly", variables: ["anomaly_headline", "anomaly_score"] },
];
const samples = {
  alert_name: "error rate",
  alert_status: "firing",
  anomaly_headline: "",
  check_name: "",
};

let wrapper: VueWrapper | null = null;
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

async function mountPicker(props: Record<string, unknown> = {}) {
  wrapper = mount(VariablePicker, {
    props: { groups, samples, kind: "anomaly", initialTab: "all", ...props },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

const optionNames = (w: VueWrapper) =>
  w
    .findAll('[data-test^="variable-picker-option-"]')
    .map((o) => o.attributes("data-test")!.replace("variable-picker-option-", ""));

describe("variableOptions", () => {
  it("keeps the 8 common chips of the spec", () => {
    expect([...COMMON_CHIPS]).toEqual([
      "alert_name",
      "alert_status",
      "alert_description",
      "notification_event_label",
      "alert_level_label",
      "stream_name",
      "alert_url",
      "alert_trigger_time_utc",
    ]);
  });

  it("matches any part of the name, ignores a typed brace and drops group.<label>", () => {
    expect(variableOptions(groups).map((o) => o.name)).toEqual([
      "alert_name",
      "alert_status",
      "check_name",
      "anomaly_headline",
      "anomaly_score",
    ]);
    expect(variableOptions(groups, "{_NAME").map((o) => o.name)).toEqual([
      "alert_name",
      "check_name",
    ]);
  });

  it("finds the open brace before the caret", () => {
    expect(openBraceBefore("Hi {anom", 9)).toEqual({ start: 4, word: "anom" });
    expect(openBraceBefore("Hi {alert_name} x", 18)).toBeNull();
    expect(openBraceBefore("Hi", 3)).toBeNull();
  });

  it("builds completion items with the group, the sample and the full token", () => {
    const items = variableCompletions({
      groups,
      samples,
      kind: "anomaly",
      t: i18n.global.t as any,
      itemKind: 4,
      range: "R",
    });
    const headline = items.find((i) => i.insertText === "{anomaly_headline}")!;
    expect(headline.label).toEqual({
      label: "{anomaly_headline}",
      detail: " Anomaly",
      description: "empty for Anomaly",
    });
    expect(headline).toMatchObject({ kind: 4, range: "R", filterText: "{" });
    expect(items[0].label.description).toBe("error rate");
    expect(items.map((i) => i.sortText)).toEqual(["0000", "0001", "0002", "0003", "0004"]);
    const noSamples = variableCompletions({
      groups,
      samples: null,
      kind: "anomaly",
      t: i18n.global.t as any,
      itemKind: 4,
      range: "R",
    });
    expect(noSamples[0].label.description).toBeUndefined();

    // A typed name filters in group order, and every item shares the typed filterText.
    const urlGroups = [
      { name: "common", variables: ["alert_url"] },
      { name: "anomaly", variables: ["anomaly_url"] },
      { name: "synthetics", variables: ["check_url"] },
    ];
    const byUrl = variableCompletions({
      groups: urlGroups,
      samples: null,
      kind: "anomaly",
      t: i18n.global.t as any,
      itemKind: 4,
      range: "R",
      query: "url",
    });
    expect(byUrl.map((i) => i.insertText)).toEqual(["{alert_url}", "{anomaly_url}", "{check_url}"]);
    expect(new Set(byUrl.map((i) => i.filterText))).toEqual(new Set(["{url"]));
  });
});

describe("VariablePicker", () => {
  it("opens with focus in the search box", async () => {
    const w = await mountPicker();
    expect(document.activeElement).toBe(
      w.find('[data-test="variable-picker-search"] input').element,
    );
  });

  it("filters by search and keeps the rows grouped with counts", async () => {
    const w = await mountPicker();
    await w.find('[data-test="variable-picker-search"] input').setValue("anom");
    expect(optionNames(w)).toEqual(["anomaly_headline", "anomaly_score"]);
    expect(w.find('[data-test="variable-picker-group-common"]').exists()).toBe(false);
    expect(w.find('[data-test="variable-picker-group-anomaly"]').text()).toBe("Anomaly (2)");

    await w.find('[data-test="variable-picker-search"] input').setValue("zzz");
    expect(w.find('[data-test="variable-picker-no-match"]').exists()).toBe(true);
  });

  it("shows each sample and names a blank one as empty for the kind", async () => {
    const w = await mountPicker();
    expect(w.find('[data-test="variable-picker-sample-alert_name"]').text()).toBe("error rate");
    expect(w.find('[data-test="variable-picker-sample-check_name"]').text()).toBe(
      "empty for Anomaly",
    );
    expect(w.find('[data-test="variable-picker-sample-anomaly_score"]').text()).toBe(
      "empty for Anomaly",
    );
  });

  it("hides the sample column when the server sends no samples", async () => {
    const w = await mountPicker({ samples: null });
    expect(w.find('[data-test^="variable-picker-sample-"]').exists()).toBe(false);
  });

  it("moves with the arrows, inserts with Enter or Tab and closes with Esc", async () => {
    const w = await mountPicker();
    const root = w.find('[data-test="variable-picker-search"] input');
    await root.trigger("keydown", { key: "ArrowDown" });
    await root.trigger("keydown", { key: "Enter" });
    expect(w.emitted("insert")).toEqual([["alert_status"]]);

    await root.trigger("keydown", { key: "ArrowUp" });
    await root.trigger("keydown", { key: "ArrowUp" });
    await root.trigger("keydown", { key: "Tab" });
    expect(w.emitted("insert")?.at(-1)).toEqual(["anomaly_score"]);

    await root.trigger("keydown", { key: "Escape" });
    expect(w.emitted("close")).toHaveLength(1);
  });

  it("inserts a clicked row", async () => {
    const w = await mountPicker();
    await w.find('[data-test="variable-picker-option-check_name"]').trigger("click");
    expect(w.emitted("insert")).toEqual([["check_name"]]);
  });

  describe("kind tabs", () => {
    const tabGroups = [
      { name: "common", variables: ["alert_name", "alert_threshold"] },
      { name: "anomaly", variables: ["anomaly_headline"] },
      { name: "synthetics", variables: ["check_name", "check_url"] },
      { name: "on_call", variables: ["oncall_team", "oncall_stage"] },
    ];
    const byKind = {
      anomaly: { alert_name: "error rate", anomaly_headline: "Error spike", check_name: "" },
      synthetics: { alert_name: "checkout API", check_name: "checkout API", check_url: "" },
      on_call: { alert_name: "page", oncall_team: "checkout", oncall_stage: "1" },
    };
    const mountTabs = (props: Record<string, unknown> = {}) =>
      mountPicker({
        groups: tabGroups,
        samples: byKind.anomaly,
        samplesByKind: byKind,
        kind: "anomaly",
        initialTab: undefined,
        ...props,
      });
    const tabsOf = (w: VueWrapper) => w.findComponent({ name: "OTabs" });
    const pick = async (w: VueWrapper, tab: string) => {
      await tabsOf(w).vm.$emit("update:modelValue", tab);
      await flushPromises();
    };

    it("opens on the Preview as kind, or on the tab it is given", async () => {
      expect(tabsOf(await mountTabs()).props("modelValue")).toBe("anomaly");
      wrapper!.unmount();
      expect(tabsOf(await mountTabs({ initialTab: "synthetics" })).props("modelValue")).toBe(
        "synthetics",
      );
    });

    it("counts each kind's own variables and none for All and Alert", async () => {
      const w = await mountTabs();
      const count = (name: string) => w.find(`[data-test="variable-picker-tab-${name}-count"]`);
      expect(count("synthetics").text()).toBe("2");
      expect(count("on_call").text()).toBe("2");
      expect(count("all").exists()).toBe(false);
      expect(count("alert").exists()).toBe(false);
      expect(count("incident").exists()).toBe(false);
    });

    it("lists the kind's own variables, then Common, with that kind's samples", async () => {
      const w = await mountTabs();
      await pick(w, "synthetics");
      expect(optionNames(w)).toEqual(["check_name", "check_url", "alert_name", "alert_threshold"]);
      expect(w.find('[data-test="variable-picker-sample-check_name"]').text()).toBe("checkout API");
      expect(w.find('[data-test="variable-picker-sample-check_url"]').text()).toBe(
        "empty for Synthetics",
      );
      expect(w.find('[data-test="variable-picker-tab-hint"]').text()).toBe(
        'Samples for Synthetics. The tab does not change "Preview as".',
      );
    });

    it("shows only Common on the Alert tab and the full list on All", async () => {
      const w = await mountTabs();
      await pick(w, "alert");
      expect(optionNames(w)).toEqual(["alert_name", "alert_threshold"]);
      await pick(w, "all");
      expect(optionNames(w)).toHaveLength(7);
      expect(w.find('[data-test="variable-picker-tab-hint"]').exists()).toBe(false);
      expect(w.find('[data-test="variable-picker-sample-anomaly_headline"]').text()).toBe(
        "Error spike",
      );
    });

    it("searches inside the tab", async () => {
      const w = await mountTabs();
      await pick(w, "on_call");
      await w.find('[data-test="variable-picker-search"] input').setValue("team");
      expect(optionNames(w)).toEqual(["oncall_team"]);
    });

    it("emits nothing but insert and close, so a tab never changes Preview as", async () => {
      const w = await mountTabs();
      await pick(w, "synthetics");
      await pick(w, "on_call");
      expect(Object.keys(w.emitted()).filter((e) => e === "insert" || e === "close")).toEqual([]);
      expect(w.props("kind")).toBe("anomaly");
    });

    it("keeps list keys in the search box and leaves the tab triggers alone", async () => {
      const w = await mountTabs();
      const tab = w.find('[data-test="variable-picker-tab-synthetics"]');
      await tab.trigger("keydown", { key: "Enter" });
      expect(w.emitted("insert")).toBeUndefined();
      await w
        .find('[data-test="variable-picker-search"] input')
        .trigger("keydown", { key: "Enter" });
      // Enter on a tab trigger picks that tab; the list keys stay in the search box.
      expect(tabsOf(w).props("modelValue")).toBe("synthetics");
      expect(w.emitted("insert")).toEqual([["check_name"]]);
    });
  });
});
