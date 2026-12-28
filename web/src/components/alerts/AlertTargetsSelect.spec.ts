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

// The alert Destinations multi-select. The OSelect is stubbed so we can drive
// `update:model-value` directly and read the normalized option list it receives.

import { mount } from "@vue/test-utils";
import { describe, it, expect, vi, afterEach } from "vitest";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import AlertTargetsSelect from "./AlertTargetsSelect.vue";

const OSelectStub = {
  name: "OSelect",
  props: [
    "modelValue",
    "options",
    "multiple",
    "error",
    "disabled",
    "pinSelectedInGroups",
    "dropdownStyle",
  ],
  emits: ["update:modelValue"],
  template: `<div class="o-select" :data-error="String(error)" :data-multiple="String(multiple)">
    <span class="o-select-empty"><slot name="empty" /></span>
  </div>`,
};

const baseProps = {
  destinations: [] as string[],
  destinationOptions: [] as any[],
};

function createWrapper(props: Record<string, any> = {}) {
  return mount(AlertTargetsSelect, {
    global: {
      plugins: [i18n, store],
      stubs: {
        OSelect: OSelectStub,
        OIcon: { name: "OIcon", props: ["name", "size"], template: "<i />" },
      },
    },
    props: { ...baseProps, ...props },
  });
}

const select = (wrapper: any) => wrapper.findComponent({ name: "OSelect" });

describe("AlertTargetsSelect", () => {
  afterEach(() => vi.clearAllMocks());

  describe("model value", () => {
    it("is empty when nothing is selected", () => {
      const wrapper = createWrapper();
      expect(select(wrapper).props("modelValue")).toEqual([]);
    });

    it("is the selected destination names", () => {
      const wrapper = createWrapper({ destinations: ["slack", "pagerduty"] });
      expect(select(wrapper).props("modelValue")).toEqual(["slack", "pagerduty"]);
    });

    it("tolerates a null/undefined destinations prop", () => {
      const wrapper = createWrapper({ destinations: undefined as any });
      expect(select(wrapper).props("modelValue")).toEqual([]);
    });

    it("is always a multi-select", () => {
      const wrapper = createWrapper();
      expect(select(wrapper).props("multiple")).not.toBe(false);
    });
  });

  describe("options", () => {
    it("is a plain destinations list with no group headers", () => {
      const wrapper = createWrapper({ destinationOptions: ["slack", "email"] });
      expect(select(wrapper).props("options")).toEqual([
        { label: "slack", value: "slack" },
        { label: "email", value: "email" },
      ]);
    });

    it("normalizes {label,value} destination options", () => {
      const wrapper = createWrapper({
        destinationOptions: [{ label: "Slack #ops", value: "slack" }],
      });
      expect(select(wrapper).props("options")).toEqual([{ label: "Slack #ops", value: "slack" }]);
    });

    it("says a destination is not used only when its usage is known", () => {
      const describe = {
        loading: { type: "Email", target: null, usedBy: null },
        idle: { type: "Email", target: null, usedBy: 0 },
      };
      const rows = select(
        createWrapper({ destinationOptions: ["loading", "idle"], describe }),
      ).props("options");
      expect(rows.map((o: any) => o.detail)).toEqual(["Email", "Email · not used yet"]);
    });

    it("describe names each destination's type and target in its row and search, not its chip", () => {
      const describe = {
        pager: { type: "PagerDuty", target: "events.pagerduty.com" },
        chat: { type: "Slack webhook", target: null, usedBy: 3 },
      };
      const options = ["pager", "chat"];
      const rows = select(createWrapper({ destinationOptions: options, describe })).props(
        "options",
      );
      expect(rows.map((o: any) => [o.label, o.listLabel, o.searchText])).toEqual([
        ["pager", "pager · PagerDuty · events.pagerduty.com", "PagerDuty events.pagerduty.com"],
        ["chat", "chat · Slack webhook", "Slack webhook"],
      ]);
      expect(
        select(createWrapper({ destinationOptions: options, describe })).props("dropdownStyle"),
      ).toBeTruthy();
      expect(select(createWrapper({ destinationOptions: options })).props("dropdownStyle")).toBe(
        undefined,
      );
    });

    it("falls back to the value as the label when an option has no label", () => {
      const wrapper = createWrapper({
        destinationOptions: [{ value: "slack" } as any],
      });
      expect(select(wrapper).props("options")).toEqual([{ label: "slack", value: "slack" }]);
    });

    it("flags a selected destination absent from the options as Missing, not dropped", () => {
      const wrapper = createWrapper({
        destinations: ["slack", "deleted-dest"],
        destinationOptions: ["slack"],
      });
      expect(select(wrapper).props("options")).toEqual([
        { label: "slack", value: "slack" },
        {
          label: "deleted-dest",
          value: "deleted-dest",
          badge: "Missing",
          badgeMuted: true,
        },
      ]);
      expect(select(wrapper).props("modelValue")).toContain("deleted-dest");
    });

    it("tolerates a null/undefined option list", () => {
      const wrapper = createWrapper({ destinationOptions: undefined as any });
      expect(select(wrapper).props("options")).toEqual([]);
    });

    it("lists suggested destinations first under their own header", () => {
      const wrapper = createWrapper({
        destinationOptions: ["slack", "email"],
        suggested: [{ name: "email", alertCount: 2 }],
      });
      const rows = select(wrapper).props("options") as any[];
      expect(rows.map((o) => o.label)).toEqual(["Suggested", "email", "All Destinations", "slack"]);
      expect(rows.filter((o) => o.header)).toHaveLength(2);
    });
  });

  describe("selection change", () => {
    it("emits the picked destination names", async () => {
      const wrapper = createWrapper();
      select(wrapper).vm.$emit("update:modelValue", ["slack", "email"]);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([["slack", "email"]]);
    });

    it("emits an empty array when the selection is cleared", async () => {
      const wrapper = createWrapper({ destinations: ["slack"] });
      select(wrapper).vm.$emit("update:modelValue", []);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([[]]);
    });

    it("treats a non-array payload as an empty selection", async () => {
      const wrapper = createWrapper();
      select(wrapper).vm.$emit("update:modelValue", undefined);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([[]]);
    });
  });

  describe("selected-first ordering", () => {
    it("floats the selection to the top of each group on open", () => {
      // The stub declares untyped props, so a bare boolean attribute arrives as "".
      expect(select(createWrapper()).props("pinSelectedInGroups")).not.toBe(undefined);
    });
  });

  describe("error state", () => {
    it("is not in error by default", () => {
      const wrapper = createWrapper();
      expect(select(wrapper).props("error")).toBeFalsy();
    });

    it("forwards the error prop to the select", () => {
      const wrapper = createWrapper({ error: true });
      expect(select(wrapper).props("error")).toBe(true);
      expect(wrapper.find(".o-select").attributes("data-error")).toBe("true");
    });
  });

  it("says no destinations are available when the list is empty", () => {
    const wrapper = createWrapper();
    expect(wrapper.find(".o-select-empty").text()).toBe("No destinations available");
  });

  describe("action buttons", () => {
    it("emits refresh", async () => {
      const wrapper = createWrapper();
      await wrapper.find('[data-test="alert-settings-refresh-destinations-btn"]').trigger("click");
      expect(wrapper.emitted("refresh")).toHaveLength(1);
    });

    it("emits create-destination", async () => {
      const wrapper = createWrapper();
      await wrapper.find('[data-test="create-destination-btn"]').trigger("click");
      expect(wrapper.emitted("create-destination")).toHaveLength(1);
    });
  });

  // ── Malformed / partially-loaded lists ─────────────────────────────────────
  // REGRESSION: with the backend unreachable, `getFormattedDestinations` maps
  // `destination.name` over rows that have no `name`, producing [undefined].
  // `norm()` then read `.value` off undefined INSIDE a computed, which throws
  // during render — and because this control sits in the alert form, the whole
  // page went blank instead of simply showing an empty dropdown. A degraded API
  // must degrade the list, never the page.
  describe("resilience to malformed option/selection data", () => {
    it("renders (does not throw) when destinationOptions contains undefined", () => {
      expect(() => createWrapper({ destinationOptions: [undefined, null, "slack"] })).not.toThrow();
    });

    it("drops the bad entries and keeps the good ones", () => {
      const wrapper = createWrapper({
        destinationOptions: [undefined, "slack", null, "", "pagerduty"],
      });
      expect(select(wrapper).props("options")).toEqual([
        { label: "slack", value: "slack" },
        { label: "pagerduty", value: "pagerduty" },
      ]);
    });

    it("drops object options whose value is missing", () => {
      const wrapper = createWrapper({
        destinationOptions: [{ label: "no value" }, { label: "Slack", value: "slack" }],
      });
      expect((select(wrapper).props("options") as any[]).map((o) => o.value)).toEqual(["slack"]);
    });

    it("survives an ENTIRELY empty API response (backend down)", () => {
      const wrapper = createWrapper({ destinationOptions: [undefined, undefined] });
      expect(select(wrapper).props("options")).toEqual([]);
    });

    it("ignores nullish entries in the SELECTION as well", () => {
      const wrapper = createWrapper({ destinations: [undefined, "slack", null] as any });
      expect(select(wrapper).props("modelValue")).toEqual(["slack"]);
    });

    it("ignores non-string values coming back from the control", async () => {
      const wrapper = createWrapper();
      await select(wrapper).vm.$emit("update:modelValue", [null, "slack", undefined]);
      expect(wrapper.emitted("update:destinations")!.at(-1)).toEqual([["slack"]]);
    });
  });

  describe("AutoResolve group", () => {
    const AUTORESOLVES = [
      { label: "Restart payments pods", value: "s1" },
      { label: "Scale checkout workers", value: "s-scale" },
    ];
    const grouped = (props: Record<string, any> = {}) =>
      createWrapper({
        destinationOptions: ["slack", "email"],
        autoResolveOptions: AUTORESOLVES,
        ...props,
      });

    it("lists destinations, then the AutoResolves under their own header, values tagged by kind", () => {
      expect(select(grouped()).props("options")).toEqual([
        { header: true, label: "Destinations" },
        { label: "slack", value: "dest:slack" },
        { label: "email", value: "dest:email" },
        { header: true, label: "AutoResolve" },
        { label: "Restart payments pods", value: "ar:s1" },
        { label: "Scale checkout workers", value: "ar:s-scale" },
      ]);
    });

    it("gives each AutoResolve row its goal as the second line, as a described destination has", () => {
      const options = select(
        grouped({
          destinationOptions: ["slack"],
          describe: { slack: { type: "Webhook", target: "", usedBy: 0 } },
          autoResolveOptions: [
            { label: "Scale checkout workers", value: "s-scale", detail: "Add workers on lag" },
          ],
        }),
      ).props("options") as any[];
      expect(options.find((o) => o.value === "dest:slack")?.detail).toBe("Webhook · not used yet");
      expect(options.find((o) => o.value === "ar:s-scale")).toEqual({
        label: "Scale checkout workers",
        value: "ar:s-scale",
        detail: "Add workers on lag",
      });
    });

    it("draws the goal line under an AutoResolve row without a described destination", () => {
      const wrapper = mount(AlertTargetsSelect, {
        global: {
          plugins: [i18n, store],
          stubs: {
            OSelect: {
              name: "OSelect",
              props: ["options", "dropdownStyle"],
              template: `<div><div v-for="o in options" :key="o.value ?? o.label" class="row">
                <slot name="option" :option="o">{{ o.label }}</slot></div></div>`,
            },
            OIcon: true,
          },
        },
        props: {
          ...baseProps,
          destinationOptions: ["slack"],
          autoResolveOptions: [
            { label: "Scale checkout workers", value: "s-scale", detail: "Add workers on lag" },
          ],
        },
      });
      expect(select(wrapper).props("dropdownStyle")).toBeTruthy();
      expect(wrapper.text()).toContain("Add workers on lag");
    });

    it("keeps the Suggested and All headers of the destinations", () => {
      const options = select(grouped({ suggested: [{ name: "email", alertCount: 2 }] })).props(
        "options",
      ) as any[];
      expect(options.filter((o) => o.header).map((o) => o.label)).toEqual([
        "Suggested",
        "All Destinations",
        "AutoResolve",
      ]);
      expect(options.find((o) => o.label === "email")?.value).toBe("dest:email");
    });

    it("disables the select while the parent saves", async () => {
      const wrapper = grouped();
      expect(select(wrapper).props("disabled")).toBeFalsy();
      await wrapper.setProps({ disabled: true });
      expect(select(wrapper).props("disabled")).toBe(true);
    });

    it("selects both kinds through their tags", () => {
      const wrapper = grouped({ destinations: ["slack"], autoResolves: ["s1"] });
      expect(select(wrapper).props("modelValue")).toEqual(["dest:slack", "ar:s1"]);
    });

    it("splits a change back into destinations and AutoResolves", async () => {
      const wrapper = grouped();
      await select(wrapper).vm.$emit("update:modelValue", ["ar:s-scale", "dest:email"]);
      expect(wrapper.emitted("update:destinations")!.at(-1)).toEqual([["email"]]);
      expect(wrapper.emitted("update:autoResolves")!.at(-1)).toEqual([["s-scale"]]);
    });

    it("takes a selection the parent narrowed, such as one AutoResolve replacing another", async () => {
      const wrapper = grouped({ autoResolves: ["s1"] });
      await select(wrapper).vm.$emit("update:modelValue", ["ar:s1", "ar:s-scale"]);
      await wrapper.setProps({ autoResolves: ["s-scale"] });
      expect(select(wrapper).props("modelValue")).toEqual(["ar:s-scale"]);
    });

    it("stays a plain destinations select with no AutoResolve to offer", async () => {
      const wrapper = grouped({ autoResolveOptions: [], destinations: ["slack"] });
      expect(select(wrapper).props("options")).toEqual([
        { label: "slack", value: "slack" },
        { label: "email", value: "email" },
      ]);
      expect(select(wrapper).props("modelValue")).toEqual(["slack"]);
      await select(wrapper).vm.$emit("update:modelValue", ["email"]);
      expect(wrapper.emitted("update:destinations")!.at(-1)).toEqual([["email"]]);
      expect(wrapper.emitted("update:autoResolves")).toBeUndefined();
    });
  });
});
