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

import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import AiToolsetToolPicker from "./AiToolsetToolPicker.vue";

const lists = { allowed: ["get_metric", "apm_*"], blocked: null, write: null };
const TOOLS = [
  { name: "search_logs", description: "Search logs", read_only_hint: true },
  { name: "create_monitor", read_only_hint: false },
  { name: "apm_traces" },
  { name: "apm_spans" },
];
const WRITES = [
  { name: "read_a", read_only_hint: true },
  { name: "update_b", read_only_hint: false },
  { name: "drop_c", read_only_hint: false, destructive_hint: true, description: "Drops it" },
];

const mountPicker = (props: Record<string, unknown> = {}) =>
  mount(AiToolsetToolPicker, {
    props: { lists, tools: null, ...props } as any,
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
type Picker = ReturnType<typeof mountPicker>;

const sel = (id: string) => `[data-test="${id}"]`;
const last = (w: Picker) =>
  w.emitted("update:lists")!.at(-1)![0] as Record<string, string[] | null>;
const radio = (w: Picker, row: string, level: string) =>
  w.find(`${sel(row)} [data-test="ai-toolset-tool-level"][data-test-value="${level}"]`);
const level = (w: Picker, tool: string) =>
  ["off", "chat", "everywhere", "on"].find(
    (l) => radio(w, `ai-toolset-tool-${tool}`, l).attributes("data-state") === "checked",
  );
const itemSel = (group: string, l: string) => sel(`ai-toolset-group-${group}-set-all-${l}`);
const openSetAll = async (w: Picker, group: string) => {
  if (document.body.querySelector(itemSel(group, "off"))) return;
  if (document.body.querySelector("[role=menu]")) {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));
  }
  await w.find(sel(`ai-toolset-group-${group}-set-all`)).trigger("click");
  for (let i = 0; i < 20 && !document.body.querySelector(itemSel(group, "off")); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
};
const menuItem = async (w: Picker, group: string, l: string) => {
  await openSetAll(w, group);
  return document.body.querySelector<HTMLElement>(itemSel(group, l));
};
const isOff = (el: HTMLElement | null) => el?.hasAttribute("data-disabled") ?? false;
const setAll = async (w: Picker, group: string, l: string) => {
  (await menuItem(w, group, l))!.click();
  await w.vm.$nextTick();
};
const groupCount = (w: Picker, group: string) =>
  w.find(`${sel(`ai-toolset-tools-group-${group}`)} ${sel("ai-toolset-tools-group-count")}`).text();

describe("AiToolsetToolPicker", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("before connecting shows the intro, the steps, the preset tag and note", () => {
    const w = mountPicker({ presetTools: 2, presetName: "Acme" });
    expect(w.find(sel("ai-toolset-tools-intro")).text()).toContain("in Acme, and where.");
    const hint = w.find(sel("ai-toolset-tools-hint")).text();
    expect(hint).toContain("Not connected yet");
    expect(hint).toContain("Enter your Acme credentials in Connection.");
    expect(hint).toContain("Click Connect to load every tool on the server.");
    expect(w.find(sel("ai-toolset-tools-preset-tag")).text()).toBe("From the Acme preset");
    expect(w.find(sel("ai-toolset-tools-preset-note")).exists()).toBe(true);
    expect(groupCount(w, "saved")).toBe("2 of 2 on");
    expect(w.find(sel("ai-toolset-tools-reach")).exists()).toBe(false);
  });

  it("words the chosen tools by whether the server was listed, unreachable or not asked yet", () => {
    const help = (w: Picker) => w.find(sel("ai-toolset-tools-group-saved")).text();
    const before = help(mountPicker({ presetTools: 2, presetName: "Acme" }));
    expect(before).toContain("Chosen tools");
    expect(before).toContain("Not checked against the server yet.");
    expect(before).not.toContain("saved last time");
    expect(before).not.toContain("Couldn't reach the server");
    expect(help(mountPicker({ status: "failed" }))).toContain(
      "Couldn't reach the server, so these are the tools chosen so far.",
    );
    expect(help(mountPicker({ tools: TOOLS, status: "ok" }))).toContain(
      "No tool the server listed matches these",
    );
  });

  it("on the installation's app shows only the Connect step, unnumbered", () => {
    const w = mountPicker({ presetName: "Acme", sharedApp: true });
    const hint = w.find(sel("ai-toolset-tools-hint"));
    expect(hint.text()).toContain("Click Connect to load every tool on the server.");
    expect(hint.text()).not.toContain("credentials");
    expect(hint.find("ol").exists()).toBe(false);
    expect(hint.find(sel("ai-toolset-tools-goto-connection")).exists()).toBe(false);
  });

  it("uses generic wording for a custom server", () => {
    const w = mountPicker();
    expect(w.find(sel("ai-toolset-tools-intro")).text()).toContain("in this server");
    expect(w.find(sel("ai-toolset-tools-hint")).text()).toContain(
      "Enter the server URL and any credentials in Connection.",
    );
    expect(w.find(sel("ai-toolset-tools-preset-tag")).exists()).toBe(false);
  });

  it("emits go-connection from the Connection link", async () => {
    const w = mountPicker({ presetName: "Acme" });
    await w.find(sel("ai-toolset-tools-goto-connection")).trigger("click");
    expect(w.emitted("go-connection")).toHaveLength(1);
  });

  it("emits refresh from the button, which is disabled without a URL", async () => {
    const w = mountPicker();
    await w.find(sel("ai-toolset-refresh-tools")).trigger("click");
    expect(w.emitted("refresh")).toHaveLength(1);
    const noUrl = mountPicker({ canRefresh: false });
    expect(noUrl.find(sel("ai-toolset-refresh-tools")).attributes("disabled")).toBeDefined();
    expect(noUrl.find(sel("ai-toolset-tools-hint")).text()).toContain("Enter the server URL");
  });

  it("shows progress with elapsed seconds and skeletons while the server is listed", async () => {
    vi.useFakeTimers();
    const w = mountPicker({ status: "loading", presetName: "Acme" });
    expect(w.find(sel("ai-toolset-tools-loading")).text()).toContain("Listing Acme's tools…");
    expect(w.find(sel("ai-toolset-tools-elapsed")).text()).toBe("0 s");
    expect(w.find(sel("ai-toolset-tools-skeleton")).exists()).toBe(true);
    expect(w.findAll(sel("ai-toolset-tools-skeleton-radio"))).toHaveLength(18);
    vi.advanceTimersByTime(3000);
    await w.vm.$nextTick();
    expect(w.find(sel("ai-toolset-tools-elapsed")).text()).toBe("3 s");
  });

  it("shows the connected line and the reach of the tools", () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    const line = w.find(sel("ai-toolset-tools-success")).text();
    expect(line).toContain("Connected");
    expect(line).toContain("4 tools found");
    expect(line).toContain("checked just now");
    expect(w.find(sel("ai-toolset-tools-hint")).exists()).toBe(false);
    expect(w.find(sel("ai-toolset-tools-reach")).exists()).toBe(false);
  });

  it("maps the saved lists onto Off, Chat and Everywhere", () => {
    const w = mountPicker({
      tools: TOOLS,
      status: "ok",
      lists: {
        allowed: ["search_logs", "create_monitor"],
        blocked: null,
        write: ["create_monitor"],
      },
    });
    expect(level(w, "search_logs")).toBe("everywhere");
    expect(level(w, "create_monitor")).toBe("chat");
    expect(level(w, "apm_traces")).toBe("off");
  });

  it("puts read-only tools under Look-up tools and the rest under Tools that make changes", async () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    const reads = w.find(sel("ai-toolset-tools-group-reads"));
    expect(reads.find(sel("ai-toolset-tool-search_logs")).exists()).toBe(true);
    expect(groupCount(w, "reads")).toBe("0 of 1 on");
    expect(groupCount(w, "changes")).toBe("2 of 3 on");
    expect(radio(w, "ai-toolset-tool-search_logs", "everywhere").exists()).toBe(true);
    for (const tool of ["create_monitor", "apm_traces"]) {
      for (const l of ["off", "chat"]) {
        expect(radio(w, `ai-toolset-tool-${tool}`, l).exists()).toBe(true);
        expect(radio(w, `ai-toolset-tool-${tool}`, l).attributes("disabled")).toBeUndefined();
      }
      const every = radio(w, `ai-toolset-tool-${tool}`, "everywhere");
      expect(every.exists()).toBe(true);
      expect(every.attributes("disabled")).toBeDefined();
      expect(every.element.closest(sel("ai-toolset-level-reason"))).not.toBeNull();
    }
    expect(
      radio(w, "ai-toolset-tool-search_logs", "everywhere").attributes("disabled"),
    ).toBeUndefined();
    expect(w.findAll(sel("ai-toolset-group-level")).length).toBe(0);
    for (const l of ["off", "chat", "everywhere"]) {
      expect(await menuItem(w, "reads", l)).not.toBeNull();
    }
    const changesEvery = await menuItem(w, "changes", "everywhere");
    expect(isOff(await menuItem(w, "changes", "chat"))).toBe(false);
    expect(isOff(changesEvery)).toBe(true);
    expect(changesEvery!.closest(sel("ai-toolset-level-reason"))).not.toBeNull();
  });

  it("shows why Everywhere is off limits for tools that may change things", async () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    const trigger = w.find(
      `${sel("ai-toolset-tool-create_monitor")} ${sel("ai-toolset-level-reason")}`,
    );
    await trigger.trigger("pointermove");
    await trigger.trigger("focus");
    await new Promise((r) => setTimeout(r, 50));
    expect(document.body.textContent).toContain(
      "run only in chat, so they can't run in Slack or automatic incident analysis",
    );
  });

  it("keeps the table body at a fixed height when no row matches", async () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    const cls = () => w.find(sel("ai-toolset-tools-grid")).classes();
    expect(cls()).toContain("h-130");
    await w.find(sel("ai-toolset-tools-filter")).find("input").setValue("zzz-no-match");
    expect(w.find(sel("ai-toolset-tools-empty")).exists()).toBe(true);
    expect(cls()).toContain("h-130");
    expect(cls().some((c) => c.startsWith("max-h"))).toBe(false);
    expect(w.find(sel("ai-toolset-tools-empty")).classes()).toContain("justify-center");
  });

  it("uses the new copy and a Set all menu on each group header", () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    const heads = w.find(sel("ai-toolset-tools-columns")).text();
    expect(heads).toContain("Don't use");
    expect(heads).toContain("In chat only");
    expect(heads).toContain("Everywhere");
    expect(heads).toContain("Never called");
    expect(heads).toContain("See each call");
    expect(heads).toContain("+ Slack, incidents");
    expect(w.find(sel("ai-toolset-tools-group-reads")).text()).toContain("Look-up tools");
    expect(w.find(sel("ai-toolset-tools-group-changes")).text()).toContain(
      "Tools that make changes",
    );
    expect(w.find(sel("ai-toolset-group-reads-set-all")).text()).toBe("Set all");
    expect(w.find(sel("ai-toolset-group-level-caption")).exists()).toBe(false);
  });

  it("a group radio sets every tool in the group and skips destructive ones", async () => {
    const w = mountPicker({
      tools: WRITES,
      status: "ok",
      lists: { allowed: [], blocked: null, write: [] },
    });
    await setAll(w, "changes", "chat");
    expect(last(w)).toEqual({ allowed: ["update_b"], blocked: null, write: ["update_b"] });
    await setAll(w, "reads", "everywhere");
    expect(last(w)).toEqual({ allowed: ["read_a"], blocked: null, write: [] });
  });

  it("locks a tool whose full name is over 64 characters to Off and says why", async () => {
    const name = "x".repeat(65);
    const w = mountPicker({
      tools: [{ name, read_only_hint: true }, ...WRITES],
      status: "ok",
      lists: { allowed: [], blocked: null, write: [] },
      toolsetName: "acme",
    });
    const row = `ai-toolset-tool-${name}`;
    expect(radio(w, row, "off").attributes("disabled")).toBeUndefined();
    expect(radio(w, row, "chat").attributes("disabled")).toBeDefined();
    expect(radio(w, row, "everywhere").attributes("disabled")).toBeDefined();
    expect(w.find(`${sel(row)} ${sel("ai-toolset-tool-note")}`).exists()).toBe(true);
    await setAll(w, "reads", "everywhere");
    expect(last(w)).toEqual({ allowed: ["read_a"], blocked: null, write: [] });
  });

  it("says every tool is on only when no allowed list is saved", () => {
    const all = mountPicker({ lists: { allowed: null, blocked: null, write: null } });
    expect(all.find(sel("ai-toolset-tools-empty")).text()).toBe(
      "Every tool is on, as no tool list is saved.",
    );
    const none = mountPicker({ lists: { allowed: [], blocked: null, write: null } });
    expect(none.find(sel("ai-toolset-tools-empty")).text()).not.toContain("Every tool is on");
  });

  it("a group's Off turns destructive tools off too", async () => {
    const all = ["read_a", "update_b", "drop_c"];
    const w = mountPicker({
      tools: WRITES,
      status: "ok",
      lists: { allowed: all, blocked: null, write: ["update_b", "drop_c"] },
    });
    await setAll(w, "changes", "off");
    expect(last(w)).toEqual({ allowed: ["read_a"], blocked: null, write: [] });
  });

  it("asks before a destructive tool goes on, and Keep off changes nothing", async () => {
    const w = mountPicker({
      tools: WRITES,
      status: "ok",
      lists: { allowed: [], blocked: null, write: [] },
    });
    expect(
      w.find(`${sel("ai-toolset-tool-drop_c")} ${sel("ai-toolset-tool-destructive")}`).text(),
    ).toBe("Cannot be undone");
    const dialog = w.findComponent(ODialog);
    await radio(w, "ai-toolset-tool-drop_c", "chat").trigger("click");
    expect(w.emitted("update:lists")).toBeUndefined();
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("title")).toBe('Allow "drop_c" in chat?');
    dialog.vm.$emit("click:secondary");
    await w.vm.$nextTick();
    expect(dialog.props("open")).toBe(false);
    expect(w.emitted("update:lists")).toBeUndefined();

    await radio(w, "ai-toolset-tool-drop_c", "chat").trigger("click");
    dialog.vm.$emit("click:primary");
    await w.vm.$nextTick();
    expect(last(w)).toEqual({ allowed: ["drop_c"], blocked: null, write: ["drop_c"] });
    expect(dialog.props("open")).toBe(false);
  });

  it("counts the filters and shows only the matching rows", async () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    const count = (id: string) => w.find(sel(`ai-toolset-tools-view-${id}`)).text();
    expect(count("all")).toBe("All 5");
    expect(count("on")).toBe("On 3");
    expect(count("off")).toBe("Off 2");
    expect(count("changes")).toBe("Make changes 3");
    await w.find(sel("ai-toolset-tools-view-changes")).trigger("click");
    expect(w.find(sel("ai-toolset-tools-group-reads")).exists()).toBe(false);
    expect(w.find(sel("ai-toolset-tools-group-saved")).exists()).toBe(false);
    expect(w.find(sel("ai-toolset-tool-create_monitor")).exists()).toBe(true);
    await w.find(sel("ai-toolset-tools-view-off")).trigger("click");
    expect(w.find(sel("ai-toolset-tool-search_logs")).exists()).toBe(true);
    expect(w.find(sel("ai-toolset-tool-apm_traces")).exists()).toBe(false);
  });

  it("searches by name and description, and says when nothing matches", async () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    await w.find(`${sel("ai-toolset-tools-filter")} input`).setValue("search logs");
    expect(w.find(sel("ai-toolset-tool-search_logs")).exists()).toBe(true);
    expect(w.find(sel("ai-toolset-tool-create_monitor")).exists()).toBe(false);
    await w.find(`${sel("ai-toolset-tools-filter")} input`).setValue("nothing-here");
    expect(w.find(sel("ai-toolset-tools-empty")).text()).toBe(
      "No tools match. Clear the search or pick another filter.",
    );
  });

  it("highlights a row whose level changed since the tools were listed", async () => {
    const w = mountPicker({ tools: TOOLS, status: "ok" });
    expect(w.find(`${sel("ai-toolset-tool-search_logs")}[data-changed]`).exists()).toBe(false);
    await w.setProps({ lists: { allowed: ["search_logs"], blocked: null, write: [] } });
    expect(w.find(`${sel("ai-toolset-tool-search_logs")}[data-changed]`).exists()).toBe(true);
  });

  it("locks a tool a blocked pattern keeps off, and lifts a blocked entry from its own row", async () => {
    const w = mountPicker({
      tools: TOOLS,
      status: "ok",
      lists: { allowed: ["search_logs"], blocked: ["apm_*", "old_tool"], write: null },
    });
    expect(radio(w, "ai-toolset-tool-apm_traces", "chat").attributes("disabled")).toBeDefined();
    expect(
      w.find(`${sel("ai-toolset-tool-apm_traces")} ${sel("ai-toolset-tool-note")}`).exists(),
    ).toBe(true);
    expect(radio(w, "ai-toolset-blocked-apm_*", "off").attributes("data-state")).toBe("checked");
    await radio(w, "ai-toolset-blocked-old_tool", "chat").trigger("click");
    expect(last(w).blocked).toEqual(["apm_*"]);
    expect(last(w).allowed).toContain("old_tool");
  });

  it("Off on a saved entry keeps its row, and Chat or Everywhere restores the lists", async () => {
    const start = { allowed: ["get_metric", "other_x"], blocked: null, write: ["get_metric"] };
    const w = mountPicker({ tools: TOOLS, status: "ok", lists: start });
    expect(
      w.find(`${sel("ai-toolset-tool-get_metric")} ${sel("ai-toolset-tool-note")}`).text(),
    ).toBe("Not offered by the server");
    await radio(w, "ai-toolset-tool-get_metric", "off").trigger("click");
    expect(last(w)).toEqual({ allowed: ["other_x"], blocked: null, write: [] });
    await w.setProps({ lists: last(w) });
    expect(w.find(sel("ai-toolset-tool-get_metric")).exists()).toBe(true);
    expect(level(w, "get_metric")).toBe("off");
    await radio(w, "ai-toolset-tool-get_metric", "chat").trigger("click");
    expect(last(w)).toEqual({
      allowed: ["other_x", "get_metric"],
      blocked: null,
      write: ["get_metric"],
    });
    await radio(w, "ai-toolset-tool-get_metric", "everywhere").trigger("click");
    expect(last(w).write).toEqual([]);
  });

  it("before connecting, a glob row says what it matches and Off keeps it, off", async () => {
    const w = mountPicker();
    expect(w.find(`${sel("ai-toolset-tool-apm_*")} ${sel("ai-toolset-tool-note")}`).text()).toBe(
      "Matches every tool starting with apm_",
    );
    await radio(w, "ai-toolset-tool-apm_*", "off").trigger("click");
    expect(last(w)).toEqual({ allowed: ["get_metric"], blocked: null, write: null });
    await w.setProps({ lists: last(w) });
    expect(level(w, "apm_*")).toBe("off");
    await radio(w, "ai-toolset-tool-apm_*", "chat").trigger("click");
    expect(last(w).allowed).toEqual(["get_metric", "apm_*"]);
  });

  it("renders exactly three radios per row and three menu items per header for every row kind", async () => {
    const w = mountPicker({
      tools: TOOLS,
      status: "ok",
      lists: {
        allowed: ["search_logs", "get_metric", "gone_*"],
        blocked: ["apm_*", "old_tool"],
        write: null,
      },
    });
    const rows = w
      .findAll('[data-test^="ai-toolset-tool-"], [data-test^="ai-toolset-blocked-"]')
      .filter((r) => r.attributes("data-test") !== "ai-toolset-tool-picker")
      .filter((r) => r.find(sel("ai-toolset-tool-level")).exists());
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const r of rows) {
      const vals = r
        .findAll(sel("ai-toolset-tool-level"))
        .map((x) => x.attributes("data-test-value"));
      expect(vals).toEqual(["off", "chat", "everywhere"]);
    }
    for (const g of ["reads", "changes", "saved"]) {
      for (const l of ["off", "chat", "everywhere"]) {
        expect(await menuItem(w, g, l)).not.toBeNull();
      }
    }
  });

  it("saved entries: names take all levels, a pattern with no write list cannot be Everywhere", async () => {
    const w = mountPicker({
      lists: { allowed: ["get_metric", "apm_*"], blocked: null, write: ["get_metric"] },
    });
    expect(level(w, "get_metric")).toBe("chat");
    expect(
      radio(w, "ai-toolset-tool-get_metric", "everywhere").attributes("disabled"),
    ).toBeUndefined();
    expect(level(w, "apm_*")).toBe("everywhere");
    const nw = mountPicker({ lists: { allowed: ["apm_*"], blocked: null, write: null } });
    const r = radio(nw, "ai-toolset-tool-apm_*", "everywhere");
    expect(r.attributes("disabled")).toBeDefined();
    expect(r.element.closest(sel("ai-toolset-level-reason"))).not.toBeNull();
    expect(isOff(await menuItem(nw, "saved", "everywhere"))).toBe(true);
    expect(isOff(await menuItem(nw, "saved", "chat"))).toBe(false);
  });

  it("the saved group's set-all sets every exact name", async () => {
    const w = mountPicker({
      lists: { allowed: ["a_one", "b_two"], blocked: null, write: [] },
    });
    await setAll(w, "saved", "chat");
    expect(last(w)).toEqual({
      allowed: ["a_one", "b_two"],
      blocked: null,
      write: ["a_one", "b_two"],
    });
  });

  it("the saved group's Off clears every saved entry and keeps the blocks", async () => {
    const w = mountPicker({
      lists: { allowed: ["get_metric", "apm_*"], blocked: ["delete_*"], write: null },
    });
    await setAll(w, "saved", "off");
    expect(last(w)).toEqual({ allowed: [], blocked: ["delete_*"], write: null });
    await w.setProps({ lists: last(w) });
    expect(level(w, "get_metric")).toBe("off");
    expect(level(w, "apm_*")).toBe("off");
  });
});
