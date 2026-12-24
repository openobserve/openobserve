// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { liveRegions } from "@/test/unit/helpers/liveRegions";
import FieldPanelRow from "./FieldPanelRow.vue";
import type { PanelField } from "./fieldPanel.types";

const FIELD: PanelField = {
  name: "service_name",
  dataType: "Utf8",
  ftsKey: false,
  isSchemaField: true,
  showValues: true,
};

function mountRow(onRowClick: () => void, armDrag: () => void) {
  const Host = defineComponent({
    setup: () => () =>
      h("div", { "data-test": "host-row", onClick: onRowClick }, [
        h(FieldPanelRow, {
          field: FIELD,
          actions: [],
          timestampColumn: "_timestamp",
          expandable: true,
          drag: true,
          dragEnabled: true,
          armDrag,
        }),
      ]),
  });
  return mount(Host, { attachTo: document.body });
}

describe("FieldPanelRow", () => {
  let wrapper: VueWrapper | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("keeps a drag grip click from toggling the row, while its mousedown still arms the drag", async () => {
    const onRowClick = vi.fn();
    const armDrag = vi.fn();
    wrapper = mountRow(onRowClick, armDrag);
    const grip = wrapper.find('[data-test="o-field-list-drag-indicator"]');

    await grip.trigger("mousedown");
    await grip.trigger("click");

    expect(armDrag).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("lets a click on the field label reach the row so it still toggles", async () => {
    const onRowClick = vi.fn();
    wrapper = mountRow(onRowClick, vi.fn());

    await wrapper.find('[data-test="logs-field-list-item-service_name"]').trigger("click");

    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  describe("Group by", () => {
    const groupByBtn = () =>
      wrapper!.find('[data-test="log-search-index-list-group-by-service_name-field-btn"]');
    const mountPlain = (props: Record<string, unknown> = {}) =>
      mount(FieldPanelRow, {
        props: { field: FIELD, actions: ["add-filter"], timestampColumn: "_timestamp", ...props },
      });

    it("is off unless the source offers it", () => {
      wrapper = mountPlain();
      expect(groupByBtn().exists()).toBe(false);
    });

    it("emits the field name when offered", async () => {
      wrapper = mountPlain({ groupBy: true });
      expect(groupByBtn().attributes("aria-label")).toBe("Group by this field");
      await groupByBtn().trigger("click");
      expect(wrapper.emitted("group-by")).toEqual([["service_name"]]);
    });

    it("marks the grouped field's row with the accent, not the column highlight", () => {
      wrapper = mountPlain({ grouped: true, highlight: true });
      const row = wrapper.find(".o-field-row").classes();
      expect(row).toContain("bg-accent/10!");
      expect(row).not.toContain("bg-field-list-row-hover-bg!");
    });
  });

  it("drops the add-filter action while filters are blocked", () => {
    wrapper = mount(FieldPanelRow, {
      props: { field: FIELD, actions: ["add-filter"], timestampColumn: "_timestamp" },
    });
    const addFilter = '[data-test="log-search-index-list-filter-service_name-field-btn"]';
    expect(wrapper.find(addFilter).exists()).toBe(true);
    wrapper.unmount();
    wrapper = mount(FieldPanelRow, {
      props: {
        field: FIELD,
        actions: ["add-filter"],
        timestampColumn: "_timestamp",
        filterBlocked: true,
      },
    });
    expect(wrapper.find(addFilter).exists()).toBe(false);
  });

  describe("counts status", () => {
    const mountStatus = (valuesStatus: string | null, attachTo?: HTMLElement) =>
      mount(FieldPanelRow, {
        attachTo,
        props: {
          field: FIELD,
          actions: [],
          timestampColumn: "_timestamp",
          expandable: true,
          expanded: true,
          valuesStatus: valuesStatus as never,
        },
      });
    const refresh = '[data-test="field-panel-row-refresh-values-service_name"]';
    const spinner = '[data-test="field-panel-row-values-updating-service_name"]';

    it("shows nothing without a status", () => {
      wrapper = mountStatus(null);
      expect(wrapper.find(refresh).exists()).toBe(false);
      expect(wrapper.find(spinner).exists()).toBe(false);
    });

    it.each([
      ["stale", "Counts are from an earlier run. Refresh counts"],
      ["failed", "Couldn't update counts. Retry"],
    ])("offers a refresh for %s counts that asks for this field", async (status, label) => {
      wrapper = mountStatus(status);
      const button = wrapper.find(refresh);
      expect(button.text()).toBe("");
      expect(button.attributes("aria-label")).toBe(label);
      await button.trigger("click");
      expect(wrapper.emitted("refresh-values")).toEqual([["service_name"]]);
    });

    it("keeps one button, focused and deaf to clicks, from stale through refreshing to failed", async () => {
      wrapper = mountStatus("stale", document.body);
      const button = wrapper.find(refresh).element as HTMLElement;
      button.focus();
      await wrapper.setProps({ valuesStatus: "refreshing" as never });
      expect(wrapper.find(refresh).element).toBe(button);
      expect(document.activeElement).toBe(button);
      expect(wrapper.find(refresh).attributes("aria-label")).toBe("Updating counts…");
      expect(wrapper.find(refresh).text()).toBe("");
      expect(wrapper.find(spinner).exists()).toBe(true);
      expect(liveRegions(button)).toEqual([]);
      await wrapper.find(refresh).trigger("click");
      expect(wrapper.emitted("refresh-values")).toBeUndefined();
      await wrapper.setProps({ valuesStatus: "failed" as never });
      expect(wrapper.find(refresh).element).toBe(button);
      expect(wrapper.find(spinner).exists()).toBe(false);
    });

    it("colours only a failed refresh as a warning", async () => {
      const warning = () => wrapper!.find(refresh).html().includes("text-icon-chip-warning-text");
      wrapper = mountStatus("stale");
      expect(warning()).toBe(false);
      await wrapper.setProps({ valuesStatus: "refreshing" as never });
      expect(warning()).toBe(false);
      await wrapper.setProps({ valuesStatus: "failed" as never });
      expect(warning()).toBe(true);
    });

    describe("in a list row", () => {
      const onRowClick = vi.fn();
      const status = ref<string | null>("stale");
      const spot = '[data-test="field-panel-row-refresh-done-service_name"]';
      const Host = defineComponent({
        setup: () => () =>
          h("div", { class: "o-field-list__row", onClick: onRowClick }, [
            h("span", { class: "o-field-list__row-button", tabindex: 0 }),
            h(FieldPanelRow, {
              field: FIELD,
              actions: ["interesting"],
              timestampColumn: "_timestamp",
              expandable: true,
              valuesStatus: status.value as never,
            }),
          ]),
      });
      beforeEach(() => {
        vi.useFakeTimers();
        onRowClick.mockClear();
        status.value = "stale";
        wrapper = mount(Host, { attachTo: document.body });
      });
      afterEach(() => vi.useRealTimers());

      it("never lets a click on the refresh spot reach the row, whatever the state", async () => {
        for (const next of ["stale", "refreshing", "failed"]) {
          status.value = next;
          await nextTick();
          await wrapper!.find(refresh).trigger("click");
        }
        expect(onRowClick).not.toHaveBeenCalled();
      });

      it("keeps the spot inert for a second after a refresh lands, then gives it up", async () => {
        status.value = "refreshing";
        await nextTick();
        status.value = null;
        await nextTick();
        expect(wrapper!.find(refresh).exists()).toBe(false);
        await wrapper!.find(spot).trigger("click");
        expect(onRowClick).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1100);
        await nextTick();
        expect(wrapper!.find(spot).exists()).toBe(false);
      });

      it("hands the button's focus to the row's expander when it goes away", async () => {
        (wrapper!.find(refresh).element as HTMLElement).focus();
        status.value = "refreshing";
        await nextTick();
        status.value = null;
        await nextTick();
        await nextTick();
        expect(document.activeElement).toBe(wrapper!.find(".o-field-list__row-button").element);
      });

      it("leaves focus elsewhere alone", async () => {
        (document.activeElement as HTMLElement | null)?.blur();
        status.value = null;
        await nextTick();
        await nextTick();
        expect(document.activeElement).toBe(document.body);
      });
    });
  });
});
