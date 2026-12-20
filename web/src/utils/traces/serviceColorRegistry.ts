// Copyright 2026 OpenObserve Inc.
import { shallowRef } from "vue";
import { getServiceColorHex, getSpanColorHex } from "@/utils/traces/traceColors";

// Light and dark draw a slot in different hues, so a theme change drops the cache and recomputes whatever is shown.
const colors = shallowRef(new Map<string, string>());
window.addEventListener("themeColorChanged", () => (colors.value = new Map()));

export function getOrSetServiceColor(name: string): string {
  let color = colors.value.get(name);
  if (color === undefined) {
    color = name ? getServiceColorHex(name) : getSpanColorHex(0);
    colors.value.set(name, color);
  }
  return color;
}
