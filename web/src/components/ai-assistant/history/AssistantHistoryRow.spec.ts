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

import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { nextTick } from "vue";

import type { HistoryRow } from "@/composables/assistant";
import { raw } from "@/types/i18n";

import { historyRow, historyStubs } from "../__tests__/fakeAssistant";
import AssistantHistoryRow, { type AssistantHistoryRowProps } from "./AssistantHistoryRow.vue";
import { CHAT_ACTION_ORDER } from "./chatActions";

function setup(row: Partial<HistoryRow> = {}, props: Partial<AssistantHistoryRowProps> = {}) {
  return mount(AssistantHistoryRow, {
    props: {
      row: historyRow(row),
      current: false,
      mode: "popover",
      pending: null,
      tabbable: true,
      serverMode: true,
      serverPins: true,
      timezone: "UTC",
      ...props,
    },
    global: { stubs: historyStubs },
    attachTo: document.body,
  });
}

// The menus mount once the row is pointed at, as a long list keeps them unmounted until then.
async function armed(row: Partial<HistoryRow> = {}, props: Partial<AssistantHistoryRowProps> = {}) {
  const wrapper = setup(row, props);
  await wrapper.get('[data-test="assistant-history-item"]').trigger("pointerenter");
  return wrapper;
}

// Rename from the menu waits a task, for the menu to hand focus back first.
async function rename(wrapper: ReturnType<typeof setup>) {
  await wrapper.get('[data-test="assistant-history-row-rename"]').trigger("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

const menuIds = (wrapper: ReturnType<typeof setup>) =>
  wrapper.findAll('[role="menu"] [data-test]').map((el) => el.attributes("data-test"));

afterEach(() => {
  document.body.innerHTML = "";
});

describe("AssistantHistoryRow", () => {
  it("is a list item with one row button named by its title and time, and a separate menu", () => {
    const wrapper = setup();
    expect(wrapper.element.tagName).toBe("LI");
    const button = wrapper.get('[data-test="assistant-history-row"]');
    expect(button.attributes("aria-label")).toBeUndefined();
    expect(button.get('[data-test="o-truncated-text"]').text()).toBe("Checkout 5xx spike");
    expect(button.attributes("tabindex")).toBe("0");
    expect(button.find('[data-test="assistant-history-row-menu"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-history-row-menu"]').attributes("aria-label")).toBe(
      "Actions for Checkout 5xx spike",
    );
  });

  it("leaves the row hover to the row: the row button paints no hover fill of its own", () => {
    const button = setup().get('[data-test="assistant-history-row"]');
    expect(button.classes()).toEqual(
      expect.arrayContaining(["hover:bg-transparent!", "active:bg-transparent!"]),
    );
  });

  it("keeps pin and menu hidden until hover or focus, always on touch", () => {
    for (const compact of [false, true]) {
      const wrapper = setup({}, { compact });
      const actions = wrapper.get('[data-test="assistant-history-row-actions"]').classes();
      expect(actions).toEqual(
        expect.arrayContaining([
          "opacity-0",
          "group-hover/row:opacity-100",
          "group-focus-within/row:opacity-100",
          "group-data-[current]/row:opacity-100",
          "pointer-coarse:opacity-100",
          "max-md:opacity-100",
        ]),
      );
      expect(wrapper.get('[data-test="assistant-history-row-pin-toggle"]').classes()).toContain(
        "pointer-coarse:hidden",
      );
      document.body.innerHTML = "";
    }
  });

  describe("last-activity time", () => {
    const NOW = Date.UTC(2026, 10, 28, 15, 0);
    const time = (row: Partial<HistoryRow>, props: Partial<AssistantHistoryRowProps> = {}) =>
      setup(row, { now: NOW, ...props }).get('[data-test="assistant-history-row-time"]');

    it("shows the clock today, a weekday this week, a date this year and a dated year before", () => {
      expect(time({ updatedAt: Date.UTC(2026, 10, 28, 9, 5) }).text()).toContain("09:05");
      expect(time({ updatedAt: Date.UTC(2026, 10, 25, 9, 5) }).text()).toContain("Wed");
      expect(time({ updatedAt: Date.UTC(2026, 10, 10, 9, 5) }).text()).toContain("Nov 10");
      expect(time({ updatedAt: Date.UTC(2025, 10, 28, 9, 5) }).text()).toContain("Nov 28, 2025");
    });

    it("prefers the last turn's end over the record's update time", () => {
      const el = time({
        updatedAt: Date.UTC(2026, 10, 28, 14, 0),
        lastTurnEndedAt: Date.UTC(2026, 10, 28, 9, 5),
      });
      expect(el.text()).toContain("09:05");
      expect(el.attributes("datetime")).toBe("2026-11-28T09:05:00.000Z");
    });

    it("sits right-aligned and muted at the end of the row, after the title", () => {
      const wrapper = setup({}, { now: NOW });
      const el = wrapper.get('[data-test="assistant-history-row-time"]');
      expect(el.classes()).toEqual(expect.arrayContaining(["shrink-0", "text-end"]));
      expect(el.classes().join(" ")).toContain("text-typography-meta");
      expect(el.element.parentElement?.lastElementChild).toBe(el.element);
    });

    it("lets the title truncate before the time", () => {
      const wrapper = setup({}, { now: NOW });
      const title = wrapper.get('[data-test="o-truncated-text"]');
      expect(title.classes()).toContain("min-w-12");
      expect(title.element.parentElement?.className).toContain("flex-1");
      expect(wrapper.get('[data-test="assistant-history-row-time"]').classes()).toContain(
        "shrink-0",
      );
    });

    it("hands its slot to the actions on hover, focus and the open chat, but not on touch", () => {
      for (const current of [false, true]) {
        const classes = time({}, { current }).classes();
        expect(classes).toEqual(
          expect.arrayContaining([
            "group-hover/row:invisible",
            "group-focus-within/row:invisible",
            "group-data-[current]/row:invisible",
            "max-md:visible!",
            "pointer-coarse:visible!",
          ]),
        );
        document.body.innerHTML = "";
      }
    });

    it("holds the width of the controls, so the title keeps its width on hover", () => {
      expect(time({}).classes()).toContain("md:pointer-fine:min-w-12");
      const button = setup({}, { now: NOW }).get('[data-test="assistant-history-row"]');
      expect(button.classes().join(" ")).not.toContain("group-hover/row:pe-14!");
    });

    it("shows no time while a change is pending", () => {
      const wrapper = setup({}, { now: NOW, pending: "delete" });
      expect(wrapper.find('[data-test="assistant-history-row-time"]').exists()).toBe(false);
    });
  });

  it("names a truncated title with the title alone, never a raw date", () => {
    const wrapper = setup({ title: "Checkout 5xx spike" as never });
    const name = wrapper.get('[data-test="assistant-history-row"] [data-test="o-truncated-text"]');
    expect(name.text()).toBe("Checkout 5xx spike");
  });

  it("tags a saved chat that holds an unsent draft", () => {
    const wrapper = setup({}, { drafted: true });
    expect(wrapper.get('[data-test="assistant-history-row-draft"]').text()).toBe("Draft");
  });

  it("lets the title wrap to its two-line clamp inside the nowrap row button", () => {
    const title = setup().get('[data-test="assistant-history-row"] [data-test="o-truncated-text"]');
    expect(title.classes()).toEqual(expect.arrayContaining(["line-clamp-2", "whitespace-normal"]));
  });

  it("shows no title bubble and keeps the full title in the row's accessible name", () => {
    const title = "A very long chat title that the row clamps to its two lines and cuts";
    const wrapper = setup({ title });
    expect(wrapper.get('[data-test="o-truncated-text"]').attributes("data-o-tooltip-off")).toBe("");
    expect(wrapper.get('[data-test="assistant-history-row"]').text()).toContain(title);
  });

  it("pins from the row's own pin button and names it for the pin's state", async () => {
    const wrapper = setup({ pinned: false });
    const pin = wrapper.get('[data-test="assistant-history-row-pin-toggle"]');
    expect(pin.attributes("aria-label")).toBe("Pin");
    await pin.trigger("click");
    expect(wrapper.emitted("pin")).toEqual([[historyRow().sid, true]]);
    document.body.innerHTML = "";
    const pinned = setup({ pinned: true });
    expect(
      pinned.get('[data-test="assistant-history-row-pin-toggle"]').attributes("aria-label"),
    ).toBe("Unpin");
    document.body.innerHTML = "";
    expect(
      setup({}, { readonly: true }).find('[data-test="assistant-history-row-pin-toggle"]').exists(),
    ).toBe(false);
  });

  it("marks the current chat and keeps the other rows out of the Tab order", () => {
    const current = setup({}, { current: true });
    expect(current.get('[data-test="assistant-history-row"]').attributes("aria-current")).toBe(
      "true",
    );
    expect(current.classes()).toEqual(
      expect.arrayContaining(["bg-assistant-primary/8", "ring-1", "ring-assistant-primary/30"]),
    );
    document.body.innerHTML = "";
    const other = setup({}, { tabbable: false });
    expect(
      other.get('[data-test="assistant-history-row"]').attributes("aria-current"),
    ).toBeUndefined();
    expect(other.get('[data-test="assistant-history-row"]').attributes("tabindex")).toBe("-1");
    expect(other.get('[data-test="assistant-history-row-menu"]').attributes("tabindex")).toBe("-1");
    expect(other.get('[data-test="assistant-history-row-pin-toggle"]').attributes("tabindex")).toBe(
      "-1",
    );
  });

  it("ends the title before the row's controls when they show and no time holds the slot", () => {
    const row = setup({}, { current: true, pending: "pin" });
    const classes = row.get('[data-test="assistant-history-row"]').classes().join(" ");
    expect(classes).toContain("md:pointer-fine:group-data-[current]/row:pe-14!");
    expect(classes).toContain("md:pointer-fine:group-hover/row:pe-14!");
  });

  it("says the status to assistive tech and shows it as the row's light (v7 IMPL-PLAN Threads)", () => {
    const answering = setup({ activeTurn: true });
    const state = answering.get('[data-test="assistant-history-row-state"]');
    expect(state.text()).toBe("Answering");
    expect(state.classes()).toContain("sr-only");
    expect(answering.find('[data-test="assistant-history-row-streaming"]').exists()).toBe(true);
    expect(answering.find('[data-test="assistant-history-row-light"]').exists()).toBe(false);
    document.body.innerHTML = "";
    const needs = setup(
      { activeTurn: true, pendingApproval: true },
      { expiresAt: 222_000, now: 0 },
    );
    expect(needs.get('[data-test="assistant-history-row-state"]').text()).toBe("Needs you · 3:42");
    document.body.innerHTML = "";
    const failed = setup({}, { status: "failed" });
    expect(failed.get('[data-test="assistant-history-row-state"]').text()).toBe("Failed");
    document.body.innerHTML = "";
    const idle = setup();
    expect(idle.find('[data-test="assistant-history-row-state"]').exists()).toBe(false);
  });

  it("puts another org on the second line, with no menu and no opening in place", async () => {
    const wrapper = await armed({}, { org: "Payments EU" });
    expect(wrapper.get('[data-test="assistant-history-row-org"]').text()).toBe("Payments EU");
    expect(wrapper.find('[data-test="assistant-history-row-menu"]').exists()).toBe(false);
    await wrapper.get('[data-test="assistant-history-row"]').trigger("click");
    expect(wrapper.emitted("open")).toBeUndefined();
  });

  it("offers a browser-only draft just Delete local draft", async () => {
    const wrapper = await armed({ local: true }, { status: "draft" });
    await wrapper.get('[data-test="assistant-history-row-deleteDraft"]').trigger("click");
    expect(wrapper.emitted("delete-draft")).toHaveLength(1);
    expect(menuIds(wrapper)).toEqual(["assistant-history-row-deleteDraft"]);
  });

  it("keeps the saved chat deletable on a draft row", async () => {
    const wrapper = await armed({ local: false }, { status: "draft" });
    expect(menuIds(wrapper)).toEqual([
      "assistant-history-row-deleteDraft",
      "assistant-history-row-delete",
    ]);
    expect(wrapper.get('[data-test="assistant-history-row-deleteDraft"]').text()).toContain(
      "Delete local draft",
    );
    await wrapper.get('[data-test="assistant-history-row-delete"]').trigger("click");
    expect(wrapper.emitted("delete")).toHaveLength(1);
  });

  it("keeps the text tokens while a change is pending and disables the kebab with the reason", () => {
    const wrapper = setup({}, { pending: "delete" });
    expect(wrapper.attributes("aria-busy")).toBe("true");
    expect(wrapper.get('[data-test="assistant-history-row-pending"]').text()).toBe("Deleting…");
    expect(wrapper.html()).not.toMatch(/opacity-(50|60)/);
    const kebab = wrapper.get('[data-test="assistant-history-row-menu"]');
    expect(kebab.attributes("aria-disabled")).toBe("true");
  });

  it("offers the full menu without a floating-window item, a browser-only row only what it can do, and read-only none of the changes", async () => {
    expect(menuIds(setup())).toEqual([]);
    document.body.innerHTML = "";
    expect(menuIds(await armed())).toEqual([
      "assistant-history-row-rename",
      "assistant-history-row-pin",
      "assistant-history-row-share",
      "assistant-history-row-download",
      "assistant-history-row-download-markdown",
      "assistant-history-row-download-json",
      "assistant-history-row-delete",
    ]);
    document.body.innerHTML = "";
    expect(menuIds(await armed({ activeTurn: true }))).toContain("assistant-history-row-stop");
    document.body.innerHTML = "";
    expect(menuIds(await armed({}, { shareable: false }))).not.toContain(
      "assistant-history-row-share",
    );
    document.body.innerHTML = "";
    expect(menuIds(await armed({ local: true }))).toEqual([
      "assistant-history-row-download",
      "assistant-history-row-download-markdown",
      "assistant-history-row-download-json",
      "assistant-history-row-delete",
    ]);
    document.body.innerHTML = "";
    expect(menuIds(await armed({}, { readonly: true }))).toEqual([
      "assistant-history-row-download",
      "assistant-history-row-download-markdown",
      "assistant-history-row-download-json",
    ]);
  });

  it("keeps Share in the menu, unavailable with its reason, when the role cannot share", async () => {
    await armed({}, { shareable: false, shareReason: "Only admins can share chats" });
    const item = document.querySelector('[data-test="assistant-history-row-share"]');
    expect(item?.getAttribute("aria-disabled")).toBe("true");
    expect(item?.textContent).toContain("Only admins can share chats");
  });

  it("offers the chat's own menu actions, in its order, with Download › Markdown / JSON (#36)", async () => {
    const wrapper = await armed();
    const shared = menuIds(wrapper)
      .map((id) => id?.replace("assistant-history-row-", ""))
      .filter((id) => !id?.startsWith("download-"));
    expect(shared).toEqual(CHAT_ACTION_ORDER);
    expect(wrapper.get('[data-test="assistant-history-row-download"]').text()).toContain(
      "Download",
    );
    await wrapper.get('[data-test="assistant-history-row-download-markdown"]').trigger("click");
    await wrapper.get('[data-test="assistant-history-row-download-json"]').trigger("click");
    expect(wrapper.emitted("download")).toEqual([
      [historyRow().sid, "markdown"],
      [historyRow().sid, "json"],
    ]);
    expect(wrapper.get('[data-test="assistant-history-row-download-markdown"]').text()).toBe(
      "Markdown",
    );
  });

  it("names the context menu's Download items as the row menu does (#36)", async () => {
    const wrapper = mount(AssistantHistoryRow, {
      props: {
        row: historyRow(),
        current: false,
        mode: "popover",
        pending: null,
        tabbable: true,
        serverMode: true,
        serverPins: true,
        timezone: "UTC",
      },
      global: {
        stubs: {
          ...historyStubs,
          OContextMenu: {
            template:
              '<div><slot name="trigger" /><div data-test="context-menu"><slot /></div></div>',
          },
          OContextMenuItem: {
            emits: ["select"],
            template: '<div role="menuitem" @click="$emit(\'select\')"><slot /></div>',
          },
        },
      },
      attachTo: document.body,
    });
    const menu = wrapper.get('[data-test="context-menu"]');
    await menu.get('[data-test="assistant-history-row-download-markdown"]').trigger("click");
    await menu.get('[data-test="assistant-history-row-download-json"]').trigger("click");
    expect(wrapper.emitted("download")).toEqual([
      [historyRow().sid, "markdown"],
      [historyRow().sid, "json"],
    ]);
  });

  it("names the browser pin when the server does not keep pins", async () => {
    const wrapper = await armed({ pinned: true }, { serverPins: false });
    expect(wrapper.get('[data-test="assistant-history-row-pin"]').text()).toBe(
      "Unpin (in this browser)",
    );
  });

  it("renames inline: Enter saves the trimmed title, Escape and blank change nothing", async () => {
    const wrapper = await armed();
    await rename(wrapper);
    const input = wrapper.get('[data-test="assistant-history-rename"] input');
    await input.setValue("  Payments p95  ");
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")).toEqual([[historyRow().sid, "Payments p95"]]);
    await rename(wrapper);
    const again = wrapper.get('[data-test="assistant-history-rename"] input');
    await again.setValue("Other");
    await again.trigger("keydown", { key: "Escape" });
    await rename(wrapper);
    const blank = wrapper.get('[data-test="assistant-history-rename"] input');
    await blank.setValue("   ");
    await blank.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")).toHaveLength(1);
  });

  it("shows a cut title's ellipsis and starts a rename from the title without it", async () => {
    const wrapper = await armed({ title: raw("Why are there so many 5xx errors in the…") });
    expect(
      wrapper.get('[data-test="assistant-history-row"] [data-test="o-truncated-text"]').text(),
    ).toBe("Why are there so many 5xx errors in the…");
    await rename(wrapper);
    const input = wrapper.get('[data-test="assistant-history-rename"] input');
    expect((input.element as HTMLInputElement).value).toBe(
      "Why are there so many 5xx errors in the",
    );
  });

  it("does not pull focus back to the row when the rename field blurs", async () => {
    const wrapper = await armed();
    const other = document.createElement("button");
    document.body.appendChild(other);
    await rename(wrapper);
    const input = wrapper.get('[data-test="assistant-history-rename"] input');
    (input.element as HTMLInputElement).focus();
    other.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(other);
  });

  it("keeps an IME composition's Enter for the composition, not the save", async () => {
    const wrapper = await armed();
    await rename(wrapper);
    const input = wrapper.get('[data-test="assistant-history-rename"] input');
    await input.setValue("日本");
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    await input.trigger("keydown", { key: "Enter", keyCode: 229 });
    expect(wrapper.emitted("rename")).toBeUndefined();
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")).toEqual([[historyRow().sid, "日本"]]);
  });

  it("mounts no menu until the row is pointed at or focused", async () => {
    const wrapper = setup();
    expect(wrapper.find('[data-test="assistant-history-row-rename"]').exists()).toBe(false);
    await wrapper.get('[data-test="assistant-history-item"]').trigger("focusin");
    expect(wrapper.find('[data-test="assistant-history-row-rename"]').exists()).toBe(true);
  });

  it("stays a list item when a virtual list renders it as a div", () => {
    const wrapper = setup({}, { tag: "div" });
    expect(wrapper.element.tagName).toBe("DIV");
    expect(wrapper.attributes("role")).toBe("listitem");
  });

  it("shows the counter from 180 characters", async () => {
    const wrapper = await armed();
    await rename(wrapper);
    const input = wrapper.get('[data-test="assistant-history-rename"] input');
    await input.setValue("a".repeat(179));
    expect(wrapper.text()).not.toContain("179/200");
    await input.setValue("a".repeat(187));
    expect(wrapper.text()).toContain("187/200");
    await input.setValue("a".repeat(230));
    expect(wrapper.text()).toContain("200/200");
  });

  it("opens on click and forwards arrow keys to the list", async () => {
    const wrapper = setup();
    const button = wrapper.get('[data-test="assistant-history-row"]');
    await button.trigger("click");
    await button.trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.emitted("open")).toEqual([[historyRow().sid]]);
    expect(wrapper.emitted("navigate")).toHaveLength(1);
  });

  it("leads a waiting chat with the board's attention light (B-shell2-5)", () => {
    const wrapper = setup({ pendingApproval: true });
    const light = wrapper.get('[data-test="assistant-history-row-light"]');
    expect(light.attributes("data-signal")).toBe("attention");
    expect(light.find('[data-test="assistant-status-dot"]').attributes("data-state")).toBe(
      "attention",
    );
  });

  it("marks a streaming chat with a glowing dot at the row's end that stays beside the controls", () => {
    const wrapper = setup({ activeTurn: true }, { current: true });
    const dot = wrapper.get('[data-test="assistant-history-row-streaming"]');
    expect(dot.attributes("aria-hidden")).toBe("true");
    expect(wrapper.get('[data-test="assistant-history-row"]').element.contains(dot.element)).toBe(
      true,
    );
    expect(dot.classes().join(" ")).not.toContain("invisible");
    const [ping, core] = dot.findAll("span");
    expect(ping.classes()).toEqual(
      expect.arrayContaining(["motion-safe:animate-ping", "motion-reduce:hidden"]),
    );
    expect(core.classes()).toContain("bg-assistant-signal-working");
    expect(setup().find('[data-test="assistant-history-row-streaming"]').exists()).toBe(false);
  });

  it("marks a pinned chat with a pin that gives way to the row's controls", () => {
    const pin = setup({ pinned: true }).get('[data-test="assistant-history-row-pinned"]');
    expect(pin.classes()).toContain("group-hover/row:invisible");
    expect(setup().find('[data-test="assistant-history-row-pinned"]').exists()).toBe(false);
  });

  it("draws no light on a chat at rest", () => {
    expect(setup().find('[data-test="assistant-history-row-light"]').exists()).toBe(false);
  });

  it("marks a chat failed by this tab with the failed light", () => {
    const wrapper = setup({}, { status: "failed" });
    expect(wrapper.get('[data-test="assistant-history-row-light"]').attributes("data-signal")).toBe(
      "failed",
    );
  });

  it("says an org-shared chat is shared to assistive tech, with no glyph on the row", () => {
    const share = {
      id: "s1",
      visibility: "org" as const,
      mode: "snapshot" as const,
      expiresAt: null,
      outOfDate: false,
      count: 1,
    };
    const wrapper = setup({ share });
    const glyph = wrapper.get('[data-test="assistant-history-row-shared"]');
    expect(glyph.attributes("data-visibility")).toBe("org");
    expect(wrapper.get('[data-test="assistant-history-row"]').text()).toContain(
      "Shared with your organization",
    );
    expect(setup().find('[data-test="assistant-history-row-shared"]').exists()).toBe(false);
  });

  it("takes the public link from the list's share read when the row itself carries none", () => {
    const glyph = setup({}, { sharedAs: "public" }).get(
      '[data-test="assistant-history-row-shared"]',
    );
    expect(glyph.attributes("data-visibility")).toBe("public");
  });
});
