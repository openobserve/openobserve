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
const executeQueryOnce = vi.fn();
const cancelAll = vi.fn();
const routerReplace = vi.fn();
const routerPush = vi.fn();
const getStream = vi.fn();
let streams = ["llm"];
let agentList: { name: string; source_stream: string; env?: string }[] = [];
let routeQuery: Record<string, string> = {};

// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, executeQueryOnce, cancelAll }),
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
  default: { listAgents: async () => ({ agents: agentList }) },
}));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "o" }, timezone: "UTC" } }),
}));
// The saved AI scope is stamped with the app store's org; vuex is mocked here, so the store is too.
vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "o" } } },
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: routeQuery }),
  useRouter: () => ({ push: routerPush, replace: routerReplace }),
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
    props: ["isLoading"],
    emits: ["refresh", "date-change", "cancel"],
    template: `<div :data-loading="isLoading"><button data-test="shell-refresh" @click="$emit('refresh')" />
      <button data-test="shell-cancel" @click="$emit('cancel')" /><slot /></div>`,
  },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: [
      "data",
      "columns",
      "emptyMessage",
      "totalCountExact",
      "sortBy",
      "sortOrder",
      "persistColumns",
      "tableId",
    ],
    template: `<div><div data-test="table-toolbar"><slot name="toolbar" /></div><span v-if="!data.length" data-test="empty-message">{{ emptyMessage }}</span>
      <div v-for="row in data" :key="row.user_id" :data-test="'row-' + row.user_id">
        <span :data-test="'tenant-' + row.user_id"><slot name="cell-tenant" :row="row" /></span>
        <span :data-test="'sessions-' + row.user_id"><slot name="cell-sessions" :row="row" /></span>
        <span :data-test="'seen-' + row.user_id"><slot name="cell-last_seen" :row="row" /></span></div></div>`,
  },
}));

vi.mock("@/lib/core/EmptyState/OEmptyState.vue", () => ({
  default: {
    name: "OEmptyState",
    props: ["title", "description", "size"],
    template: `<p>{{ title }}</p>`,
  },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import type * as I18n from "@/types/i18n";
import UsersPage from "./UsersPage.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import { USERS_LIMIT } from "@/plugins/traces/llmAttribution";
import { COL } from "@/lib/core/Table/OTable.types";

interface UserRow {
  user_id: string;
  tenant?: string;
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
  executeQueryOnce.mockImplementation(async () => users);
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
// The search reloads after its 300 ms debounce.
async function typeSearch(w: VueWrapper, value: string) {
  w.findComponent(OSearchInput).vm.$emit("update:modelValue", value);
  await new Promise((resolve) => setTimeout(resolve, 350));
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  streams = ["llm"];
  agentList = [];
  routeQuery = {};
  localStorage.clear();
  getStream.mockResolvedValue(LLM_SCHEMA);
});

describe("AI Users page: Cancel", () => {
  it("stops the users query, keeps the rows on screen and drops its late answer", async () => {
    respond(true, [user("kept")]);
    const wrapper = await mountPage();
    const late = Promise.withResolvers<unknown[]>();
    executeQueryOnce.mockImplementation(() => late.promise);

    await wrapper.find('[data-test="shell-refresh"]').trigger("click");
    await flushPromises();
    expect(wrapper.attributes("data-loading")).toBe("true");
    const signal: AbortSignal = executeQueryOnce.mock.lastCall![4];

    await wrapper.find('[data-test="shell-cancel"]').trigger("click");
    expect(signal.aborted).toBe(true);
    expect(cancelAll).toHaveBeenCalledTimes(1);
    expect(wrapper.attributes("data-loading")).toBe("false");

    late.resolve([user("late")]);
    await flushPromises();
    expect(row(wrapper, "kept").exists()).toBe(true);
    expect(row(wrapper, "late").exists()).toBe(false);
  });

  it("cancels its requests when the page is left", async () => {
    respond(true, [user("u1")]);
    const wrapper = await mountPage();
    wrapper.unmount();
    expect(cancelAll).toHaveBeenCalledTimes(1);
  });
});

describe("AI Users page: a stream with no LLM spans in the window", () => {
  it("names the stream instead of listing users, and skips the users query", async () => {
    respond(false, [user("http-user")]);
    const wrapper = await mountPage();

    expect(noSpans(wrapper).text()).toBe("llmAttribution.users.noLlmSpans:llm");
    // A page-level empty state draws at Logs' page size.
    expect(noSpans(wrapper).findComponent({ name: "OEmptyState" }).props("size")).toBe("hero");
    expect(row(wrapper, "http-user").exists()).toBe(false);
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it("lists the users when the window holds LLM spans", async () => {
    respond(true, [user("u1")]);
    const wrapper = await mountPage();

    expect(row(wrapper, "u1").exists()).toBe(true);
    expect(noSpans(wrapper).exists()).toBe(false);
  });

  it("opens sorted by cost, highest first, so the Cost header shows the order", async () => {
    respond(true, [user("u1")]);
    const table = (await mountPage()).findComponent({ name: "OTable" });
    expect(table.props("sortBy")).toBe("cost");
    expect(table.props("sortOrder")).toBe("desc");
  });

  it("shows last seen in the short AI event-time format, in the org time zone", async () => {
    respond(true, [{ ...user("u1"), last_seen: Date.UTC(2026, 11, 11, 14, 0, 8) * 1000 }]);
    const wrapper = await mountPage();
    expect(wrapper.find('[data-test="seen-u1"]').text()).toBe("Dec 11, 14:00");
  });

  it("opens the user's sessions from the session count, with no separate action column", async () => {
    respond(true, [{ ...user("u1"), sessions: 3 }]);
    const wrapper = await mountPage();
    const count = wrapper.find('[data-test="ai-users-sessions-u1"]');
    expect(count.text()).toBe("3");
    await count.trigger("click");
    expect(routerPush).toHaveBeenLastCalledWith(expect.objectContaining({ name: "aiSessions" }));
    const ids = (
      wrapper.findComponent({ name: "OTable" }).props("columns") as { id: string }[]
    ).map((c) => c.id);
    expect(ids).not.toContain("actions");
  });

  it("fits every column at 1024 without scrolling: only the user column flexes", async () => {
    respond(true, [user("u1")]);
    const columns = (await mountPage()).findComponent({ name: "OTable" }).props("columns") as {
      id: string;
      size: number;
      minSize?: number;
      meta?: { flex?: boolean };
    }[];
    const fixed = columns.filter((c) => !c.meta?.flex).reduce((a, c) => a + c.size, 0);
    const flexMin = columns.filter((c) => c.meta?.flex).reduce((a, c) => a + (c.minSize ?? 0), 0);
    // The table container is 672px wide in a 1024px window.
    expect(fixed + flexMin).toBeLessThanOrEqual(672);
    expect(columns.find((c) => c.id === "last_seen")?.size).toBe(COL.eventTime);
  });

  it("shows a dash for a user without a tenant", async () => {
    respond(true, [user("u1"), { ...user("u2"), tenant: "acme" }]);
    const wrapper = await mountPage();
    expect(wrapper.find('[data-test="tenant-u1"]').text()).toBe("—");
    expect(wrapper.find('[data-test="tenant-u2"]').text()).toBe("acme");
  });

  it("counts the users as a lower bound when the query's limit cut the list", async () => {
    const exact = (w: VueWrapper) => w.findComponent({ name: "OTable" }).props("totalCountExact");
    respond(true, [user("u1")]);
    expect(exact(await mountPage())).toBe(true);

    respond(
      true,
      Array.from({ length: USERS_LIMIT }, (_, i) => user(`u${i}`)),
    );
    expect(exact(await mountPage())).toBe(false);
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
    executeQuery.mockImplementation(async (sql: string) =>
      sql.includes('"a"') ? late.promise : [{ found: 1 }],
    );
    executeQueryOnce.mockImplementation(async () => [user("u1")]);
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

    await typeSearch(wrapper, "u");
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

describe("AI Users page: search", () => {
  it("shares the filter row with the scope selects and the column picker", async () => {
    respond(true, [user("u1")]);
    const wrapper = await mountPage();
    const table = wrapper.findComponent({ name: "OTable" });
    const bar = wrapper.findComponent({ name: "AiScopeBar" });
    expect(bar.find('[data-test="ai-users-search"]').exists()).toBe(true);
    expect(bar.findComponent({ name: "OTableColumnToggle" }).exists()).toBe(true);
    expect(table.find('[data-test="table-toolbar"]').element.children.length).toBe(0);
    expect(table.props("tableId")).toBe("ai-users");
    const hideable = (table.props("columns") as { id: string; hideable?: boolean }[])
      .filter((c) => c.hideable)
      .map((c) => c.id);
    expect(hideable).not.toContain("user_id");
    expect(hideable).toContain("cost");
  });

  it("asks for the users whose id matches the term, literally, and keeps it in the URL", async () => {
    respond(true, [user("ada_1")]);
    const wrapper = await mountPage();
    executeQueryOnce.mockClear();

    await typeSearch(wrapper, " Ada_1 ");
    expect(executeQueryOnce).toHaveBeenCalledTimes(1);
    expect(executeQueryOnce.mock.calls[0][0]).toContain("LOWER(user_id) LIKE '%ada\\_1%'");
    expect(routerReplace).toHaveBeenLastCalledWith({
      query: expect.objectContaining({ q: "Ada_1" }),
    });
    expect(row(wrapper, "ada_1").exists()).toBe(true);
  });

  it("runs one users query for a burst of keystrokes", async () => {
    respond(true, [user("u1")]);
    const wrapper = await mountPage();
    executeQueryOnce.mockClear();

    wrapper.findComponent(OSearchInput).vm.$emit("update:modelValue", "a");
    wrapper.findComponent(OSearchInput).vm.$emit("update:modelValue", "ad");
    await typeSearch(wrapper, "ada");
    expect(executeQueryOnce).toHaveBeenCalledTimes(1);
    expect(executeQueryOnce.mock.calls[0][0]).toContain("'%ada%'");
  });
});

describe("AI Users page: env filter", () => {
  const ENV_SQL = "gen_ai_agent_env = 'prod'";
  const lastUsersSql = () => String(executeQueryOnce.mock.lastCall?.[0] ?? "");

  it("keeps the env in the URL and hands it to Sessions with the stream", async () => {
    agentList = [{ name: "a", source_stream: "llm", env: "prod" }];
    routeQuery = { stream: "llm", env: "prod" };
    respond(true, [user("u1")]);
    const wrapper = await mountPage();

    expect(lastUsersSql()).toContain(ENV_SQL);
    expect(routerReplace).not.toHaveBeenCalled();
    await wrapper.find('[data-test="ai-users-sessions-u1"]').trigger("click");
    expect(routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ type: "stream", stream: "llm" }),
      }),
    );
    expect(JSON.parse(localStorage.getItem("aiObservability_scope") ?? "{}")).toMatchObject({
      stream: "llm",
      agent: "",
      env: "prod",
    });
  });

  it("passes the env with the agent when an agent scopes the list", async () => {
    agentList = [{ name: "a", source_stream: "llm", env: "prod" }];
    routeQuery = { stream: "llm", agent: "a", env: "prod" };
    respond(true, [user("u1")]);
    const wrapper = await mountPage();

    await wrapper.find('[data-test="ai-users-sessions-u1"]').trigger("click");
    expect(routerPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ type: "agent", agent: "a", env: "prod" }),
      }),
    );
  });

  // Before, the env stayed in the SQL of a stream with no env picker to clear it.
  it("drops the env when the new stream's agents never report it", async () => {
    streams = ["llm", "other"];
    agentList = [{ name: "a", source_stream: "llm", env: "prod" }];
    routeQuery = { stream: "llm", env: "prod" };
    respond(true, [user("u1")]);
    const wrapper = await mountPage();
    expect(lastUsersSql()).toContain(ENV_SQL);

    await pick(wrapper, 0, "other");
    expect(lastUsersSql()).toContain('"other"');
    expect(lastUsersSql()).not.toContain("gen_ai_agent_env");
    expect(routerReplace.mock.lastCall?.[0].query).not.toHaveProperty("env");
  });
});
