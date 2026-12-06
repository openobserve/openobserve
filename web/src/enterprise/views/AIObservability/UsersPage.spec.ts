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

const executeQuery = vi.fn();
const getStream = vi.fn();
let streams = ["llm"];

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll: vi.fn() }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream,
    getStreams: async () => ({
      list: streams.map((name) => ({ name, settings: { is_llm_stream: true } })),
    }),
  }),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: { listAgents: async () => ({ agents: [] }) },
}));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "o" }, timezone: "UTC" } }),
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

// Params follow the key, so a test can read which stream a message names.
vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  const t = (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${Object.values(params).join(",")}` : key;
  return { ...actual, useI18nTyped: () => ({ t }) };
});

vi.mock("@/enterprise/composables/useAiDateController", () => ({
  useAiDateController: () => ({
    dateState: { value: { valueType: "relative", relativeTimePeriod: "15m" } },
    timeRange: { value: { startTime: 100, endTime: 200 } },
    applyRelative: vi.fn(),
    onDateChange: vi.fn(),
    DEFAULT_RELATIVE: "15m",
  }),
}));

vi.mock("@/enterprise/components/AIObservability/AiPageShell.vue", () => ({
  default: {
    name: "AiPageShell",
    emits: ["refresh", "date-change"],
    template: `<div><button data-test="shell-refresh" @click="$emit('refresh')" /><slot /></div>`,
  },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "emptyMessage"],
    template: `<div><span v-if="!data.length" data-test="empty-message">{{ emptyMessage }}</span>
      <div v-for="row in data" :key="row.user_id" :data-test="'row-' + row.user_id" /></div>`,
  },
}));

vi.mock("@/lib/core/EmptyState/OEmptyState.vue", () => ({
  default: { name: "OEmptyState", props: ["title", "description"], template: `<p>{{ title }}</p>` },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import type * as I18n from "@/types/i18n";
import UsersPage from "./UsersPage.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";

interface UserRow {
  user_id: string;
  cost: number;
  tokens: number;
  sessions: number;
  last_seen: number;
}

const LLM_SCHEMA = { schema: [{ name: "gen_ai_operation_name" }, { name: "user_id" }] };
const user = (id: string): UserRow => ({
  user_id: id,
  cost: 1,
  tokens: 10,
  sessions: 1,
  last_seen: 1,
});
const isProbe = (sql: string) => sql.includes("AS found");

/** The probe answers whether the window holds LLM spans; the users query answers `users`. */
function respond(spans: boolean, users: UserRow[] = []) {
  executeQuery.mockImplementation(async (sql: string) =>
    isProbe(sql) ? (spans ? [{ found: 1 }] : []) : users,
  );
}

async function mountPage() {
  const wrapper = mount(UsersPage, {
    global: { stubs: { OSelect: true, OSearchInput: true } },
  });
  await flushPromises();
  return wrapper;
}

const noSpans = (w: VueWrapper) => w.find('[data-test="ai-users-no-llm-spans"]');
const row = (w: VueWrapper, id: string) => w.find(`[data-test="row-${id}"]`);
const emptyMessage = (w: VueWrapper) => w.find('[data-test="empty-message"]');
// The filter row holds the stream picker first, then the agent picker.
async function pick(w: VueWrapper, picker: 0 | 1, value: string) {
  w.findAllComponents(OSelect)[picker].vm.$emit("update:modelValue", value);
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  streams = ["llm"];
  getStream.mockResolvedValue(LLM_SCHEMA);
});

describe("AI Users page: a stream with no LLM spans in the window", () => {
  it("names the stream instead of listing users, and skips the users query", async () => {
    respond(false, [user("http-user")]);
    const wrapper = await mountPage();

    expect(noSpans(wrapper).text()).toBe("llmAttribution.users.noLlmSpans:llm");
    expect(row(wrapper, "http-user").exists()).toBe(false);
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it("lists the users when the window holds LLM spans", async () => {
    respond(true, [user("u1")]);
    const wrapper = await mountPage();

    expect(row(wrapper, "u1").exists()).toBe(true);
    expect(noSpans(wrapper).exists()).toBe(false);
  });

  // The probe would fail on the missing column; the schema already answers.
  it("treats a stream without the LLM column the same way, without querying", async () => {
    getStream.mockResolvedValue({ schema: [{ name: "user_id" }] });
    respond(true, [user("u1")]);
    const wrapper = await mountPage();

    expect(noSpans(wrapper).exists()).toBe(true);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("keeps the answer across a filter change and asks again on refresh", async () => {
    respond(false);
    const wrapper = await mountPage();
    respond(true, [user("u1")]);

    await pick(wrapper, 1, "agent-a");
    expect(noSpans(wrapper).exists()).toBe(true);

    await wrapper.find('[data-test="shell-refresh"]').trigger("click");
    await flushPromises();
    expect(row(wrapper, "u1").exists()).toBe(true);
    expect(noSpans(wrapper).exists()).toBe(false);
  });

  it("does not let a slow probe for the previous stream blank the new stream's users", async () => {
    streams = ["a", "b"];
    const late = Promise.withResolvers<unknown[]>();
    executeQuery.mockImplementation(async (sql: string) => {
      if (!isProbe(sql)) return [user("u1")];
      return sql.includes('"a"') ? late.promise : [{ found: 1 }];
    });
    const wrapper = await mountPage();

    await pick(wrapper, 0, "b");
    late.resolve([]);
    await flushPromises();

    expect(row(wrapper, "u1").exists()).toBe(true);
    expect(noSpans(wrapper).exists()).toBe(false);
  });
});

describe("AI Users page: a load that fails", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("asks again on the next filter change after a failed probe", async () => {
    respond(true, [user("u1")]);
    executeQuery.mockRejectedValueOnce(new Error("timeout"));
    const wrapper = await mountPage();
    expect(emptyMessage(wrapper).text()).toBe("llmAttribution.users.loadFailed");

    await pick(wrapper, 1, "agent-a");
    expect(row(wrapper, "u1").exists()).toBe(true);
  });

  it("reports a failed schema read as a failed load, not as a stream without LLM spans", async () => {
    getStream.mockRejectedValue(new Error("no schema"));
    respond(true, [user("u1")]);
    const wrapper = await mountPage();

    expect(emptyMessage(wrapper).text()).toBe("llmAttribution.users.loadFailed");
    expect(noSpans(wrapper).exists()).toBe(false);
  });
});
