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

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import SuppressionConditionRow from "./SuppressionConditionRow.vue";
import { ALERTS, CATALOG, FOLDERS } from "./suppressionTestKit";

const mountRow = (item: Record<string, unknown>, props: Record<string, unknown> = {}) =>
  mount(SuppressionConditionRow, {
    props: {
      item,
      index: 0,
      functions: CATALOG,
      alerts: ALERTS,
      alertsLoaded: true,
      folders: FOLDERS,
      selfId: "self",
      ...props,
    },
    global: { plugins: [i18n, store], provide: { store } },
  });
const sel = (name: string) => `[data-test="alert-suppression-condition-0-${name}"]`;

describe("SuppressionConditionRow", () => {
  it("lists the catalog's functions with their descriptions", () => {
    const w = mountRow({ fn: "alert_firing", args: { alert_id: "a1" }, negate: false });
    const options = w.findComponent(OSelect).props("options") as any[];
    expect(options.map((o) => o.value)).toEqual([
      "alert_firing",
      "any_alert_firing_in_folder",
      "label_equals",
    ]);
    expect(options[0].subLabel).toContain("last run fired");
  });

  it("changing the function resets the arguments to that function's", async () => {
    const w = mountRow({ fn: "alert_firing", args: { alert_id: "a1" }, negate: true });
    w.findComponent(OSelect).vm.$emit("update:modelValue", "any_alert_firing_in_folder");
    expect(w.emitted("update:item")?.[0]?.[0]).toEqual({
      fn: "any_alert_firing_in_folder",
      args: { folder_id: "" },
      negate: true,
    });
  });

  it("links to the referenced alert", () => {
    const w = mountRow({ fn: "alert_firing", args: { alert_id: "a1" }, negate: false });
    expect(w.find(sel("open")).attributes("href")).toBe("/web/alerts/detail/a1?folder=platform");
  });

  it("Not and remove", async () => {
    const w = mountRow({ fn: "alert_firing", args: { alert_id: "a1" }, negate: false });
    await w.find(sel("not")).trigger("click");
    expect(w.emitted("update:item")?.[0]?.[0]).toMatchObject({ negate: true });
    await w.find(sel("remove")).trigger("click");
    expect(w.emitted("remove")).toHaveLength(1);
  });

  it("a schema error on an argument prints under the row", () => {
    const w = mountRow(
      { fn: "label_equals", args: { label: "" }, negate: false },
      { errors: { "args.label": "Fill this in, or remove the condition." } },
    );
    expect(w.find(sel("error")).text()).toContain("Fill this in");
  });
});
