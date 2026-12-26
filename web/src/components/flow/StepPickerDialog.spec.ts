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

// StepPickerDialog is the pipeline's searchable "add next step" picker. It is
// fully prop-driven: `items` in, `pick`/`close` out.

import { describe, it, expect, afterEach, vi } from "vitest";
import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

import StepPickerDialog from "@/components/flow/StepPickerDialog.vue";

const items = [
  {
    key: "condition",
    title: "Condition",
    description: "Filter records before continuing",
    icon: "alt-route",
    iconTint: "bg-amber-100 text-amber-700",
    node_type: "condition",
  },
  {
    key: "function",
    title: "Function",
    description: "Transform the payload with VRL",
    icon: "code",
    iconTint: "bg-blue-100",
    node_type: "function",
  },
  {
    key: "destination",
    title: "Send To Destination",
    description: "Deliver to an external destination",
    icon: "share",
    node_type: "destination",
  },
];

const globalConfig = {
  plugins: [i18n, store],
};

async function mountPicker(props: Record<string, any> = {}) {
  const mounted = mount(StepPickerDialog as any, {
    props: { items, ...props },
    global: globalConfig,
  });
  await flushPromises();
  return mounted;
}

// The picker is teleported to <body>, outside the wrapper's tree.
const page = () => new DOMWrapper(document.body);
const cards = () => page().findAll(".flow-step-card");
const panel = () => page().find('[data-test="flow-step-dialog"]');
const backdrop = () => page().find('[data-test="flow-step-backdrop"]');
const searchInput = () => page().find("input");

describe("StepPickerDialog", () => {
  let wrapper: any = null;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.clearAllMocks();
  });

  describe("dialog shell", () => {
    it("mounts and renders the anchored panel", async () => {
      wrapper = await mountPicker();
      expect(wrapper.exists()).toBe(true);
      expect(panel().exists()).toBe(true);
    });

    it("opens at the anchor point, offset below it", async () => {
      wrapper = await mountPicker({ anchor: { x: 300, y: 200 } });
      const style = panel().attributes("style") || "";
      expect(style).toContain("--sp-x: 300px");
      expect(style).toContain("--sp-y: 208px");
    });

    it('data-test on the dialog uses the default "flow-step" prefix', async () => {
      wrapper = await mountPicker();
      expect(page().find('[data-test="flow-step-dialog"]').exists()).toBe(true);
    });

    it("data-test on the dialog honours a custom testPrefix", async () => {
      wrapper = await mountPicker({ testPrefix: "pipeline-step" });
      expect(page().find('[data-test="pipeline-step-dialog"]').exists()).toBe(true);
    });
  });

  describe("item cards", () => {
    it("renders one card per item", async () => {
      wrapper = await mountPicker();
      expect(cards()).toHaveLength(3);
    });

    it("renders nothing but the empty state when items is empty", async () => {
      wrapper = await mountPicker({ items: [] });
      expect(cards()).toHaveLength(0);
      expect(page().text()).toContain("No matches");
    });

    it("stamps `${testPrefix}-${item.key}` on each card", async () => {
      wrapper = await mountPicker({ testPrefix: "pipeline-step" });
      expect(page().find('[data-test="pipeline-step-condition"]').exists()).toBe(true);
      expect(page().find('[data-test="pipeline-step-function"]').exists()).toBe(true);
      expect(page().find('[data-test="pipeline-step-destination"]').exists()).toBe(true);
    });

    it("renders the title and description of each item", async () => {
      wrapper = await mountPicker();
      const text = page().text();
      expect(text).toContain("Condition");
      expect(text).toContain("Filter records before continuing");
      expect(text).toContain("Send To Destination");
    });

    it("applies the item's iconTint classes to the icon square", async () => {
      wrapper = await mountPicker();
      const square = page().find('[data-test="flow-step-condition"]').find("div");
      expect(square.classes()).toContain("bg-amber-100");
      expect(square.classes()).toContain("text-amber-700");
    });

    it("renders the item's icon", async () => {
      wrapper = await mountPicker();
      const icons = wrapper.findAllComponents({ name: "OIcon" });
      const names = icons.map((i: any) => i.props("name"));
      expect(names).toContain("alt-route");
      expect(names).toContain("code");
      expect(names).toContain("share");
    });

    it('falls back to the "help" icon when an item has no icon', async () => {
      wrapper = await mountPicker({ items: [{ key: "x", title: "X" }] });
      const names = wrapper.findAllComponents({ name: "OIcon" }).map((i: any) => i.props("name"));
      expect(names).toContain("help");
    });

    it("omits the description line when the item has no description", async () => {
      wrapper = await mountPicker({ items: [{ key: "x", title: "X" }] });
      const card = page().find('[data-test="flow-step-x"]');
      expect(card.text()).toBe("X");
      expect(card.findAll(".text-xs")).toHaveLength(0);
    });
  });

  describe("search / filter", () => {
    it("filters by title (case-insensitive)", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("FUNC");
      expect(cards()).toHaveLength(1);
      expect(page().find('[data-test="flow-step-function"]').exists()).toBe(true);
    });

    it("filters by description", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("vrl");
      expect(cards()).toHaveLength(1);
      expect(page().find('[data-test="flow-step-function"]').exists()).toBe(true);
    });

    it("matches multiple items on a shared term", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("o");
      expect(cards().length).toBeGreaterThan(1);
    });

    it("trims whitespace-only input and treats it as no query", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("   ");
      expect(cards()).toHaveLength(3);
    });

    it("trims a padded query before matching", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("  condition  ");
      expect(cards()).toHaveLength(1);
      expect(page().find('[data-test="flow-step-condition"]').exists()).toBe(true);
    });

    it("shows the empty state when nothing matches", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("zzz-nothing");
      expect(cards()).toHaveLength(0);
      expect(page().text()).toContain("No matches");
    });

    it("shows a custom noMatchText when nothing matches", async () => {
      wrapper = await mountPicker({ noMatchText: "Nothing Found" });
      await searchInput().setValue("zzz-nothing");
      expect(page().text()).toContain("Nothing Found");
    });

    it("tolerates items with missing title / description while filtering", async () => {
      wrapper = await mountPicker({
        items: [{ key: "blank" } as any, { key: "keep", title: "Keep Me" }],
      });
      await searchInput().setValue("keep");
      expect(cards()).toHaveLength(1);
      expect(page().find('[data-test="flow-step-keep"]').exists()).toBe(true);
    });

    it("restores every card when the query is cleared", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("function");
      expect(cards()).toHaveLength(1);
      await searchInput().setValue("");
      expect(cards()).toHaveLength(3);
    });
  });

  describe("search input props", () => {
    it("uses the default placeholder and testPrefix-derived data-test", async () => {
      wrapper = await mountPicker();
      const search = wrapper.findComponent({ name: "OSearchInput" });
      // Defaults now come from the locale rather than a hardcoded English
      // string — asserted against the key so a copy change doesn't break this,
      // and a missing key (which renders the raw path) still fails.
      const expected = i18n.global.t("common.search") as string;
      expect(search.props("placeholder")).toBe(expected);
      expect(expected).not.toBe("common.search");
      expect(search.props("clearable")).toBe(true);
      expect(page().find('[data-test="flow-step-search"]').exists()).toBe(true);
    });

    it("honours a custom searchPlaceholder", async () => {
      wrapper = await mountPicker({ searchPlaceholder: "Search Steps" });
      expect(wrapper.findComponent({ name: "OSearchInput" }).props("placeholder")).toBe(
        "Search Steps",
      );
    });
  });

  describe("emits", () => {
    it("emits `pick` with the whole item (extra fields echoed back) when a card is clicked", async () => {
      wrapper = await mountPicker();
      await page().find('[data-test="flow-step-destination"]').trigger("click");
      const picked = wrapper.emitted("pick");
      expect(picked).toHaveLength(1);
      expect(picked![0][0]).toMatchObject({
        key: "destination",
        title: "Send To Destination",
        node_type: "destination",
      });
    });

    it("emits `pick` with the filtered item after a search", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("condition");
      await page().find(".flow-step-card").trigger("click");
      expect((wrapper.emitted("pick")![0][0] as any).key).toBe("condition");
    });

    it("does not emit `close` when a card is picked", async () => {
      wrapper = await mountPicker();
      await page().find('[data-test="flow-step-condition"]').trigger("click");
      expect(wrapper.emitted("close")).toBeUndefined();
    });

    it("emits `close` when the backdrop is clicked", async () => {
      wrapper = await mountPicker();
      await backdrop().trigger("click");
      expect(wrapper.emitted("close")).toHaveLength(1);
    });

    it("does NOT emit `close` when the click is inside the panel", async () => {
      wrapper = await mountPicker();
      await panel().trigger("click");
      expect(wrapper.emitted("close")).toBeUndefined();
    });
  });

  describe("reactivity to the items prop", () => {
    it("re-renders when items are replaced", async () => {
      wrapper = await mountPicker();
      expect(cards()).toHaveLength(3);
      await wrapper.setProps({ items: [{ key: "only", title: "Only One" }] });
      expect(cards()).toHaveLength(1);
      expect(page().text()).toContain("Only One");
    });

    it("keeps the active query applied against the new items", async () => {
      wrapper = await mountPicker();
      await searchInput().setValue("function");
      await wrapper.setProps({ items: [{ key: "only", title: "Only One" }] });
      expect(cards()).toHaveLength(0);
      expect(page().text()).toContain("No matches");
    });
  });

  describe("modal behaviour", () => {
    it("is a named modal dialog that focuses the search and hands focus back when it closes", async () => {
      const opener = document.body.appendChild(document.createElement("button"));
      opener.focus();
      wrapper = mount(StepPickerDialog as any, {
        props: { items },
        global: { plugins: [i18n, store] },
        attachTo: document.body,
      });
      await flushPromises();
      const dialog = document.querySelector<HTMLElement>('[data-test="flow-step-dialog"]')!;
      expect(dialog.getAttribute("role")).toBe("dialog");
      const name = document.getElementById(dialog.getAttribute("aria-labelledby")!);
      expect(name?.textContent).toBe("Add step");
      expect(document.activeElement).toBe(dialog.querySelector("input"));

      // The focus trap: focus sent outside comes straight back.
      opener.focus();
      expect(dialog.contains(document.activeElement)).toBe(true);

      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(wrapper.emitted("close")).toHaveLength(1);

      wrapper.unmount();
      wrapper = null;
      await vi.waitFor(() => expect(document.activeElement).toBe(opener));
      opener.remove();
    });
  });
});
