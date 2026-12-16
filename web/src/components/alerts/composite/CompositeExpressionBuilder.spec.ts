// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import CompositeExpressionBuilder from "./CompositeExpressionBuilder.vue";
import i18n from "@/locales";

type SelectedChild = {
  alert_id: string;
  name?: string;
  accessible: boolean;
  level?: string | null;
};

const selectedChildren: SelectedChild[] = [
  { alert_id: "id-a", name: "High error rate", accessible: true, level: "critical" },
  { alert_id: "id-b", name: "High latency", accessible: true, level: "warning" },
  { alert_id: "id-c", name: "Database unavailable", accessible: true, level: "ok" },
];

const mountBuilder = (modelValue: string, children: SelectedChild[] = selectedChildren) =>
  mount(CompositeExpressionBuilder, {
    props: { modelValue, selectedChildren: children },
    global: { plugins: [i18n] },
  });

describe("CompositeExpressionBuilder", () => {
  it("defaults two newly selected children to an ID-backed AND expression", async () => {
    const wrapper = mountBuilder("", selectedChildren.slice(0, 1));
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    await wrapper.setProps({ selectedChildren: selectedChildren.slice(0, 2) });

    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toBe("{id-a} && {id-b}");
    await wrapper.setProps({ modelValue: "{id-a} && {id-b}" });
    expect(wrapper.find('[data-test="alerts-composite-expression-live"]').exists()).toBe(true);
  });

  it("keeps a cleared expression empty, with the error, instead of refilling it with AND", async () => {
    const wrapper = mountBuilder("{id-a} || {id-b}", selectedChildren.slice(0, 2));
    const input = wrapper.find('[data-test="alerts-composite-expression-input-field"]');
    await input.setValue("");
    // The parent hands back a new children array with every draft update.
    await wrapper.setProps({ modelValue: "", selectedChildren: selectedChildren.slice(0, 2) });

    expect(wrapper.emitted("update:modelValue")).toEqual([[""]]);
    expect((input.element as HTMLInputElement).value).toBe("");
    expect(wrapper.find('[data-test="alerts-composite-expression-live"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alerts-composite-expression-error"]').exists()).toBe(true);
  });

  it("shows no live render for an empty expression and names the input without a visible label", () => {
    const wrapper = mountBuilder("", selectedChildren.slice(0, 1));

    expect(wrapper.find('[data-test="alerts-composite-expression-live"]').exists()).toBe(false);
    expect(wrapper.find("label").exists()).toBe(false);
    expect(
      wrapper
        .find('[data-test="alerts-composite-expression-input-field"]')
        .attributes("aria-label"),
    ).toBe(i18n.global.t("alerts.composite.expression"));
  });

  it("renders a live pill per operand without leaking IDs or child names", () => {
    const wrapper = mountBuilder("{id-a} || ({id-b} && !{id-c})");
    const live = wrapper.find('[data-test="alerts-composite-expression-live"]');

    expect(live.text()).toContain("A");
    expect(live.text()).toContain("B");
    expect(live.text()).toContain("C");
    expect(live.text()).not.toContain("id-a");
    expect(live.text()).not.toContain("High error rate");
  });

  it("reads and inserts operators as words while storing symbols, and keeps typed text", async () => {
    const wrapper = mountBuilder("{id-a}", selectedChildren.slice(0, 2));
    const input = wrapper.find('[data-test="alerts-composite-expression-input-field"]');

    expect(wrapper.find('[data-test="alerts-composite-expression-live"]').text()).toBe("A");
    await wrapper.find('[data-test="alerts-composite-expression-and"]').trigger("click");
    expect(wrapper.emitted("update:modelValue")?.at(-1)?.[0]).toBe("{id-a} &&");

    await wrapper.setProps({ modelValue: "{id-a} &&" });
    await input.setValue("A AND ");
    await wrapper.setProps({ modelValue: "{id-a} && " });
    expect((input.element as HTMLInputElement).value).toBe("A AND ");

    await input.setValue("A&&!B");
    const emits = wrapper.emitted("update:modelValue")?.length;
    await input.trigger("blur");
    expect((input.element as HTMLInputElement).value).toBe("A AND NOT B");
    expect(wrapper.emitted("update:modelValue")).toHaveLength(emits ?? 0);
    expect(wrapper.emitted("update:modelValue")?.at(-1)?.[0]).toBe("{id-a}&&!{id-b}");
  });

  it("places an operand via its letter chip without disturbing a custom expression", async () => {
    const wrapper = mountBuilder("{id-a} && {id-b}", selectedChildren.slice(0, 2));
    await wrapper.find('[data-test="alerts-composite-expression-insert-id-b"]').trigger("click");

    expect(wrapper.emitted("update:modelValue")?.at(-1)?.[0]).toBe("{id-a} && {id-b} {id-b}");
  });

  it("reports invalid until the expression uses exactly the selected child set", () => {
    const wrapper = mountBuilder("{id-a} && {id-b}");
    const validation = wrapper.emitted("validation")?.at(-1)?.[0];

    expect(validation).toEqual(
      expect.objectContaining({
        valid: false,
        used_child_ids: ["id-a", "id-b"],
        unused_child_ids: ["id-c"],
      }),
    );
    expect(wrapper.find('[data-test="alerts-composite-expression-error"]').exists()).toBe(true);
  });

  it("lists unused children so they can be placed, never removing them silently", async () => {
    const wrapper = mountBuilder("{id-a} && {id-b}", selectedChildren.slice(0, 2));
    await wrapper.setProps({ selectedChildren });

    expect(wrapper.emitted("update:modelValue") ?? []).toHaveLength(0);
    expect(wrapper.find('[data-test="alerts-composite-operand-tray-id-c"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="alerts-composite-expression-unused"]').text()).toContain(
      "Database unavailable",
    );
  });

  it("offers keyboard-reachable, screen-reader-labelled builder controls", () => {
    const wrapper = mountBuilder("{id-a} && {id-b}", selectedChildren.slice(0, 2));
    for (const selector of [
      "alerts-composite-expression-and",
      "alerts-composite-expression-or",
      "alerts-composite-expression-not",
      "alerts-composite-expression-open-group",
      "alerts-composite-expression-close-group",
    ]) {
      const control = wrapper.find(`[data-test="${selector}"]`);
      expect(control.attributes("aria-label")).toBeTruthy();
      expect(control.attributes("tabindex") ?? "0").not.toBe("-1");
    }
  });

  it("waits to show the expression error while the caller says there was no input yet", () => {
    const wrapper = mount(CompositeExpressionBuilder, {
      props: { modelValue: "", selectedChildren: [], showErrors: false },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find('[data-test="alerts-composite-expression-error"]').exists()).toBe(false);
  });

  it("shows and hides the raw expression with its toggle", async () => {
    const wrapper = mount(CompositeExpressionBuilder, {
      props: { modelValue: "{id-a} && {id-b}", selectedChildren: selectedChildren.slice(0, 2) },
      global: { plugins: [i18n] },
    });
    const raw = () => wrapper.find('[data-test="alerts-composite-expression-advanced"]');
    const toggle = () => wrapper.find('[data-test="alerts-composite-expression-advanced-toggle"]');
    expect(raw().exists()).toBe(false);
    expect(toggle().attributes("aria-expanded")).toBe("false");
    await toggle().trigger("click");
    expect(raw().exists()).toBe(true);
    expect(toggle().attributes("aria-expanded")).toBe("true");
    // A focused textarea below the scroller's edge brings itself back into view.
    const field = raw().find("textarea");
    const reveal = vi.fn();
    (field.element as HTMLElement).scrollIntoView = reveal;
    await field.trigger("focusin");
    await flushPromises();
    expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    await toggle().trigger("click");
    expect(raw().exists()).toBe(false);
    expect(toggle().attributes("aria-expanded")).toBe("false");
  });

  it("waits for a sub-alert or an expression before calling the draft invalid", async () => {
    const wrapper = mountBuilder("", []);
    expect(wrapper.find('[data-test="alerts-composite-expression-error"]').exists()).toBe(false);

    await wrapper.setProps({ selectedChildren: selectedChildren.slice(0, 1) });
    expect(wrapper.find('[data-test="alerts-composite-expression-error"]').text()).toBe(
      i18n.global.t("alerts.composite.invalidExpression"),
    );
  });

  it("shows one expression field until there is an expression to render", async () => {
    const wrapper = mountBuilder("", []);
    expect(wrapper.find('[data-test="alerts-composite-expression-live"]').exists()).toBe(false);

    await wrapper.setProps({ modelValue: "{id-a} && {id-b}", selectedChildren });
    expect(wrapper.find('[data-test="alerts-composite-expression-live"]').exists()).toBe(true);
  });

  // A live region created together with its content is not announced.
  it("fills the preview into a live region that is already there", async () => {
    const wrapper = mountBuilder("", []);
    const region = wrapper.find('[data-test="alerts-composite-expression-live-region"]');
    expect(region.attributes("aria-live")).toBe("polite");
    expect(region.text()).toBe("");

    await wrapper.setProps({ modelValue: "{id-a} && {id-b}", selectedChildren });
    const filled = wrapper.find('[data-test="alerts-composite-expression-live-region"]');
    expect(filled.element).toBe(region.element);
    expect(filled.find('[data-test="alerts-composite-expression-live"]').exists()).toBe(true);
  });

  it("names the rendered expression a preview for screen readers, with no visible caption", () => {
    const wrapper = mountBuilder("{id-a} && {id-b}");
    const live = wrapper.find('[data-test="alerts-composite-expression-live"]');

    expect(live.attributes("role")).toBe("group");
    expect(live.attributes("aria-label")).toBe("Expression preview");
    expect(wrapper.text()).not.toContain("Expression preview");
  });

  it("never calls the alerts it combines children", () => {
    const wrapper = mountBuilder("{id-a} && {id-b}");

    expect(wrapper.find('[data-test="alerts-composite-expression-unused"]').exists()).toBe(true);
    expect(wrapper.text()).not.toMatch(/child/i);
  });
});
