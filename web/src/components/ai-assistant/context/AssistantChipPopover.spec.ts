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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import type { ContextChip } from "@/composables/assistant";
import { DIALOG_DEPTH_KEY } from "@/lib/overlay/Dialog/dialogStacking";
import { raw } from "@/types/i18n";

import AssistantChipPopover from "./AssistantChipPopover.vue";

const PLANTED = "<img src=x onerror=alert(1)>";

const ROW: ContextChip = {
  id: "row-1",
  kind: "log_row",
  label: raw("Log row · cart · 13:57"),
  secondary: raw("default"),
  data: { message: PLANTED, _o2_id: "7", _original: "{}" },
  sizeBytes: 280,
  provenance: "door",
  sent: "serialized",
};

async function open(props: Record<string, unknown> = {}, provide: Record<string, number> = {}) {
  const anchor = document.createElement("span");
  anchor.innerHTML = '<button data-test="anchor">chip</button><button>remove</button>';
  document.body.append(anchor);
  const wrapper = mount(AssistantChipPopover, {
    props: { chip: ROW, open: true, anchor, ...props },
    global: { provide },
    attachTo: document.body,
  });
  await flushPromises();
  const popover = () =>
    document.body.querySelector<HTMLElement>('[data-test="assistant-chip-popover"]');
  const chipButton = anchor.querySelector<HTMLElement>('[data-test="anchor"]')!;
  return { wrapper, popover, anchor, chipButton };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("AssistantChipPopover: placement (#39)", () => {
  it("keeps the popover inside the assistant's panel, never past its edge", async () => {
    const panel = document.createElement("div");
    panel.setAttribute("data-assistant-root", "");
    document.body.append(panel);
    const anchor = document.createElement("span");
    panel.append(anchor);
    const wrapper = mount(AssistantChipPopover, {
      props: { chip: ROW, open: true, anchor },
      attachTo: document.body,
    });
    await flushPromises();
    const popover = wrapper.findComponent({ name: "OPopover" });
    expect(popover.props("collisionBoundary")).toBe(panel);
    expect(popover.props("contentClass")).toContain("max-w-(--reka-popper-available-width)");
  });
});

describe("AssistantChipPopover: withheld at the data level", () => {
  it("names the org's data level and where admins change it", async () => {
    const { popover } = await open({
      chip: { ...ROW, sent: "not_read", withheldAt: "aggregates" },
    });
    expect(popover()?.querySelector('[data-test="assistant-chip-withheld"]')?.textContent).toBe(
      "Not sent at this data level (Schema and aggregates).",
    );
  });

  it("says it through one small info glyph, not a line of its own", async () => {
    const { popover } = await open({
      chip: { ...ROW, sent: "not_read", withheldAt: "aggregates" },
    });
    const withheld = popover()!.querySelector<HTMLElement>(
      '[data-test="assistant-chip-withheld"]',
    )!;
    expect(withheld.closest("header")).not.toBeNull();
    expect(withheld.getAttribute("tabindex")).toBe("0");
  });

  it("says nothing of it on a chip that is sent", async () => {
    const { popover } = await open();
    expect(popover()?.querySelector('[data-test="assistant-chip-withheld"]')).toBeNull();
  });
});

describe("AssistantChipPopover: pasted text (D4 §3.9)", () => {
  it("shows the text and offers Paste into the message only on a pasted text chip", async () => {
    const pasted: ContextChip = {
      id: "paste:1",
      kind: "pasted_text",
      label: raw("Pasted text · 2 lines"),
      data: "a\nb",
      sizeBytes: 5,
      provenance: "attach",
      sent: "serialized",
    };
    const { wrapper, popover } = await open({ chip: pasted });
    expect(popover()!.querySelector('[data-test="assistant-chip-code"]')?.textContent).toBe("a\nb");
    popover()!.querySelector<HTMLElement>('[data-test="assistant-chip-paste-inline"]')!.click();
    expect(wrapper.emitted("paste-inline")).toHaveLength(1);
    document.body.innerHTML = "";
    const row = await open();
    expect(row.popover()!.querySelector('[data-test="assistant-chip-paste-inline"]')).toBeNull();
  });
});

describe("AssistantChipPopover: Open in {page}", () => {
  it("offers Open when the tray names a page, and emits it", async () => {
    const { wrapper, popover } = await open({ openLabel: raw("Open in Logs") });
    const button = popover()!.querySelector<HTMLElement>(
      '[data-test="assistant-chip-open-source"]',
    )!;
    expect(button.textContent?.trim()).toBe("Open in Logs");
    button.click();
    expect(wrapper.emitted("open-source")).toHaveLength(1);
  });

  it("offers no Open without a page to open", async () => {
    const { popover } = await open();
    expect(popover()!.querySelector('[data-test="assistant-chip-open-source"]')).toBeNull();
  });
});

describe("AssistantChipPopover", () => {
  it("shows provenance, the fields with internal ones greyed, and never renders HTML (CT-03 AC 1, 6)", async () => {
    const { popover } = await open();
    expect(popover()!.querySelector('[data-test="assistant-chip-provenance"]')?.textContent).toBe(
      `Added to this chat · default · ${JSON.stringify(ROW.data).length} characters`,
    );
    expect(popover()!.querySelectorAll("img")).toHaveLength(0);
    expect(popover()!.textContent).toContain(PLANTED);
    const internal = popover()!.querySelectorAll("[data-internal]");
    expect([...internal].map((el) => el.textContent?.trim().split(" ")[0])).toEqual([
      "_o2_id",
      "_original",
    ]);
    expect(popover()!.getAttribute("data-dd-privacy")).toBe("mask");
    expect(popover()!.hasAttribute("data-assistant-surface")).toBe(true);
  });

  it("positions by the chip it is given and leaves the chip's own popup semantics alone", async () => {
    const { anchor } = await open();
    expect(anchor.querySelector("[aria-haspopup]")).toBeNull();
    expect(anchor.hasAttribute("aria-haspopup")).toBe(false);
  });

  it("returns focus to the chip on Escape (U2)", async () => {
    const { wrapper, chipButton } = await open();
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flushPromises();
    expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
    expect(document.activeElement).toBe(chipButton);
  });

  it("keeps the focus a click outside gave, never pulling it back to the chip", async () => {
    const { wrapper, chipButton } = await open();
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    expect(document.activeElement).not.toBe(chipButton);
  });

  it("stacks above the sheet or dialog it opens in", async () => {
    await open();
    const page = document.body.querySelector<HTMLElement>("[data-o-popover-content]")!;
    expect(page.style.zIndex).toBe("6000");
    document.body.innerHTML = "";
    await open({}, { [DIALOG_DEPTH_KEY]: 1 });
    const sheet = document.body.querySelector<HTMLElement>("[data-o-popover-content]")!;
    expect(sheet.style.zIndex).toBe("7000");
  });

  it("draws the provenance line in body text, which keeps AA on the popover surface", async () => {
    const { popover } = await open();
    const line = popover()!.querySelector('[data-test="assistant-chip-provenance"]')!;
    expect(line.classList).toContain("text-text-body!");
  });

  it("toggles Hide internal fields to send them too (CT-03 AC 2)", async () => {
    const { wrapper, popover } = await open();
    const toggle = popover()!.querySelector<HTMLElement>(
      '[data-test="assistant-chip-trim-internal"] button, [data-test="assistant-chip-trim-internal"] [role="switch"]',
    );
    toggle!.click();
    await flushPromises();
    expect(wrapper.emitted("trim")).toEqual([[true]]);
  });

  it("removes the chip with one Remove, and each row with its own (CT-03 AC 7)", async () => {
    const { wrapper, popover } = await open({
      chip: {
        ...ROW,
        count: 2,
        data: [{ _timestamp: 1, service_name: "cart" }, { _timestamp: 2 }],
      },
    });
    expect(popover()!.querySelectorAll('[data-test="assistant-chip-remove-row"]')).toHaveLength(2);
    expect(
      popover()!.querySelector('[data-test="assistant-chip-remove"]')?.textContent?.trim(),
    ).toBe("Remove");
    popover()!.querySelectorAll<HTMLElement>('[data-test="assistant-chip-remove-row"]')[1].click();
    popover()!.querySelector<HTMLElement>('[data-test="assistant-chip-remove"]')!.click();
    expect(wrapper.emitted("remove-row")).toEqual([[1]]);
    expect(wrapper.emitted("remove")).toHaveLength(1);
  });

  it("shows an image at up to 20 rem with its name (CT-03 AC 8)", async () => {
    const image: ContextChip = { ...ROW, kind: "image", label: raw("shot.png"), data: undefined };
    const { popover } = await open({ chip: image, imageSrc: "data:image/png;base64,aGk=" });
    const img = popover()!.querySelector<HTMLImageElement>('[data-test="assistant-chip-image"]')!;
    expect(img.alt).toBe("shot.png");
    expect(img.className).toContain("max-h-80");
  });

  it("opens on its first action, and Tab at either edge hands focus back to the tray (CT-03 AC 5, U3)", async () => {
    const big = { ...ROW, data: { message: "z".repeat(2_000), _o2_id: "1" } };
    const { wrapper, chipButton } = await open({ chip: big });
    const actions = document.body.querySelector("[data-chip-actions]")!;
    expect(actions.contains(document.activeElement)).toBe(true);
    const tabbable = [
      ...document.body.querySelectorAll<HTMLElement>(
        '[data-test="assistant-chip-popover"] [tabindex="0"], [data-test="assistant-chip-popover"] button',
      ),
    ];
    tabbable[0].focus();
    tabbable[0].dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }),
    );
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    expect(document.activeElement).toBe(chipButton);
    tabbable.at(-1)!.focus();
    tabbable.at(-1)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(wrapper.emitted("tab-out")).toHaveLength(1);
  });

  it("states the size as characters in the locale's digits (U15)", async () => {
    const { popover } = await open({ chip: { ...ROW, data: { message: "q".repeat(1_500) } } });
    expect(
      popover()!.querySelector('[data-test="assistant-chip-provenance"]')?.textContent,
    ).toContain("1,514 characters");
  });
});
