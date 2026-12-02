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

import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { assistantWalkthroughKey } from "@/composables/assistant/pure";
import { createWalkthroughHost } from "@/composables/assistant/walkthrough";
import { raw } from "@/types/i18n";

import { trackAssistant } from "@/services/assistantAnalytics";

import { fakeEvidence } from "../__tests__/fakeEvidence";
import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantWalkthroughPane from "./AssistantWalkthroughPane.vue";

vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: vi.fn(),
}));

vi.mock("@/components/QueryEditor.vue", () => ({
  default: { props: ["query"], template: "<pre>{{ query }}</pre>" },
}));

const FROM = Date.UTC(2026, 10, 29, 8, 0);
const TO = FROM + 15 * 60_000;
const SQL = `SELECT service_name, count(*) AS errors FROM "default" WHERE http_status = 502 GROUP BY 1`;

const streams = Array.from({ length: 10 }, (_, i) => ({ name: `s${i}`, stream_type: "logs" }));

const blocks: ContentBlock[] = [
  {
    type: "tool_call",
    tool: "StreamList",
    call_id: "c1",
    stepState: "done",
    result: { items: streams, columns: ["name", "stream_type"], total: 42 },
  },
  {
    type: "tool_call",
    tool: "SearchSQL",
    call_id: "c2",
    stepState: "done",
    callArgs: { stream_name: "default", sql: SQL, start_time: FROM * 1000, end_time: TO * 1000 },
    summary: { count: 4, took: 800 } as any,
    result: { hits: [{ service_name: "checkout", errors: "121" }], total: 4 },
  },
  {
    type: "tool_call",
    tool: "GetAlert",
    call_id: "c3",
    stepState: "done",
    result: {
      fields: [
        ["name", "checkout-5xx"],
        ["stream_name", "default"],
        ["x_custom", "kept"],
      ],
    },
    navigationAction: {
      resource_type: "alert",
      action: "navigate_direct",
      label: "View Alert",
      target: { alert_id: "a1", folder: "default" },
    },
  },
  { type: "tool_call", tool: "SearchTraces", call_id: "c4", stepState: "running" },
];

const failedQuery: ContentBlock = {
  type: "tool_call",
  tool: "SearchSQL",
  call_id: "c5",
  stepState: "failed",
  success: false,
  resultMessage: "Search field not found: service",
  callArgs: { stream_name: "default", sql: SQL, start_time: FROM * 1000, end_time: TO * 1000 },
};

const message = (list: ContentBlock[]): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: list,
});

const blank = { render: () => null };

describe("AssistantWalkthroughPane", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.mocked(trackAssistant).mockClear();
  });

  const mountPane = (list: ContentBlock[], turn: Record<string, unknown> = {}, newTab = false) => {
    const evidence = fakeEvidence();
    evidence.host.prefersNewTab.mockReturnValue(newTab);
    const wrapper = mount(AssistantWalkthroughPane, {
      props: { entry: { message: message(list), turn: evidence.turn(turn), live: false } },
      attachTo: document.body,
      global: {
        plugins: [
          fakeRouter([
            { path: "/streams", name: "logstreams", component: blank },
            { path: "/alerts", name: "alertList", component: blank },
            { path: "/alerts/:alert_id", name: "alertDetail", component: blank },
            { path: "/dashboards", name: "dashboards", component: blank },
            { path: "/incidents", name: "incidentList", component: blank },
          ]),
        ],
        provide: evidence.provide,
      },
    });
    return { wrapper, ...evidence };
  };

  const open = async (wrapper: ReturnType<typeof mountPane>["wrapper"], callId: string) => {
    await wrapper
      .get(`[data-test="assistant-walkthrough-step-${callId}"] button[aria-expanded]`)
      .trigger("click");
    await flushPromises();
  };

  it("numbers every step in the order the trail has, with the running one last", () => {
    const { wrapper } = mountPane(blocks);
    const rows = wrapper.findAll('[data-test^="assistant-walkthrough-step-"]');
    expect(rows.map((row) => row.attributes("data-state"))).toEqual([
      "done",
      "done",
      "done",
      "running",
    ]);
    expect(rows.map((row) => row.text())).toEqual([
      expect.stringMatching(/^1\s*Listed streams/),
      expect.stringMatching(/^2\s*Queried default/),
      expect.stringMatching(/^3\s*Read alert checkout-5xx/),
      expect.stringMatching(/^4/),
    ]);
  });

  it("shows a cut list's first rows under the app's column names, with one Show all link", async () => {
    const { wrapper, host, sid } = mountPane(blocks);
    await open(wrapper, "c1");
    const card = wrapper.get('[data-test="assistant-walkthrough-card-c1"]');
    expect(card.text()).toContain("42 streams");
    expect(card.findAll("tbody tr")).toHaveLength(10);
    expect(card.findAll("th").map((th) => th.text())).toEqual(["Name", "Stream Type"]);
    expect(wrapper.find('[data-test="assistant-walkthrough-open-c1"]').exists()).toBe(false);
    const all = wrapper.get('[data-test="assistant-walkthrough-show-all-c1"]');
    expect(all.text()).toBe("Show all 42");
    expect(all.attributes("href")).toContain("/streams");
    await all.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(sid, {
      kind: "navigate",
      target: { name: "logstreams", query: { org_identifier: "default" } },
      label: "Show all 42",
    });
  });

  it("opens a whole list from its header link", async () => {
    const whole: ContentBlock = {
      ...blocks[0],
      result: { items: streams, columns: ["name", "stream_type"], total: 10 },
    };
    const { wrapper } = mountPane([whole]);
    await open(wrapper, "c1");
    expect(wrapper.find('[data-test="assistant-walkthrough-show-all-c1"]').exists()).toBe(false);
    const link = wrapper.get('[data-test="assistant-walkthrough-open-c1"]');
    expect(link.text()).toBe("Open in Streams");
    expect(link.attributes("href")).toContain("/streams");
  });

  it("keeps Open on a failed query step, as the trail does", async () => {
    const { wrapper } = mountPane([failedQuery]);
    await open(wrapper, "c5");
    expect(wrapper.get('[data-test="assistant-walkthrough-open-c5"]').text()).toBe("Open in Logs");
    expect(wrapper.get('[data-test="assistant-walkthrough-card-c5"]').text()).not.toContain(
      "Results",
    );
  });

  it("opens in a new tab where the host prefers it, and tracks each link by its kind", async () => {
    const { wrapper, host } = mountPane(blocks, {}, true);
    await open(wrapper, "c2");
    await open(wrapper, "c3");
    const query = wrapper.get('[data-test="assistant-walkthrough-open-c2"]');
    expect(query.attributes("target")).toBe("_blank");
    expect(query.attributes("rel")).toBe("noopener noreferrer");
    await query.trigger("click");
    await wrapper.get('[data-test="assistant-walkthrough-open-c3"]').trigger("click");
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(vi.mocked(trackAssistant).mock.calls).toEqual([
      ["ai_evidence_action", { action: "open_explorer", block_kind: "query", language: "sql" }],
      ["ai_navigation", { mode: "link_card", taken: true, blocked_unsaved: false }],
    ]);
  });

  it("wraps a query's text instead of clipping it", async () => {
    const { wrapper } = mountPane(blocks);
    await open(wrapper, "c2");
    const query = wrapper.get('[data-test="assistant-walkthrough-query-c2"]');
    expect(query.find("pre").classes()).toContain("o2-code-pre--wrap");
  });

  it("moves focus in when opened from its chip, closes on Escape and gives focus back", async () => {
    const chip = document.createElement("button");
    chip.setAttribute("aria-controls", "assistant-walkthrough-pane");
    chip.setAttribute("aria-expanded", "true");
    document.body.append(chip);
    chip.focus();
    const { wrapper } = mountPane(blocks);
    await flushPromises();
    expect(wrapper.element.contains(document.activeElement)).toBe(true);
    await wrapper.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(document.activeElement).toBe(chip);
  });

  it("leaves focus where it is when it reopens on a reload", async () => {
    const { wrapper } = mountPane(blocks);
    await flushPromises();
    expect(wrapper.element.contains(document.activeElement)).toBe(false);
  });

  it("makes the transcript it covers inert while it lies over it", async () => {
    const media = vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("matchMedia", media);
    const covered = document.createElement("div");
    document.body.append(covered);
    const evidence = fakeEvidence();
    const wrapper = mount(AssistantWalkthroughPane, {
      props: {
        entry: { message: message(blocks), turn: evidence.turn({}), live: false },
        covers: covered,
      },
      attachTo: document.body,
      global: { plugins: [fakeRouter([])], provide: evidence.provide },
    });
    await flushPromises();
    expect(covered.hasAttribute("inert")).toBe(true);
    wrapper.unmount();
    expect(covered.hasAttribute("inert")).toBe(false);
    vi.unstubAllGlobals();
  });

  it("takes focus from the transcript it comes to cover on a resize, and closes on Escape", async () => {
    let listener: (() => void) | null = null;
    const query = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    query.addEventListener.mockImplementation((_: string, fn: () => void) => (listener = fn));
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => query),
    );
    const covered = document.createElement("div");
    const composer = document.createElement("textarea");
    covered.append(composer);
    document.body.append(covered);
    composer.focus();
    const evidence = fakeEvidence();
    const wrapper = mount(AssistantWalkthroughPane, {
      props: {
        entry: { message: message(blocks), turn: evidence.turn({}), live: false },
        covers: covered,
      },
      attachTo: document.body,
      global: { plugins: [fakeRouter([])], provide: evidence.provide },
    });
    await flushPromises();
    expect(document.activeElement).toBe(composer);
    query.matches = true;
    listener!();
    await flushPromises();
    expect(covered.hasAttribute("inert")).toBe(true);
    expect(wrapper.element.contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
    vi.unstubAllGlobals();
  });

  it("never shows a credential a failed step's error or suggestion echoes", async () => {
    const echoed: ContentBlock = {
      type: "tool_call",
      tool: "GetAlert",
      call_id: "c6",
      stepState: "failed",
      success: false,
      resultMessage: "bad token Bearer abc123def456 rejected",
      suggestion: "retry with password=hunter22",
    };
    const { wrapper } = mountPane([echoed]);
    await open(wrapper, "c6");
    const card = wrapper.get('[data-test="assistant-walkthrough-card-c6"]').text();
    expect(card).toContain("Bearer [redacted] rejected");
    expect(card).not.toContain("abc123def456");
    expect(card).not.toContain("hunter22");
    const row = wrapper.get('[data-test="assistant-walkthrough-step-c6"]');
    expect(row.html()).not.toContain("abc123def456");
  });

  it("titles a failed step by the server's sentence and keeps the raw body in its card", async () => {
    const body = '{"code":10002,"message":"Service unavailable","trace_id":"4bf92f3577b34da6"}';
    const { wrapper } = mountPane([{ ...failedQuery, resultMessage: `Error 503: ${body}` }]);
    const row = wrapper.get('[data-test="assistant-walkthrough-step-c5"]');
    expect(row.text()).toContain("Query failed · Service unavailable");
    expect(row.text()).not.toContain("trace_id");
    await open(wrapper, "c5");
    expect(wrapper.get('[data-test="assistant-walkthrough-card-c5"]').text()).toContain(
      `Error 503: ${body}`,
    );
  });

  it("reaches Show all from an empty page of a longer list", async () => {
    const empty: ContentBlock = {
      type: "tool_call",
      tool: "ListIncidents",
      call_id: "c7",
      stepState: "done",
      result: { items: [], total: 42 },
    };
    const { wrapper } = mountPane([empty]);
    await open(wrapper, "c7");
    const all = wrapper.get('[data-test="assistant-walkthrough-show-all-c7"]');
    expect(all.attributes("href")).toContain("/incidents");
  });

  it("opens Show all in the dashboard folder the step listed", async () => {
    const listed: ContentBlock = {
      type: "tool_call",
      tool: "ListDashboards",
      call_id: "c8",
      stepState: "done",
      callArgs: { folder: "f-team" },
      result: { items: streams, columns: ["name"], total: 42 },
    };
    const { wrapper, host, sid } = mountPane([listed]);
    await open(wrapper, "c8");
    const all = wrapper.get('[data-test="assistant-walkthrough-show-all-c8"]');
    expect(all.attributes("href")).toContain("folder=f-team");
    await all.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(sid, {
      kind: "navigate",
      target: { name: "dashboards", query: { org_identifier: "default", folder: "f-team" } },
      label: "Show all 42",
    });
  });

  it("gives focus to the composer on Escape when the chip it came from is gone", async () => {
    const covered = document.createElement("div");
    const composer = document.createElement("textarea");
    covered.append(composer);
    document.body.append(covered);
    const evidence = fakeEvidence();
    const wrapper = mount(AssistantWalkthroughPane, {
      props: {
        entry: { message: message([]), turn: evidence.turn({}), live: false },
        covers: covered,
      },
      attachTo: document.body,
      global: { plugins: [fakeRouter([])], provide: evidence.provide },
    });
    await flushPromises();
    (wrapper.element as HTMLElement).focus();
    await wrapper.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(document.activeElement).toBe(composer);
  });

  it("gives focus to a control on Escape when a gate replaced the composer", async () => {
    const covered = document.createElement("div");
    const retry = document.createElement("button");
    covered.append(retry);
    document.body.append(covered);
    const evidence = fakeEvidence();
    const wrapper = mount(AssistantWalkthroughPane, {
      props: {
        entry: { message: message([]), turn: evidence.turn({}), live: false },
        covers: covered,
      },
      attachTo: document.body,
      global: { plugins: [fakeRouter([])], provide: evidence.provide },
    });
    await flushPromises();
    (wrapper.element as HTMLElement).focus();
    await wrapper.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(document.activeElement).toBe(retry);
  });

  it("takes focus when it reopens on a reload over the transcript, so Escape reaches it", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    const covered = document.createElement("div");
    document.body.append(covered);
    const evidence = fakeEvidence();
    const wrapper = mount(AssistantWalkthroughPane, {
      props: {
        entry: { message: message(blocks), turn: evidence.turn({}), live: false },
        covers: covered,
      },
      attachTo: document.body,
      global: { plugins: [fakeRouter([])], provide: evidence.provide },
    });
    await flushPromises();
    expect(wrapper.element.contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
    vi.unstubAllGlobals();
  });

  it("rings and focuses the step a citation names", async () => {
    const evidence = fakeEvidence();
    const walkthrough = createWalkthroughHost({ sid: () => "s1" as never, userOrgKey: () => null });
    walkthrough.reveal("t1", "c2");
    mount(AssistantWalkthroughPane, {
      props: { entry: { message: message(blocks), turn: evidence.turn({}), live: false } },
      attachTo: document.body,
      global: {
        plugins: [fakeRouter([])],
        provide: { ...evidence.provide, [assistantWalkthroughKey as symbol]: walkthrough },
      },
    });
    await flushPromises();
    const trigger = document.querySelector(
      '[data-test="assistant-walkthrough-step-c2"] button[aria-expanded]',
    );
    expect(document.activeElement).toBe(trigger);
    expect(trigger?.classList.contains("ring-2")).toBe(true);
  });

  it("shows a query step's text, rows and the Open in Logs the trail offers", async () => {
    const { wrapper, host, sid } = mountPane(blocks);
    await open(wrapper, "c2");
    const card = wrapper.get('[data-test="assistant-walkthrough-card-c2"]');
    expect(card.text()).toContain("Results · 4 rows");
    expect(card.text()).toContain("checkout");
    const link = wrapper.get('[data-test="assistant-walkthrough-open-c2"]');
    expect(link.text()).toBe("Open in Logs");
    await link.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ kind: "open_in_explorer", explorer: "logs" }),
    );
  });

  it("shows an object step's fields and opens the alert it read", async () => {
    const { wrapper } = mountPane(blocks);
    await open(wrapper, "c3");
    const fields = wrapper.get('[data-test="assistant-walkthrough-fields-c3"]');
    expect(fields.findAll("dt").map((dt) => dt.text())).toEqual([
      "Name",
      "Stream Name",
      "x_custom",
    ]);
    const link = wrapper.get('[data-test="assistant-walkthrough-open-c3"]');
    expect(link.text()).toBe("Open alert");
    expect(link.attributes("href")).toContain("/alerts/a1");
  });

  it("offers no open link where the turn cannot open targets", async () => {
    const { wrapper } = mountPane(blocks, { openable: false });
    await open(wrapper, "c1");
    expect(wrapper.find('[data-test="assistant-walkthrough-show-all-c1"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-walkthrough-open-c1"]').exists()).toBe(false);
  });

  it("says how many steps the owner hid, with no rows", () => {
    const { wrapper } = mountPane(blocks, { hiddenByOwner: true });
    expect(wrapper.get('[data-test="assistant-walkthrough-hidden"]').text()).toBe(
      "4 steps hidden by the owner",
    );
    expect(wrapper.find('[data-test^="assistant-walkthrough-step-"]').exists()).toBe(false);
  });

  it("folds a run of identical steps into one row and says what each other step found", () => {
    const listed = (callId: string, items: Record<string, string>[]): ContentBlock => ({
      type: "tool_call",
      tool: "StreamList",
      call_id: callId,
      stepState: "done",
      summary: { count: items.length } as never,
      result: { items, columns: ["stream_type", "name"] },
    });
    const one = [{ name: "default", stream_type: "logs" }];
    const { wrapper } = mountPane([
      listed("l1", one),
      listed("l2", one),
      listed("l3", one),
      listed("l4", [{ name: "k8s_events", stream_type: "logs" }]),
    ]);
    const rows = wrapper.findAll('[data-test^="assistant-walkthrough-step-"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].get('[data-test="assistant-walkthrough-repeated"]').text()).toBe("×3");
    expect(rows[0].get('[data-test="assistant-walkthrough-detail"]').text()).toBe(
      "1 stream · default",
    );
    expect(rows[1].get('[data-test="assistant-walkthrough-detail"]').text()).toBe(
      "1 stream · k8s_events",
    );
    const headers = rows[0]
      .findAll("[data-step-header]")
      .map((el) => el.attributes("data-step-header"));
    expect(headers).toEqual(["l1", "l2", "l3"]);
  });

  it("numbers a folded run by the rows it stands for, so the next row follows on", () => {
    const listed = (callId: string): ContentBlock => ({
      type: "tool_call",
      tool: "StreamList",
      call_id: callId,
      stepState: "done",
      result: { items: [{ name: "default" }], columns: ["name"] },
    });
    const { wrapper } = mountPane([listed("l1"), listed("l2"), blocks[1], blocks[2]]);
    const numbers = wrapper
      .findAll('[data-test="assistant-walkthrough-number"]')
      .map((cell) => cell.text());
    expect(numbers).toEqual(["1–2", "3", "4"]);
  });

  it("reads schema reads as one row, as the trail does, and counts its rows as the trail line does", () => {
    const schema = (callId: string, stream: string): ContentBlock => ({
      type: "tool_call",
      tool: "StreamSchema",
      call_id: callId,
      stepState: "done",
      context: { stream_name: stream },
      result: { fields: [["name", stream]] },
    });
    const { wrapper } = mountPane([
      blocks[0],
      schema("s1", "default"),
      schema("s2", "k8s"),
      blocks[1],
    ]);
    const rows = wrapper.findAll('[data-test^="assistant-walkthrough-step-"]');
    expect(rows.map((row) => row.get('[data-test="assistant-walkthrough-number"]').text())).toEqual(
      ["1", "2", "3"],
    );
    expect(rows[1].text()).toContain("Read schema for default, k8s");
    expect(rows[1].find('[data-step-header="s2"]').exists()).toBe(true);
    expect(rows[1].find("button[aria-expanded]").exists()).toBe(false);
    expect(rows[1].find('[data-test="assistant-walkthrough-repeated"]').exists()).toBe(false);
  });

  it("names the zone once in its header and leaves a step's window out when it is the same", () => {
    const other = {
      ...blocks[1],
      call_id: "c9",
      callArgs: { ...blocks[1].callArgs, start_time: (FROM - 3_600_000) * 1000 },
    } as ContentBlock;
    const { wrapper } = mountPane([blocks[1], other]);
    expect(wrapper.get('[data-test="assistant-walkthrough-window"]').text()).toBe(
      "Evaluated 07:00–08:15 UTC",
    );
    const details = wrapper
      .findAll('[data-test="assistant-walkthrough-detail"]')
      .map((detail) => detail.text());
    expect(details).toEqual(["08:00–08:15 · 4 rows", "4 rows"]);
    const single = mountPane([blocks[1]]).wrapper;
    expect(single.get('[data-test="assistant-walkthrough-detail"]').text()).toBe("4 rows");
    expect(single.text().match(/UTC/g)).toHaveLength(1);
  });

  it("says an answer that ran no step has none, instead of an empty pane", () => {
    const { wrapper } = mountPane([]);
    expect(wrapper.get('[data-test="assistant-walkthrough-empty"]').text()).toBe(
      "No steps for this answer",
    );
    expect(wrapper.find("ol").exists()).toBe(false);
  });

  it("shows one or two records as labels and values, name first, sizes in units", async () => {
    const { wrapper } = mountPane([
      {
        type: "tool_call",
        tool: "StreamList",
        call_id: "s1",
        stepState: "done",
        result: {
          items: [
            { "stats.storage_size": "789646.414185524", name: "default", stream_type: "logs" },
          ],
          columns: ["stats.storage_size", "name", "stream_type"],
        },
      },
    ]);
    await open(wrapper, "s1");
    const list = wrapper.get('[data-test="assistant-walkthrough-rows-s1"]');
    expect(list.find("table").exists()).toBe(false);
    expect(list.findAll("dt").map((dt) => dt.text())).toEqual([
      "Name",
      "Ingested Data",
      "Stream Type",
    ]);
    expect(list.findAll("dd").map((dd) => dd.text())).toEqual(["default", "771.14 GB", "logs"]);
  });

  it("closes from its header", async () => {
    const { wrapper } = mountPane(blocks);
    await wrapper.get('[data-test="assistant-walkthrough-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
