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

import { describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { createStore } from "vuex";
import { VueQueryPlugin } from "@tanstack/vue-query";

const mocks = vi.hoisted(() => ({ fetchAiChat: vi.fn() }));

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "org1" } } },
}));
vi.mock("@/composables/useAiChat", () => ({
  default: () => ({
    fetchAiChat: mocks.fetchAiChat,
    getStructuredContext: async () => ({}),
    chatHistoryServer: () => ({ enabled: () => false }),
  }),
}));
vi.mock("@/services/assistant", () => ({
  default: { confirm: vi.fn(async () => ({})), cancelTurn: vi.fn(() => Promise.resolve()) },
}));
vi.mock("@/composables/useChatHistory", () => ({
  useChatHistory: () => ({ adoptServerChat: vi.fn() }),
}));
vi.mock("@/services/alerts", () => ({
  default: {
    evaluate: vi.fn().mockResolvedValue({
      data: { end: 0, is_real_time: false, summary: { checks: 0, errors: 0 }, checks: [] },
    }),
  },
}));

import { useAlertAiDraft, type AlertAiDraft } from "./useAlertAiDraft";
import { queryClient } from "@/composables/query/queryClient";

const sse = (...events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

const turn = (body: object) => {
  const parts = [
    sse({
      type: "confirmation_required",
      tool: "CreateAlert",
      args: { org_id: "org1", request_body: body },
      message: "Create?",
    }),
  ];
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () =>
          parts.length
            ? { done: false, value: new TextEncoder().encode(parts.shift()) }
            : new Promise(() => undefined),
      }),
    },
  };
};

describe("useAlertAiDraft", () => {
  it("reads the wire hold seconds as minutes in the approval summary", async () => {
    mocks.fetchAiChat.mockResolvedValue(
      turn({
        name: "nginx_5xx",
        stream_type: "logs",
        stream_name: "nginx",
        is_real_time: false,
        pending_period_sec: 300,
        query_condition: { type: "sql", sql: 'SELECT COUNT(*) FROM "nginx"' },
        trigger_condition: { period: 10, frequency: 5, threshold: 1, operator: ">=" },
      }),
    );
    let controller!: AlertAiDraft;
    mount(
      defineComponent({
        setup() {
          controller = useAlertAiDraft(() => "f1");
          return () => null;
        },
      }),
      {
        global: {
          plugins: [
            createStore({ state: { selectedOrganization: { identifier: "org1" }, zoConfig: {} } }),
            [VueQueryPlugin, { queryClient }],
          ],
        },
      },
    );
    void controller.ai.start("nginx 5xx");
    await flushPromises();
    const text = JSON.stringify([controller.condition.value, controller.queryReadBack.value]);
    expect(text).not.toContain("5 hours");
    expect(text).toContain("for at least 5 minutes");
  });
});
