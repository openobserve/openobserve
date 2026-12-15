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

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import OSelect from "./OSelect.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";

vi.mock("@tanstack/vue-virtual", async () => {
  const { computed, unref } = await import("vue");
  return {
    useVirtualizer: (options: { count: number } | { value: { count: number } }) =>
      computed(() => {
        const { count } = unref(options as { count: number });
        return {
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 56,
              size: 56,
              end: (index + 1) * 56,
              lane: 0,
            })),
          getTotalSize: () => count * 56,
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});

const LONG = "claude-code/cli, claude-code/claude-desktop, claude-code/claude-vscode";

describe("OSelect option sub-label", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  async function subLabelLines(option: Record<string, unknown>) {
    wrapper = mount(OSelect, { attachTo: document.body, props: { options: [option] } });
    await wrapper.find("button").trigger("click");
    await flushPromises();
    const sub = wrapper.findAllComponents(OTruncatedText).find((c) => c.text() === LONG);
    return sub?.props("lines");
  }

  it("clamps a sub-label to the one line its fixed-height row holds", async () => {
    expect(await subLabelLines({ label: "claude-code", value: "c", subLabel: LONG })).toBe(1);
  });

  it("keeps two lines where the palette row is sized for them", async () => {
    expect(
      await subLabelLines({
        label: "Palette",
        value: "p",
        subLabel: LONG,
        colorPalette: ["#000", "#fff"],
      }),
    ).toBe(2);
  });
});
