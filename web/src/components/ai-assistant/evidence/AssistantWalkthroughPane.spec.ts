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
import { raw } from "@/types/i18n";

import { fakeEvidence } from "../__tests__/fakeEvidence";
import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantWalkthroughPane from "./AssistantWalkthroughPane.vue";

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

const message = (list: ContentBlock[]): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: list,
});

const blank = { render: () => null };

describe("AssistantWalkthroughPane", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountPane = (list: ContentBlock[], turn: Record<string, unknown> = {}) => {
    const evidence = fakeEvidence();
    const wrapper = mount(AssistantWalkthroughPane, {
      props: { entry: { message: message(list), turn: evidence.turn(turn), live: false } },
      attachTo: document.body,
      global: {
        plugins: [
          fakeRouter([
            { path: "/streams", name: "logstreams", component: blank },
            { path: "/alerts", name: "alertList", component: blank },
            { path: "/alerts/:alert_id", name: "alertDetail", component: blank },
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

  it("shows a list step's first rows and a Show all that opens the list page", async () => {
    const { wrapper, host, sid } = mountPane(blocks);
    await open(wrapper, "c1");
    const card = wrapper.get('[data-test="assistant-walkthrough-card-c1"]');
    expect(card.text()).toContain("42 streams");
    expect(card.findAll("tbody tr")).toHaveLength(10);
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
    expect(fields.text()).toContain("stream_name");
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

  it("closes from its header", async () => {
    const { wrapper } = mountPane(blocks);
    await wrapper.get('[data-test="assistant-walkthrough-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
