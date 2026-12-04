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
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";

import type { AssistantHostAdapter } from "@/composables/assistant/pure";
import {
  resetEditorProposalsForTests,
  useEditorProposal,
} from "@/composables/assistant/useEditorProposal";

import { fakeEvidence } from "../__tests__/fakeEvidence";
import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantQueryBlock, { PREVIEW_ROWS, type QueryBlock } from "./AssistantQueryBlock.vue";

vi.mock("@/components/QueryEditor.vue", () => ({
  default: { props: ["query"], template: "<pre>{{ query }}</pre>" },
}));

const FROM = Date.UTC(2026, 9, 14, 8, 13);
const TO = FROM + 15 * 60_000;

const block: QueryBlock = {
  blockId: "b1",
  query: {
    language: "sql",
    text: 'SELECT * FROM "default"',
    stream: "default",
    streamType: "logs",
    from: FROM,
    to: TO,
    org: "default",
  },
  rangeSource: "turn",
};

describe("AssistantQueryBlock", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountBlock = (props: Record<string, unknown> = {}, live = true, newTab = false) => {
    const evidence = fakeEvidence();
    evidence.host.prefersNewTab.mockReturnValue(newTab);
    const wrapper = mount(AssistantQueryBlock, {
      props: { block, isLast: true, permissions: {}, sid: live ? evidence.sid : null, ...props },
      attachTo: document.body,
      global: {
        plugins: [
          fakeRouter([
            { path: "/traces", name: "traces", component: { render: () => null } },
            { path: "/metrics", name: "metrics", component: { render: () => null } },
          ]),
        ],
        provide: live ? evidence.provide : {},
      },
    });
    return { wrapper, ...evidence };
  };

  it("names the group by language, stream and range, and offers Run · Open in Logs · Copy query without a Retry", () => {
    const { wrapper } = mountBlock();
    const group = wrapper.get('[data-test="assistant-query-block"]');
    expect(group.attributes("role")).toBe("group");
    expect(group.attributes("aria-label")).toMatch(/^SQL query on default, .+–.+$/);
    const run = wrapper.get('[data-test="assistant-query-run"]');
    expect(run.text()).toBe("Run");
    const open = wrapper.get('[data-test="assistant-query-open"]');
    expect(open.text()).toMatch(/^Open in Logs · \d\d:\d\d–\d\d:\d\d$/);
    expect(open.attributes("aria-label")).toBeUndefined();
    const head = wrapper.get('[data-test="assistant-query-text-chrome"]');
    expect(head.get('[data-test="assistant-query-text-copy"]').attributes("aria-label")).toBe(
      "Copy query",
    );
    expect(
      head
        .find('[data-test="assistant-query-text-foot"] [data-test="assistant-query-open"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-test="assistant-query-copy"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Retry");
  });

  it("names a new tab when Open goes to one, and still opens through the applier", async () => {
    const { wrapper } = mountBlock();
    expect(
      wrapper.get('[data-test="assistant-query-open"]').attributes("aria-label"),
    ).toBeUndefined();
    const docked = mountBlock({}, true, true);
    const tab = docked.wrapper.get('[data-test="assistant-query-open"]');
    expect(tab.attributes("aria-label")).toMatch(
      /^Open in Logs · \d\d:\d\d–\d\d:\d\d \(opens in a new tab\)$/,
    );
    await tab.trigger("click");
    expect(docked.host.dispatch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ kind: "open_in_explorer" }),
    );
  });

  it("previews 5 rows and opens the rest in the explorer: Open in Logs for all N", async () => {
    const { wrapper, host, runs } = mountBlock();
    const rows = Array.from({ length: 30 }, (_, i) => ({ a: String(i) }));
    runs.set("b1", { status: "done", startedAt: 1, rows, columns: ["a"], total: 1284, tookMs: 1 });
    await flushPromises();
    const table = wrapper.get('[data-test="assistant-query-table"]');
    expect(table.findAll("tbody tr")).toHaveLength(PREVIEW_ROWS);
    const all = wrapper.get('[data-test="assistant-query-open-all"]');
    expect(all.text()).toBe("Open in Logs for all 1,284");
    await all.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ kind: "open_in_explorer" }),
    );
    runs.set("b1", { status: "done", startedAt: 1, rows: rows.slice(0, 3), total: 3, tookMs: 1 });
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-query-open-all"]').exists()).toBe(false);
  });

  it("renders one code card: actions in its head (Copy, Open, More) and Run in the foot", () => {
    const { wrapper } = mountBlock();
    const card = wrapper.get('[data-test="assistant-query-text-chrome"]');
    expect(card.get('[data-test="assistant-query-text-lang"]').text()).toBe("SQL");
    expect(card.get('[data-test="assistant-query-text-meta"]').text()).toMatch(
      /^stream default · /,
    );
    const ids = [
      "assistant-query-text-copy",
      "assistant-query-more",
      "assistant-query-open",
      "assistant-query-run",
    ];
    const order = card
      .findAll("[data-test]")
      .map((el) => el.attributes("data-test"))
      .filter((id) => ids.includes(id!));
    expect(order).toEqual(ids);
    const foot = card.get('[data-test="assistant-query-text-foot"]');
    expect(
      card
        .find('[data-test="assistant-query-text-foot"] [data-test="assistant-query-more"]')
        .exists(),
    ).toBe(false);
    const footRun = foot.get('[data-test="assistant-query-run"]');
    expect(footRun.text()).toBe("Run");
    expect(footRun.classes()).toContain("ms-auto");
    const logs = foot.get('[data-test="assistant-query-open"]');
    expect(logs.classes()).not.toContain("border");
    expect(logs.classes().filter((c) => c !== "ms-auto")).toEqual(
      footRun.classes().filter((c) => c !== "ms-auto"),
    );
  });

  it("never makes Run primary, on the last block or any other", () => {
    for (const isLast of [true, false]) {
      const { wrapper } = mountBlock({ isLast });
      expect(wrapper.get('[data-test="assistant-query-run"]').classes().join(" ")).not.toContain(
        "bg-button-primary",
      );
    }
  });

  it("dispatches Run and shows the rows, the stop control while running, and announces the count", async () => {
    const { wrapper, host, runs } = mountBlock();
    runs.set("b1", { status: "running", startedAt: Date.now() });
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-query-stop"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-query-actions"]').exists()).toBe(false);
    runs.set("b1", {
      status: "done",
      startedAt: 1,
      rows: [{ a: "1" }],
      columns: ["a"],
      total: 4,
      tookMs: 380,
      window: { from: FROM, to: TO, fallback: false, capped: false },
    });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-query-summary"]').text()).toMatch(
      /^4 rows · 380 ms · .+–.+$/,
    );
    expect(wrapper.get('[data-test="assistant-query-results"]').attributes("aria-label")).toMatch(
      /^Results of SQL query on default, /,
    );
    runs.delete("b1");
    await flushPromises();
    await wrapper.get('[data-test="assistant-query-run"]').trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(expect.any(String), {
      kind: "run_query",
      query: block.query,
      blockId: "b1",
    });
  });

  it("draws a run's table inside its query's card, with Edit query and Add to dashboard in its foot", async () => {
    const { wrapper, host, runs } = mountBlock({ turnId: "t7" });
    const card = () => wrapper.get('[data-test="assistant-query-text-chrome"]');
    expect(card().find('[data-test="assistant-query-edit"]').exists()).toBe(false);
    expect(card().find('[data-test="assistant-query-results-dashboard"]').exists()).toBe(false);
    runs.set("b1", { status: "done", startedAt: 1, rows: [{ a: "1" }], columns: ["a"], total: 1 });
    await flushPromises();
    const ids = [
      "assistant-query-text",
      "assistant-query-table",
      "assistant-query-text-foot",
      "assistant-query-open",
      "assistant-query-edit",
      "assistant-query-results-dashboard",
      "assistant-query-run",
    ];
    const order = card()
      .findAll("[data-test]")
      .map((el) => el.attributes("data-test"))
      .filter((id) => ids.includes(id!));
    expect(order).toEqual(ids);
    const edit = card().get('[data-test="assistant-query-edit"]');
    expect(edit.text()).toBe("Edit query");
    expect(edit.attributes("href")).toBe(
      card().get('[data-test="assistant-query-open"]').attributes("href"),
    );
    await edit.trigger("click");
    expect(host.dispatch).toHaveBeenLastCalledWith(expect.any(String), {
      kind: "open_in_explorer",
      query: block.query,
      explorer: "logs",
    });
    await card().get('[data-test="assistant-query-results-dashboard"]').trigger("click");
    expect(host.dispatch).toHaveBeenLastCalledWith(expect.any(String), {
      kind: "add_to_dashboard_draft",
      query: block.query,
      turnId: "t7",
    });
  });

  it("offers Add to dashboard under a table only to a reader who can create dashboards", async () => {
    const { wrapper, runs } = mountBlock({ permissions: { dashboardCreate: false } });
    runs.set("b1", { status: "done", startedAt: 1, rows: [{ a: "1" }], columns: ["a"], total: 1 });
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-query-edit"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-query-results-dashboard"]').exists()).toBe(false);
  });

  it("says no rows, the server's reason or no access, never an empty table", async () => {
    const { wrapper, runs } = mountBlock();
    runs.set("b1", { status: "empty", startedAt: 1, rows: [] });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-query-outcome"]').text()).toBe(
      "No rows in this range",
    );
    runs.set("b1", { status: "forbidden", startedAt: 1 });
    await flushPromises();
    const outcome = wrapper.get('[data-test="assistant-query-outcome"]');
    expect(outcome.text()).toBe("You don't have access to stream default");
    expect(outcome.find("code").text()).toBe("default");
    expect(wrapper.find('[data-test="assistant-query-run"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-query-text-foot"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="assistant-query-open"]').classes().join(" ")).not.toContain(
      "bg-button-primary",
    );
    runs.set("b1", { status: "failed", startedAt: 1, reason: "bad field" });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-query-outcome"]').text()).toBe(
      "Query failed: bad field",
    );
    expect(wrapper.find('[data-test="assistant-query-table"]').exists()).toBe(false);
  });

  it("states the window that ran when the answer named none, or when it was cut to 7 days", async () => {
    const unknown = { ...block, query: { ...block.query, from: undefined, to: undefined } };
    const { wrapper, runs } = mountBlock({ block: unknown });
    expect(wrapper.get('[data-test="assistant-query-text-meta"]').text()).toBe(
      "stream default · range: unknown · runs on the last 15 min",
    );
    const done = { status: "done" as const, startedAt: 1, rows: [], total: 0, tookMs: 5 };
    runs.set("b1", {
      ...done,
      window: { from: TO - 900_000, to: TO, fallback: true, capped: false },
    });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-query-summary"]').text()).toBe(
      "0 rows · 5 ms · last 15 min",
    );
    runs.set("b1", { ...done, window: { from: FROM, to: TO, fallback: false, capped: true } });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-query-summary"]').text()).toMatch(
      /\(cut to the last 7 days\)$/,
    );
  });

  it("moves focus to the results on Stop and says it stopped", async () => {
    const { wrapper, host, runs } = mountBlock();
    runs.set("b1", { status: "running", startedAt: Date.now() });
    await flushPromises();
    host.dispatch.mockImplementationOnce(async () => {
      runs.set("b1", { status: "stopped", startedAt: 1 });
      return { ok: true };
    });
    await wrapper.get('[data-test="assistant-query-stop"]').trigger("click");
    await flushPromises();
    const results = wrapper.get('[data-test="assistant-query-results"]');
    expect(document.activeElement).toBe(results.element);
    expect(wrapper.get('[data-test="assistant-query-outcome"]').text()).toBe("Stopped");
  });

  it("#17506-26: pads the results inside their focus ring, so it clears the summary and Open in Logs", async () => {
    const { wrapper, runs } = mountBlock();
    const rows = Array.from({ length: 8 }, (_, i) => ({ a: String(i) }));
    runs.set("b1", { status: "done", startedAt: 1, rows, columns: ["a"], total: 8, tookMs: 1 });
    await flushPromises();
    const results = wrapper.get('[data-test="assistant-query-results"]');
    expect(results.classes()).toEqual(
      expect.arrayContaining(["focus-visible:ring-2", "focus-visible:ring-inset", "px-3", "py-2"]),
    );
    expect(results.find('[data-test="assistant-query-open-all"]').exists()).toBe(true);
  });

  it("#17506-27: shows the preview's times in the org zone and its counts grouped, as the answer writes them", async () => {
    const { wrapper, runs } = mountBlock();
    const rows = [{ _timestamp: "2026-11-30T19:00:00", count: "276008" }];
    runs.set("b1", {
      status: "done",
      startedAt: 1,
      rows,
      columns: ["_timestamp", "count"],
      total: 1,
      tookMs: 1,
    });
    await flushPromises();
    const cells = wrapper
      .findAll('[data-test="assistant-query-table"] tbody td')
      .map((td) => td.text());
    expect(cells).toEqual(["2026-11-30 19:00 UTC", "276,008"]);
  });

  it("says why another org's session refused a draft, and drafts carry the block's turn", async () => {
    const { wrapper, host } = mountBlock({ turnId: "t7" });
    const items = () => wrapper.vm.$.setupState.menuItems as { id: string; run(): void }[];
    host.dispatch.mockResolvedValueOnce({ ok: false, reason: "other_org" } as never);
    items()
      .find((entry) => entry.id === "add-dashboard")!
      .run();
    await flushPromises();
    expect(host.dispatch).toHaveBeenCalledWith(expect.any(String), {
      kind: "add_to_dashboard_draft",
      query: block.query,
      turnId: "t7",
    });
    expect(host.announce).toHaveBeenCalledWith(
      expect.any(String),
      "This query belongs to default. Switch organization to run it.",
    );
    expect(items().map((entry) => entry.id)).toEqual(["add-dashboard", "create-alert"]);
  });

  it("stops a run on Escape", async () => {
    const { wrapper, host, runs } = mountBlock();
    runs.set("b1", { status: "running", startedAt: Date.now() });
    await flushPromises();
    wrapper
      .get('[data-test="assistant-query-block"]')
      .element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(host.dispatch).toHaveBeenCalledWith(expect.any(String), {
      kind: "stop_query",
      blockId: "b1",
    });
  });

  it("opens through the explorer applier on a plain click and leaves Ctrl-click to the browser", async () => {
    const { wrapper, host } = mountBlock();
    const open = wrapper.get('[data-test="assistant-query-open"]');
    expect(open.element.tagName).toBe("A");
    expect(open.attributes("href")).toContain("type=ai_chat_query");
    await open.trigger("click", { ctrlKey: true });
    expect(host.dispatch).not.toHaveBeenCalled();
    await open.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(expect.any(String), {
      kind: "open_in_explorer",
      query: block.query,
      explorer: "logs",
    });
  });

  it("names the block's own range on Open and keeps that range in the link it opens", () => {
    const { wrapper } = mountBlock();
    const open = wrapper.get('[data-test="assistant-query-open"]');
    const params = new URLSearchParams(open.attributes("href")!.split("?")[1]);
    expect(params.get("from")).toBe(String(FROM * 1000));
    expect(params.get("to")).toBe(String(TO * 1000));
    const unknown = mountBlock({
      block: { ...block, query: { ...block.query, from: undefined, to: undefined } },
    });
    expect(unknown.wrapper.get('[data-test="assistant-query-open"]').text()).toBe("Open in Logs");
  });

  it("reads Open in Metrics for PromQL and Open in Traces for a traces stream", () => {
    const promql = mountBlock({
      block: { ...block, query: { ...block.query, language: "promql", streamType: "metrics" } },
    });
    const metricsOpen = promql.wrapper.get('[data-test="assistant-query-open"]');
    expect(metricsOpen.text()).toMatch(/^Open in Metrics · /);
    expect(promql.wrapper.find('[data-test="assistant-query-run"]').exists()).toBe(false);
    const traces = mountBlock({
      block: { ...block, query: { ...block.query, streamType: "traces" } },
    });
    const tracesOpen = traces.wrapper.get('[data-test="assistant-query-open"]');
    expect(tracesOpen.text()).toMatch(/^Open in Traces · /);
  });

  it("reads Inserted until the editor's label goes, then offers Insert again", async () => {
    const editorHost = {
      id: "alert_query",
      language: "sql",
      getBuffer: () => text.value,
      focusEditor: vi.fn(),
    } as unknown as AssistantHostAdapter;
    const text = ref("SELECT 1");
    const scope = effectScope();
    const proposal = scope.run(() =>
      useEditorProposal(editorHost, { write: (next) => void (text.value = next) }),
    )!;
    const { wrapper, host } = mountBlock({ host: editorHost });
    host.dispatch.mockImplementationOnce(async () => {
      const handle = await proposal.propose(block.query.text, {
        mode: "replace",
        provenance: { prompt: "" },
        canRun: false,
      });
      handle.accept();
      return { ok: true, detail: { decision: "accepted", note: null } } as never;
    });
    const state = () => wrapper.vm.$.setupState.insertState as string;
    const insert = () =>
      (wrapper.vm.$.setupState.menuItems as { id: string; run(): void; disabled?: boolean }[]).find(
        (entry) => entry.id === "insert",
      )!;
    insert().run();
    await flushPromises();
    expect(state()).toBe("inserted");
    expect(insert().disabled).toBe(true);
    proposal.revert("original");
    await flushPromises();
    expect(state()).toBe("idle");
    expect(insert().disabled).toBe(false);
    scope.stop();
    resetEditorProposalsForTests();
  });

  it("drops Run, Insert and the overflow on a shared page; Open opens a new tab", () => {
    const { wrapper } = mountBlock({ readonly: true }, false);
    expect(wrapper.find('[data-test="assistant-query-run"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-query-more"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-query-insert"]').exists()).toBe(false);
    const open = wrapper.get('[data-test="assistant-query-open"]');
    expect(open.attributes("target")).toBe("_blank");
    expect(open.attributes("rel")).toContain("noopener");
  });

  it("names another org instead of running its query", () => {
    const { wrapper } = mountBlock({ block: { ...block, query: { ...block.query, org: "acme" } } });
    expect(wrapper.get('[data-test="assistant-query-other-org"]').text()).toBe(
      "This query belongs to acme. Switch organization to run it.",
    );
    expect(wrapper.find('[data-test="assistant-query-run"]').exists()).toBe(false);
  });

  it("offers neither Open nor the drafts for a VRL block", () => {
    const { wrapper } = mountBlock({
      block: { ...block, query: { ...block.query, language: "vrl", text: ".a = 1" } },
    });
    expect(wrapper.find('[data-test="assistant-query-open"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-query-text-foot"]').exists()).toBe(false);
    const items = wrapper.vm.$.setupState.menuItems as { id: string }[];
    expect(items.map((entry) => entry.id)).not.toContain("add-dashboard");
    expect(items.map((entry) => entry.id)).not.toContain("create-alert");
  });

  it("has no Open on a readonly page whose host has no explorer", () => {
    const { wrapper } = mountBlock({ readonly: true, openable: false }, false);
    expect(wrapper.find('[data-test="assistant-query-open"]').exists()).toBe(false);
  });

  it("links the source step", () => {
    const linked = mountBlock({ block: { ...block, sourceCallId: "c3" }, sourceStep: 3 });
    const items = linked.wrapper.vm.$.setupState.menuItems as { id: string; label: string }[];
    expect(items.find((entry) => entry.id === "source-step")?.label).toBe("from step 3");
  });
});
