// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import StreamPicker from "./StreamPicker.vue";

const streams = [
  { label: raw("app_logs"), value: "app_logs" },
  { label: raw("audit_logs"), value: "audit_logs" },
];

let wrapper: VueWrapper | null = null;

const mountPicker = (props: Record<string, unknown>) => {
  wrapper = mount(StreamPicker, {
    props: { mode: "single", streams, selected: ["app_logs"], type: "logs", ...props },
    global: { plugins: [i18n] },
  });
  return wrapper;
};

const chip = () => wrapper!.find('[data-test="stream-picker-chip"]');
const trigger = () => wrapper!.find('[data-test="log-search-index-list-select-stream-trigger"]');

describe("StreamPicker chip", () => {
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("keeps the plain single-select label by default", () => {
    mountPicker({});

    expect(chip().exists()).toBe(false);
    expect(trigger().text()).toContain("app_logs");
  });

  it("shows the selected stream as a chip in single mode when asked", () => {
    mountPicker({ chip: true });

    expect(chip().text()).toBe("app_logs");
  });

  it("shows the placeholder instead of a chip with nothing selected", () => {
    mountPicker({ chip: true, selected: [] });

    expect(chip().exists()).toBe(false);
    expect(trigger().text()).toContain(i18n.global.t("search.selectStream"));
  });

  it("sizes the chip placeholder to the xs select and greys it while locked", () => {
    mountPicker({ chip: true, selected: [] });
    const placeholder = () =>
      trigger()
        .findAll("span")
        .find((span) => span.text() === i18n.global.t("search.selectStream"))!;

    expect(placeholder().classes()).toEqual(
      expect.arrayContaining(["text-xs", "text-select-placeholder"]),
    );
    expect(placeholder().classes()).not.toContain("text-sm");

    wrapper!.unmount();
    mountPicker({ chip: true, selected: [], locked: true });

    expect(placeholder().classes()).toContain("text-select-disabled-text");
    expect(placeholder().classes()).not.toContain("text-select-placeholder");
  });

  it("leaves multi mode to its own chips", () => {
    mountPicker({ chip: true, mode: "multi" });

    expect(chip().exists()).toBe(false);
  });
});
