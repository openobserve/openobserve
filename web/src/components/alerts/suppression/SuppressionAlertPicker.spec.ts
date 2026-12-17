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
import SuppressionAlertPicker from "./SuppressionAlertPicker.vue";
import { ALERTS } from "./suppressionTestKit";
import { alertReferenceProblem, newItem, referableAlerts } from "./suppressionEditor";

const mountPicker = (props: Record<string, unknown> = {}) =>
  mount(SuppressionAlertPicker, {
    props: { alerts: ALERTS, selfId: "self", ...props },
    global: { plugins: [i18n, store], provide: { store } },
  });

describe("SuppressionAlertPicker", () => {
  it("lists scheduled alerts only, without the alert being edited", () => {
    const options = mountPicker().findComponent(OSelect).props("options") as any[];
    expect(options.map((o) => o.value)).toEqual(["a1", "a2"]);
    expect(options[0]).toMatchObject({
      label: "upstream_down",
      folder: "platform",
      state: "firing",
    });
  });

  it("shows the picked alert's name and folder, and a real-time one as such", () => {
    expect(mountPicker({ modelValue: "a1" }).text()).toContain("upstream_down");
    expect(mountPicker({ modelValue: "a1" }).text()).toContain("platform");
    expect(mountPicker({ modelValue: "rt" }).text()).toContain("Real-time");
  });

  it("an id the list does not know is shown as the id", () => {
    expect(mountPicker({ modelValue: "2rXk9fQaZ1" }).text()).toContain("2rXk9fQaZ1");
  });
});

describe("suppressionEditor helpers", () => {
  it("referableAlerts drops real-time, composite and self", () => {
    expect(referableAlerts(ALERTS, "a1").map((a) => a.alert_id)).toEqual(["self", "a2"]);
  });

  it("newItem seeds each argument by type", () => {
    expect(
      newItem({
        name: "f",
        label: "F",
        args: [
          { name: "a", label: "A", type: "alert_id", required: true },
          { name: "b", label: "B", type: "bool", required: false },
        ],
      }),
    ).toEqual({ fn: "f", args: { a: "", b: false }, negate: false });
  });

  it("alertReferenceProblem waits for the list, then names missing and real-time", () => {
    expect(alertReferenceProblem("gone", ALERTS, false)).toBeNull();
    expect(alertReferenceProblem("gone", ALERTS, true)).toBe("missing");
    expect(alertReferenceProblem("rt", ALERTS, true)).toBe("realtime");
    expect(alertReferenceProblem("a1", ALERTS, true)).toBeNull();
    expect(alertReferenceProblem("", ALERTS, true)).toBeNull();
  });
});
