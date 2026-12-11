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

// One grouped multi-select covering BOTH alert Destinations and (enterprise-only)
// Workflows. The backend keeps them as two fields, so option values are
// type-tagged (`dest:<name>` / `wf:<id>`) and split apart again on change.
// The OSelect is stubbed so we can drive `update:model-value` directly and read
// the normalized option list it receives.

import { mount } from "@vue/test-utils";
import { describe, it, expect, vi, afterEach } from "vitest";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import AlertTargetsSelect from "./AlertTargetsSelect.vue";

const OSelectStub = {
  name: "OSelect",
  props: [
    "modelValue",
    "options",
    "multiple",
    "error",
    "collapsibleGroups",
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
  workflows: [] as string[],
  destinationOptions: [] as any[],
  workflowOptions: [] as any[],
  workflowsEnabled: false,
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

  describe("model value (combined, type-tagged)", () => {
    it("is empty when nothing is selected", () => {
      const wrapper = createWrapper();
      expect(select(wrapper).props("modelValue")).toEqual([]);
    });

    it("tags destinations with `dest:` and workflows with `wf:`", () => {
      const wrapper = createWrapper({
        destinations: ["slack", "pagerduty"],
        workflows: ["wf-1"],
        workflowsEnabled: true,
      });
      expect(select(wrapper).props("modelValue")).toEqual([
        "dest:slack",
        "dest:pagerduty",
        "wf:wf-1",
      ]);
    });

    it("tolerates null/undefined destinations and workflows props", () => {
      const wrapper = createWrapper({
        destinations: undefined as any,
        workflows: null as any,
      });
      expect(select(wrapper).props("modelValue")).toEqual([]);
    });

    it("is always a multi-select", () => {
      const wrapper = createWrapper();
      expect(select(wrapper).props("multiple")).not.toBe(false);
    });
  });

  describe("options", () => {
    it("OSS: a plain destinations list with no group headers and no workflows", () => {
      const wrapper = createWrapper({
        destinationOptions: ["slack", "email"],
        workflowOptions: [{ label: "Escalate", value: "wf-1" }],
        workflowsEnabled: false,
      });
      expect(select(wrapper).props("options")).toEqual([
        { label: "slack", value: "dest:slack" },
        { label: "email", value: "dest:email" },
      ]);
    });

    it("enterprise: grouped headers with destinations then workflows", () => {
      const wrapper = createWrapper({
        destinationOptions: ["slack"],
        workflowOptions: [{ label: "Escalate", value: "wf-1" }],
        workflowsEnabled: true,
      });
      expect(select(wrapper).props("options")).toEqual([
        { header: true, label: "Destinations" },
        { label: "slack", value: "dest:slack" },
        { header: true, label: "Workflows" },
        { label: "Escalate", value: "wf:wf-1" },
      ]);
    });

    it("locked: the Workflows header still shows with nothing selectable beneath it", () => {
      const wrapper = createWrapper({
        destinationOptions: ["slack"],
        workflowOptions: [{ label: "Escalate", value: "wf-1" }],
        workflowsEnabled: false,
        workflowsLocked: true,
      });
      expect(select(wrapper).props("options")).toEqual([
        { header: true, label: "Destinations" },
        { label: "slack", value: "dest:slack" },
        { header: true, label: "Workflows" },
      ]);
    });

    it("normalizes {label,value} destination options", () => {
      const wrapper = createWrapper({
        destinationOptions: [{ label: "Slack #ops", value: "slack" }],
      });
      expect(select(wrapper).props("options")).toEqual([
        { label: "Slack #ops", value: "dest:slack" },
      ]);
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
      const list = createWrapper({ destinationOptions: options, describe, list: true });
      const meta = list.findAll('[data-test="alert-destinations-list-option-meta"]');
      expect(meta.map((m) => m.text())).toEqual([
        "PagerDuty · events.pagerduty.com",
        `Slack webhook · ${i18n.global.t("alerts.form.destination.usedBy", { count: 3 }, 3)}`,
      ]);
    });

    it("normalizes plain-string workflow options", () => {
      const wrapper = createWrapper({
        workflowOptions: ["wf-1"],
        workflowsEnabled: true,
      });
      expect(select(wrapper).props("options")).toContainEqual({
        label: "wf-1",
        value: "wf:wf-1",
      });
    });

    it("falls back to the value as the label when an option has no label", () => {
      const wrapper = createWrapper({
        destinationOptions: [{ value: "slack" } as any],
      });
      expect(select(wrapper).props("options")).toEqual([{ label: "slack", value: "dest:slack" }]);
    });

    it("flags a selected destination absent from the options as Missing, not dropped", () => {
      const wrapper = createWrapper({
        destinations: ["slack", "deleted-dest"],
        destinationOptions: ["slack"],
      });
      expect(select(wrapper).props("options")).toEqual([
        { label: "slack", value: "dest:slack" },
        {
          label: "deleted-dest",
          value: "dest:deleted-dest",
          badge: "Missing",
          badgeMuted: true,
        },
      ]);
      // Not silently dropped: the missing name stays in the tagged model value too.
      expect(select(wrapper).props("modelValue")).toContain("dest:deleted-dest");
    });

    it("flags a selected workflow absent from the options as Missing", () => {
      const wrapper = createWrapper({
        workflows: ["deleted-wf"],
        workflowsEnabled: true,
      });
      const values = (select(wrapper).props("options") as any[])
        .filter((o) => !o.header)
        .map((o) => o.value);
      expect(values).toEqual(["wf:deleted-wf"]);
    });

    it("tolerates null/undefined option lists", () => {
      const wrapper = createWrapper({
        destinationOptions: undefined as any,
        workflowOptions: null as any,
        workflowsEnabled: true,
      });
      // no destinations means no Destinations header; Workflows keeps its header
      expect(select(wrapper).props("options")).toEqual([{ header: true, label: "Workflows" }]);
    });
  });

  describe("selection change (splitting the tagged values)", () => {
    it("splits a mixed selection back into destinations + workflows", async () => {
      const wrapper = createWrapper({ workflowsEnabled: true });
      select(wrapper).vm.$emit("update:modelValue", ["dest:slack", "wf:wf-1", "dest:email"]);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([["slack", "email"]]);
      expect(wrapper.emitted("update:workflows")?.[0]).toEqual([["wf-1"]]);
    });

    it("emits an empty workflows array when only destinations are picked", async () => {
      const wrapper = createWrapper();
      select(wrapper).vm.$emit("update:modelValue", ["dest:slack"]);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([["slack"]]);
      expect(wrapper.emitted("update:workflows")?.[0]).toEqual([[]]);
    });

    it("emits two empty arrays when the selection is cleared", async () => {
      const wrapper = createWrapper({ destinations: ["slack"] });
      select(wrapper).vm.$emit("update:modelValue", []);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([[]]);
      expect(wrapper.emitted("update:workflows")?.[0]).toEqual([[]]);
    });

    it("treats a non-array payload as an empty selection", async () => {
      const wrapper = createWrapper();
      select(wrapper).vm.$emit("update:modelValue", undefined);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([[]]);
      expect(wrapper.emitted("update:workflows")?.[0]).toEqual([[]]);
    });

    it("preserves names that themselves contain the tag prefix text", async () => {
      const wrapper = createWrapper();
      select(wrapper).vm.$emit("update:modelValue", ["dest:dest:weird"]);
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("update:destinations")?.[0]).toEqual([["dest:weird"]]);
    });
  });

  // The component exists to stop the "shake": propsCombined forces
  // destinations-first order, but the control keeps the user's CLICK order in an
  // internal `model` and only re-syncs when the value SET actually changes — so a
  // round-trip (emit → parent → props) must NOT reorder the selection.
  describe("ordered model (anti-shake)", () => {
    it("keeps the click order across a props round-trip (no reorder, no re-sync)", async () => {
      const wrapper = createWrapper({
        workflowsEnabled: true,
        destinationOptions: ["slack"],
        workflowOptions: [{ label: "Escalate", value: "wf-1" }],
      });
      // user picks the WORKFLOW first, then the destination
      select(wrapper).vm.$emit("update:modelValue", ["wf:wf-1", "dest:slack"]);
      await wrapper.vm.$nextTick();
      expect(select(wrapper).props("modelValue")).toEqual(["wf:wf-1", "dest:slack"]);

      // parent echoes the split fields back as props (destinations-first order)
      await wrapper.setProps({ destinations: ["slack"], workflows: ["wf-1"] });
      await wrapper.vm.$nextTick();

      // same SET → the watch must NOT reassign → click order is preserved
      expect(select(wrapper).props("modelValue")).toEqual(["wf:wf-1", "dest:slack"]);
    });

    it("DOES re-sync when the incoming set genuinely differs (external edit load)", async () => {
      const wrapper = createWrapper({ workflowsEnabled: true });
      await wrapper.setProps({ destinations: ["slack", "email"], workflows: [] });
      await wrapper.vm.$nextTick();
      expect(select(wrapper).props("modelValue")).toEqual(["dest:slack", "dest:email"]);
    });
  });

  describe("collapsible groups gate", () => {
    it("enables collapsible groups only in enterprise", () => {
      expect(select(createWrapper({ workflowsEnabled: true })).props("collapsibleGroups")).toBe(
        true,
      );
      expect(select(createWrapper({ workflowsEnabled: false })).props("collapsibleGroups")).toBe(
        false,
      );
    });
  });

  describe("selected-first ordering", () => {
    it("floats the selection to the top of each group on open", () => {
      // The stub declares untyped props, so a bare boolean attribute arrives as "".
      expect(
        select(createWrapper({ workflowsEnabled: true })).props("pinSelectedInGroups"),
      ).not.toBe(undefined);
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

  describe("empty slot", () => {
    it("OSS: says no destinations are available", () => {
      const wrapper = createWrapper({ workflowsEnabled: false });
      expect(wrapper.find(".o-select-empty").text()).toBe("No destinations available");
    });

    it("enterprise: says no destinations OR workflows are available", () => {
      const wrapper = createWrapper({ workflowsEnabled: true });
      expect(wrapper.find(".o-select-empty").text()).toBe("No Destinations Or Workflows Available");
    });
  });

  describe("action buttons", () => {
    it("emits refresh", async () => {
      const wrapper = createWrapper();
      await wrapper.find('[data-test="alert-settings-refresh-destinations-btn"]').trigger("click");
      expect(wrapper.emitted("refresh")).toHaveLength(1);
    });

    it("oneLine leaves refresh and New destination to the caller, so the picker has the line", () => {
      const wrapper = createWrapper({ oneLine: true });
      expect(wrapper.find('[data-test="alert-settings-refresh-destinations-btn"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="create-destination-btn"]').exists()).toBe(false);
    });

    it("emits create-destination", async () => {
      const wrapper = createWrapper();
      await wrapper.find('[data-test="create-destination-btn"]').trigger("click");
      expect(wrapper.emitted("create-destination")).toHaveLength(1);
    });

    it("hides the Create Workflow button in OSS", () => {
      const wrapper = createWrapper({ workflowsEnabled: false });
      expect(wrapper.find('[data-test="create-workflow-btn"]').exists()).toBe(false);
    });

    it.each([
      { workflowsEnabled: true },
      { workflowsEnabled: false, workflowsLocked: true },
      { workflowsEnabled: false, workflowsLocked: true, workflowsLicenseLocked: true },
    ])("draws no workflow button when the parent offers it (%o)", (state) => {
      const wrapper = createWrapper({ ...state, noWorkflowButton: true });
      expect(wrapper.find('[data-test="create-workflow-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="create-destination-btn"]').exists()).toBe(true);
    });

    it("shows and emits create-workflow in enterprise", async () => {
      const wrapper = createWrapper({ workflowsEnabled: true });
      const btn = wrapper.find('[data-test="create-workflow-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      expect(wrapper.emitted("create-workflow")).toHaveLength(1);
    });

    // Discoverable instead of absent: the family supports workflow routing
    // but this edition doesn't unlock it, so the button stays visible and
    // clickable — clicking opens the upgrade dialog instead of creating one.
    it("shows a clickable, locked Create Workflow button that opens the upgrade dialog", async () => {
      const wrapper = createWrapper({
        workflowsEnabled: false,
        workflowsLocked: true,
        workflowsLockMessage: "Upgrade to unlock workflows",
      });
      const btn = wrapper.find('[data-test="create-workflow-btn"]');
      expect(btn.exists()).toBe(true);
      expect(btn.attributes("disabled")).toBeUndefined();

      const { isOpen, close } = useEnterpriseUpgradeDialog();
      close();
      await btn.trigger("click");
      expect(isOpen.value).toBe(true);
      expect(wrapper.emitted("create-workflow")).toBeUndefined();
    });
  });

  it("shows a disabled Create Workflow button for a license lock and never opens the upgrade dialog", async () => {
    const wrapper = createWrapper({
      workflowsEnabled: false,
      workflowsLocked: true,
      workflowsLicenseLocked: true,
      workflowsLockMessage: "Locked: needs Workflows",
    });
    const btn = wrapper.find('[data-test="create-workflow-btn"]');
    expect(btn.exists()).toBe(true);
    expect(btn.attributes("disabled")).toBeDefined();

    const { isOpen, close } = useEnterpriseUpgradeDialog();
    close();
    await btn.trigger("click");
    expect(isOpen.value).toBe(false);
  });

  describe("selected workflows the closed group cannot list", () => {
    const lockedProps = {
      workflowsEnabled: false,
      workflowsLocked: true,
      workflows: ["wf1", "wf2"],
    };
    const row = (wrapper: any, value: string) =>
      select(wrapper)
        .props("options")
        .find((option: any) => option.value === value);

    it("lists them by name with the muted badge, falling back when the name is unknown", () => {
      const wrapper = createWrapper({
        ...lockedProps,
        lockedWorkflowNames: { wf1: "Restart pods" },
      });
      expect(row(wrapper, "wf:wf1")).toMatchObject({
        label: "Restart pods",
        badge: "Locked",
        badgeMuted: true,
      });
      expect(row(wrapper, "wf:wf2")).toMatchObject({ label: "Locked workflow", badge: "Locked" });
    });

    it("puts them under the Workflows header (no Destinations header when none are listed)", () => {
      const options = select(createWrapper(lockedProps)).props("options");
      expect(options.map((option: any) => option.label)).toEqual([
        "Workflows",
        "Locked workflow",
        "Locked workflow",
      ]);
    });

    it("lists them with no lock badge when an operator hid workflows", () => {
      const wrapper = createWrapper({
        workflows: ["wf1"],
        lockedWorkflowNames: { wf1: "Restart pods" },
      });
      expect(row(wrapper, "wf:wf1").label).toBe("Restart pods");
      expect(row(wrapper, "wf:wf1").badge).toBeUndefined();
    });

    it("renders the name on the real select's chip, never the raw value", () => {
      const wrapper = mount(AlertTargetsSelect, {
        global: { plugins: [i18n, store] },
        props: {
          ...baseProps,
          ...lockedProps,
          workflows: ["wf1"],
          lockedWorkflowNames: { wf1: "Restart pods" },
        },
      });
      expect(wrapper.text()).toContain("Restart pods");
      expect(wrapper.text()).not.toContain("wf:wf1");
    });

    it("keeps the value on removal, so the alert saves without it", () => {
      const wrapper = createWrapper({ ...lockedProps, workflows: ["wf1"] });
      select(wrapper).vm.$emit("update:modelValue", []);
      expect(wrapper.emitted("update:workflows")).toEqual([[[]]]);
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
        { label: "slack", value: "dest:slack" },
        { label: "pagerduty", value: "dest:pagerduty" },
      ]);
    });

    it("drops object options whose value is missing", () => {
      const wrapper = createWrapper({
        workflowsEnabled: true,
        workflowOptions: [
          { label: "no value" },
          { id: "wf-1", name: "nope" },
          { label: "Escalate", value: "wf-1" },
        ],
      });
      const values = (select(wrapper).props("options") as any[])
        .filter((o) => !o.header)
        .map((o) => o.value);
      expect(values).toEqual(["wf:wf-1"]);
    });

    it("survives an ENTIRELY empty API response (backend down)", () => {
      const wrapper = createWrapper({
        destinationOptions: [undefined, undefined],
        workflowOptions: [undefined],
        workflowsEnabled: true,
      });
      const rows = (select(wrapper).props("options") as any[]).filter((o) => !o.header);
      expect(rows).toEqual([]);
    });

    it("ignores nullish entries in the SELECTION as well", () => {
      const wrapper = createWrapper({
        destinations: [undefined, "slack", null] as any,
        workflows: [null, "wf-1"] as any,
        workflowsEnabled: true,
      });
      expect(select(wrapper).props("modelValue")).toEqual(["dest:slack", "wf:wf-1"]);
    });

    it("ignores non-string values coming back from the control", async () => {
      const wrapper = createWrapper({ workflowsEnabled: true });
      await select(wrapper).vm.$emit("update:modelValue", [
        null,
        "dest:slack",
        undefined,
        "wf:wf-1",
      ]);
      expect(wrapper.emitted("update:destinations")!.at(-1)).toEqual([["slack"]]);
      expect(wrapper.emitted("update:workflows")!.at(-1)).toEqual([["wf-1"]]);
    });
  });
});

describe("AlertTargetsSelect — checkbox list", () => {
  const list = (wrapper: any) => wrapper.find('[data-test="alert-destinations-list"]');

  it("shows a short plain destination list as checkboxes", () => {
    const wrapper = createWrapper({ list: true, destinationOptions: ["slack", "email"] });
    expect(list(wrapper).exists()).toBe(true);
  });

  it("names the checkbox group for screen readers", () => {
    const wrapper = createWrapper({ list: true, destinationOptions: ["slack"] });
    expect(list(wrapper).find('[role="group"]').attributes("aria-label")).toBe("Destination");
  });

  it("keeps the dropdown when a selected destination is missing, so its Missing badge stays visible", () => {
    const wrapper = createWrapper({
      list: true,
      destinations: ["deleted-dest"],
      destinationOptions: ["slack"],
    });
    expect(list(wrapper).exists()).toBe(false);
    expect(select(wrapper).exists()).toBe(true);
  });

  it("keeps the checkboxes when workflows are locked and none is selected", () => {
    const wrapper = createWrapper({
      list: true,
      workflowsLocked: true,
      destinationOptions: ["slack", "email"],
    });
    expect(list(wrapper).exists()).toBe(true);
  });

  it("keeps the dropdown when workflows add group headers", () => {
    const wrapper = createWrapper({
      list: true,
      workflowsEnabled: true,
      destinationOptions: ["slack"],
      workflowOptions: [{ label: "Escalate", value: "wf-1" }],
    });
    expect(list(wrapper).exists()).toBe(false);
  });
});

describe("AlertTargetsSelect list-mode usage text", () => {
  it("shows the alert count once for a suggested destination row", () => {
    const wrapper = createWrapper({
      destinationOptions: ["chat"],
      describe: { chat: { type: "Slack webhook", target: null, usedBy: 1 } },
      suggested: [{ name: "chat", alertCount: 1 }],
      list: true,
    });
    const meta = wrapper.get('[data-test="alert-destinations-list-option-meta"]').text();
    expect(meta.match(/Used by 1 alert/gi)?.length).toBe(1);
  });
});
