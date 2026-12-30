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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { createStore } from "vuex";
import { routerKey } from "vue-router";

const edition = vi.hoisted(() => ({ isEnterprise: "true", isCloud: "false" }));
const loadLibrary = vi.hoisted(() => vi.fn());
const openAssistant = vi.hoisted(() => vi.fn());
const openLockedPanel = vi.hoisted(() => vi.fn());

vi.mock("@/aws-exports", () => ({ default: edition }));
vi.mock("@/composables/assistant", () => ({ openAssistant }));
vi.mock("@/components/ai-assistant/shell/shellHelpers", () => ({ openLockedPanel }));

vi.mock("./libraryPaneData", () => ({
  useLibraryReadiness: () => ({ count: ref(44), load: loadLibrary }),
}));
vi.mock("@/components/alerts/starter/AlertLibraryPane.vue", () => ({
  default: {
    name: "AlertLibraryPane",
    props: ["folder"],
    template: "<div data-test='library-pane-stub' />",
    methods: { entriesById: (ids: string[]) => ids.map((id) => ({ id })) },
  },
}));
vi.mock("@/components/alerts/starter/BulkAddReview.vue", () => ({
  default: {
    name: "BulkAddReview",
    props: ["startFolder"],
    data: () => ({ adding: false, created: null }),
    methods: {
      finished() {
        return (this as unknown as { created: unknown }).created;
      },
    },
    template: "<div />",
  },
}));

import AlertStarter from "./AlertStarter.vue";
import { justAddedAlerts, takeJustAdded } from "@/utils/alerts/justAddedAlerts";

const q = (sel: string) => document.body.querySelector<HTMLElement>(`[data-test="${sel}"]`);
const visible = (sel: string) => {
  const el = q(sel);
  return !!el && el.closest<HTMLElement>("[style*='display: none']") === null;
};

const openStarter = async (
  zoConfig: Record<string, unknown> = { ai_enabled: true },
  folder?: string,
) => {
  const store = createStore({
    state: { selectedOrganization: { identifier: "org1" }, zoConfig },
  });
  const w = mount(AlertStarter, {
    attachTo: document.body,
    global: {
      plugins: [store],
      provide: { [routerKey as symbol]: { currentRoute: { value: { query: { folder } } } } },
    },
  });
  await w.find("[data-test=alert-list-add-alert-btn]").trigger("click");
  await flushPromises();
  return w;
};

const pick = async (sel: string) => {
  q(sel)!.click();
  await flushPromises();
};

describe("AlertStarter", () => {
  beforeEach(() => {
    edition.isEnterprise = "true";
    loadLibrary.mockClear();
    openAssistant.mockReset().mockResolvedValue({ ok: true });
    openLockedPanel.mockClear();
    document.body.innerHTML = "";
    takeJustAdded();
  });

  it.each([
    { name: "on", enterprise: "true", zo: { ai_enabled: true }, ai: "on" },
    {
      name: "locked by the licence",
      enterprise: "true",
      zo: { ai_enabled: true, features: { ai_assistant: "locked" } },
      ai: "locked",
    },
    { name: "hidden by the edition", enterprise: "false", zo: {}, ai: "hidden" },
    { name: "off in the org", enterprise: "true", zo: { ai_enabled: false }, ai: "hidden" },
  ])("opens a menu of ways to start, nothing picked, with the assistant row $name", async (c) => {
    edition.isEnterprise = c.enterprise;
    const w = await openStarter(c.zo);
    const rows = [...document.body.querySelectorAll("[data-test=create-starter-choices] > *")];
    const aiRow = q("create-starter-pane-ai");
    expect({
      rows: rows.map((el) => el.getAttribute("data-test")),
      ai: !aiRow ? "hidden" : aiRow.getAttribute("aria-disabled") ? "locked" : "on",
      focusedRow: rows.some((el) => el === document.activeElement),
      body: document.body.querySelector("[data-test^=create-starter-body-]"),
      count: q("create-starter-pane-library")?.textContent?.includes("44 match your data"),
    }).toEqual({
      rows: [
        "create-starter-pane-library",
        ...(c.ai === "hidden" ? [] : ["create-starter-pane-ai"]),
        "create-starter-use-form",
      ],
      ai: c.ai,
      focusedRow: false,
      body: null,
      count: true,
    });
    if (c.ai === "locked") {
      aiRow!.click();
      await flushPromises();
      expect(openAssistant).not.toHaveBeenCalled();
    }
    w.unmount();
  });

  it("offers no form row where the form is already open, and no button with nothing else to offer", async () => {
    const onForm = (zoConfig: Record<string, unknown>) =>
      mount(AlertStarter, {
        attachTo: document.body,
        props: { trigger: "another-way" },
        global: {
          plugins: [
            createStore({ state: { selectedOrganization: { identifier: "org1" }, zoConfig } }),
          ],
          provide: { [routerKey as symbol]: { currentRoute: { value: { query: {} } } } },
        },
      });
    const button = "[data-test=alert-starter-another-way]";
    const w = onForm({ ai_enabled: true });
    await w.find(button).trigger("click");
    await flushPromises();
    expect(q("create-starter-pane-library")).not.toBeNull();
    expect(q("create-starter-use-form")).toBeNull();
    w.unmount();

    const bare = onForm({ ai_enabled: false, custom_hide_menus: "alertLibrary" });
    expect(bare.find(button).exists()).toBe(false);
    expect(bare.find("[data-test=alert-list-add-alert-btn]").exists()).toBe(false);
    bare.unmount();
  });

  it.each([
    { name: "opens", result: { ok: true }, lockedPanel: 0 },
    { name: "is refused by", result: { ok: false, reason: "no_permission" }, lockedPanel: 1 },
  ])("the assistant row closes the menu and $name the assistant panel", async (c) => {
    openAssistant.mockResolvedValue(c.result);
    const w = await openStarter();
    await pick("create-starter-pane-ai");
    await vi.waitFor(() => expect(openLockedPanel).toHaveBeenCalledTimes(c.lockedPanel));
    expect([q("create-starter-menu"), q("create-starter")]).toEqual([null, null]);
    expect(openAssistant).toHaveBeenCalledTimes(1);
    expect(openAssistant.mock.calls[0][0]).toMatchObject({
      intent: "stage",
      thread: "new",
      payload: { text: "Create an alert that fires when " },
      invoker: q("alert-list-add-alert-btn"),
    });
    w.unmount();
  });

  it("the Library row opens its pane in the side panel, with nothing to switch to", async () => {
    const w = await openStarter();
    await pick("create-starter-pane-library");
    expect([visible("library-pane-stub"), q("create-starter-choices")]).toEqual([true, null]);
    expect(q("create-starter-switch")).toBeNull();
    w.unmount();
  });

  it.each([
    { name: "a folder on screen", folder: "payments", expected: "payments" },
    { name: "no folder in the URL", folder: undefined, expected: "default" },
  ])("hands the library and the bulk review $name", async (c) => {
    const w = await openStarter({ ai_enabled: true }, c.folder);
    await pick("create-starter-pane-library");
    w.findComponent({ name: "AlertLibraryPane" }).vm.$emit("update:selected", ["k8s/a"]);
    await flushPromises();
    await pick("alert-starter-add-selected");
    expect([
      w.findComponent({ name: "AlertLibraryPane" }).props("folder"),
      w.findComponent({ name: "BulkAddReview" }).props("startFolder"),
    ]).toEqual([c.expected, c.expected]);
    w.unmount();
  });

  const openReview = async () => {
    const w = await openStarter();
    await pick("create-starter-pane-library");
    w.findComponent({ name: "AlertLibraryPane" }).vm.$emit("update:selected", ["k8s/a", "k8s/b"]);
    await flushPromises();
    await pick("alert-starter-add-selected");
    return { w, review: w.findComponent({ name: "BulkAddReview" }) };
  };
  const pressEscape = async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flushPromises();
  };

  it("stays open while a bulk add runs", async () => {
    const { w, review } = await openReview();
    await review.setData({ adding: true });
    await pressEscape();
    expect(q("create-starter")).not.toBeNull();
    await review.setData({ adding: false });
    await pressEscape();
    expect(q("create-starter")).toBeNull();
    w.unmount();
  });

  it("marks what a partly failed add created on close, and leaves no tick to add it again", async () => {
    const { w, review } = await openReview();
    await review.setData({ created: { folderId: "ops", names: ["a"] } });
    await pressEscape();
    expect([q("create-starter"), justAddedAlerts.value]).toEqual([
      null,
      { folderId: "ops", names: ["a"] },
    ]);
    await w.find("[data-test=alert-list-add-alert-btn]").trigger("click");
    await flushPromises();
    await pick("create-starter-pane-library");
    expect(q("alert-starter-add-selected")).toBeNull();
    w.unmount();
  });

  it("keeps the ticks when the review closes before anything was added", async () => {
    const { w } = await openReview();
    await pressEscape();
    await w.find("[data-test=alert-list-add-alert-btn]").trigger("click");
    await flushPromises();
    await pick("create-starter-pane-library");
    expect(q("alert-starter-add-selected")).not.toBeNull();
    w.unmount();
  });

  it.each([
    { name: "reads the library index", zo: {}, loaded: true },
    {
      name: "does not read the index of a hidden Library",
      zo: { custom_hide_menus: "alertLibrary" },
      loaded: false,
    },
  ])("$name", async ({ zo, loaded }) => {
    const w = await openStarter(zo);
    expect(loadLibrary.mock.calls.length > 0).toBe(loaded);
    w.unmount();
  });

  it("drops ticked rows when the alert type changes", async () => {
    const w = await openStarter();
    await pick("create-starter-pane-library");
    w.findComponent({ name: "AlertLibraryPane" }).vm.$emit("update:selected", ["k8s/a"]);
    await flushPromises();
    expect(q("alert-starter-add-selected")).not.toBeNull();
    await w.setProps({ alertType: "anomaly_detection" });
    await flushPromises();
    expect(q("alert-starter-add-selected")).toBeNull();
    w.unmount();
  });

  it("The form closes the menu and asks the host for the form", async () => {
    const w = await openStarter();
    await pick("create-starter-use-form");
    expect([w.emitted("open-form")?.length, q("create-starter-menu")]).toEqual([1, null]);
    w.unmount();
  });

  it("a Library add closes the panel and hands the new alerts to the list", async () => {
    const { w, review } = await openReview();
    const added = { folderId: "ops", names: ["a", "b"] };
    review.vm.$emit("done", added);
    await flushPromises();
    expect([q("create-starter"), justAddedAlerts.value, w.emitted("created")?.length]).toEqual([
      null,
      added,
      1,
    ]);
    w.unmount();
  });
});
