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
    props: { groups, samples, kind: "anomaly", ...props },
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
    const root = w.find('[data-test="variable-picker"]');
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
});
