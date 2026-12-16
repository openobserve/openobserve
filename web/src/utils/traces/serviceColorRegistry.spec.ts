// Copyright 2026 OpenObserve Inc.
import { describe, expect, it, vi } from "vitest";
import { computed } from "vue";
import { invalidateChartTheme } from "@/utils/chartTheme";
import { getServiceColorHex, getSpanColorHex } from "./traceColors";
import { getOrSetServiceColor } from "./serviceColorRegistry";

const SPAN_SLOTS = Array.from({ length: 16 }, (_, i) => getSpanColorHex(i + 1));

describe("serviceColorRegistry", () => {
  it("derives a service's color from its name, whatever was colored before it", () => {
    const services = ["checkout-api", "payment", "cart", "frontend"];

    for (const order of [services, [...services].reverse()]) {
      for (const name of order) {
        expect(getOrSetServiceColor(name)).toBe(getServiceColorHex(name));
      }
    }
  });

  it("recomputes a color already on screen when the theme changes", () => {
    const root = document.documentElement.style;
    const token = `--color-trace-span-${SPAN_SLOTS.indexOf(getServiceColorHex("cart")) + 1}`;
    const color = computed(() => getOrSetServiceColor("cart"));
    const before = color.value;

    root.setProperty(token, "#123456");
    invalidateChartTheme();
    window.dispatchEvent(new CustomEvent("themeColorChanged"));
    expect(color.value).toBe("#123456");

    root.removeProperty(token);
    invalidateChartTheme();
    window.dispatchEvent(new CustomEvent("themeColorChanged"));
    expect(color.value).toBe(before);
  });

  it("resolves a service once per theme, however many spans ask for it", () => {
    const resolve = vi.spyOn(window, "getComputedStyle");
    for (let i = 0; i < 100; i++) getOrSetServiceColor("asked-often");
    expect(resolve.mock.calls.length).toBeLessThanOrEqual(1);
    resolve.mockRestore();
  });

  it("returns a fallback color for an empty name", () => {
    expect(getOrSetServiceColor("")).toMatch(/^#[0-9a-fA-F]{6}$/);
  });
});
