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

const listByFolderId = vi.fn();
const createAlert = vi.fn(async () => ({}));
const streamLists: Record<
  string,
  Array<{ name: string; settings: object; stats?: { doc_time_max: number } }>
> = {};

vi.mock("@/services/alerts", () => ({
  default: {
    listByFolderId: (...args: unknown[]) => listByFolderId(...args),
    create_by_alert_id: (...args: unknown[]) => createAlert(...(args as [])),
  },
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn(async (type: string) => ({ list: streamLists[type] ?? [] })),
  }),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: { listAgents: vi.fn(async () => Promise.reject(new Error("no agents"))) },
}));

vi.mock("@/services/alert_destination", () => ({
  default: { list: vi.fn(async () => ({ data: [] })) },
}));

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: vi.fn(async () => [{ folderId: "f1", name: "AI agents" }]),
  createFolderByType: vi.fn(),
}));

let scoreConfigs: unknown[] = [];
vi.mock("@/services/online-evals.service.queries", () => ({
  scoreConfigsQuery: () => ({
    queryKey: ["ai-alert-pack-spec-configs", Math.random()],
    queryFn: async () => scoreConfigs,
  }),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

// Lets a test hold the busiest-stream lookup open; null falls through to the real lookup.
let busiestOverride: Promise<string> | null = null;
vi.mock("@/enterprise/composables/useLlmTraceStreams", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/enterprise/composables/useLlmTraceStreams")>();
  return {
    ...actual,
    busiestAgentStream: (...args: Parameters<typeof actual.busiestAgentStream>) =>
      busiestOverride ?? actual.busiestAgentStream(...args),
  };
});

vi.mock("vuex", () => ({
  useStore: () => ({
    state: { selectedOrganization: { identifier: "o" }, userInfo: { email: "u" }, timezone: "UTC" },
  }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: object) =>
      params && typeof params === "object" ? `${key} ${JSON.stringify(params)}` : key,
  }),
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import AiAlertPackDialog from "./AiAlertPackDialog.vue";
import { toast } from "@/lib/feedback/Toast/useToast";

const ODialogStub = {
  props: ["open", "primaryButtonLabel", "primaryButtonDisabled"],
  emits: ["click:primary"],
  template: `<div><slot /><button data-test="primary" :disabled="primaryButtonDisabled"
    @click="$emit('click:primary')">{{ primaryButtonLabel }}</button></div>`,
};

async function mountDialog() {
  const wrapper = mount(AiAlertPackDialog, {
    props: { open: true, defaultStream: "default" },
    global: { stubs: { ODialog: ODialogStub, OSelect: true } },
  });
  await flushPromises();
  return wrapper;
}

const installed = (...names: string[]) => ({
  data: { list: names.map((name) => ({ name, stream_name: "default" })) },
});
const createdNames = () => createAlert.mock.calls.map((c: any[]) => c[1].name);

beforeEach(() => {
  vi.clearAllMocks();
  createAlert.mockImplementation(async () => ({}));
  streamLists.traces = [{ name: "default", settings: {} }];
  streamLists.logs = [];
  scoreConfigs = [];
  busiestOverride = null;
});

describe("AiAlertPackDialog — alerts already installed", () => {
  it("marks an installed rule and installs only the others", async () => {
    listByFolderId.mockResolvedValue(installed("ai_failure_rate"));
    const wrapper = await mountDialog();

    const row = wrapper.find('[data-test="ai-alert-pack-rule-failure_rate"]');
    expect(row.find('[data-test="ai-alert-pack-rule-installed"]').exists()).toBe(true);
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();

    expect(createdNames()).not.toContain("ai_failure_rate");
    expect(createdNames()).toEqual(
      expect.arrayContaining(["ai_repeated_tool_calls", "ai_hourly_cost"]),
    );
  });

  it("offers nothing to install once every ready rule is there", async () => {
    listByFolderId.mockResolvedValue(
      installed(
        "ai_repeated_tool_calls",
        "ai_repeated_failing_tool_calls",
        "ai_failure_rate",
        "ai_hourly_cost",
      ),
    );
    const wrapper = await mountDialog();
    const button = wrapper.find('[data-test="primary"]');
    expect(button.text()).toBe("aiAlertPack.allInstalled");
    expect(button.attributes("disabled")).toBeDefined();
  });
});

describe("AiAlertPackDialog — default stream", () => {
  it("opens on the customer stream with the newest traffic when the page names none", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.traces = [
      { name: "older", settings: {}, stats: { doc_time_max: 1 } },
      { name: "_evaluator", settings: {}, stats: { doc_time_max: 99 } },
      { name: "newer", settings: {}, stats: { doc_time_max: 9 } },
    ];
    const wrapper = mount(AiAlertPackDialog, {
      props: { open: true },
      global: { stubs: { ODialog: ODialogStub, OSelect: true } },
    });
    await flushPromises();

    expect((wrapper.vm as unknown as { stream: string }).stream).toBe("newer");
  });

  it("keeps a stream the user picks while the default is still being looked up", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.traces = [
      { name: "older", settings: {} },
      { name: "newer", settings: {} },
    ];
    let resolveBusiest: (name: string) => void = () => {};
    busiestOverride = new Promise((resolve) => (resolveBusiest = resolve));
    const wrapper = mount(AiAlertPackDialog, {
      props: { open: true },
      global: { stubs: { ODialog: ODialogStub, OSelect: true } },
    });
    await flushPromises();

    const select = wrapper.findComponent('[data-test="ai-alert-pack-stream"]');
    await select.vm.$emit("update:modelValue", "older");
    resolveBusiest("newer");
    await flushPromises();

    expect((wrapper.vm as unknown as { stream: string }).stream).toBe("older");
  });
});

describe("AiAlertPackDialog — each rule waits for its own stream", () => {
  it("installs the score rules when _llm_scores exists, but not the _evaluator one", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.logs = [{ name: "_llm_scores", settings: {} }];
    const wrapper = await mountDialog();

    const judge = wrapper.find('[data-test="ai-alert-pack-rule-eval_judge_error_rate"]');
    expect(judge.text()).not.toContain("aiAlertPack.runsNow");
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();

    expect(createdNames()).toEqual(
      expect.arrayContaining(["ai_evaluator_lag", "ai_eval_scores_stopped"]),
    );
    expect(createdNames()).not.toContain("ai_eval_judge_error_rate");
  });

  it("installs the judge rule once _evaluator exists", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.traces.push({ name: "_evaluator", settings: {} });
    const wrapper = await mountDialog();
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(createdNames()).toContain("ai_eval_judge_error_rate");
  });

  it("says what each missing stream is: a trace stream, evaluator spans or scores", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.traces = [];
    const wrapper = await mountDialog();
    const badge = (id: string) => wrapper.find(`[data-test="ai-alert-pack-rule-${id}"]`).text();

    expect(badge("repeated_tool_calls")).toContain("aiAlertPack.waits.traceStream");
    expect(badge("cost")).toContain("aiAlertPack.waits.traceStream");
    expect(badge("eval_judge_error_rate")).toContain("aiAlertPack.waits.evaluator");
    expect(badge("evaluator_lag")).toContain("aiAlertPack.waits.scores");
    // No trace stream: guidance instead of a summary of alerts it cannot add.
    expect(wrapper.find('[data-test="ai-alert-pack-no-trace-stream"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-alert-pack-summary"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="primary"]').attributes("disabled")).toBeDefined();
  });
});

describe("AiAlertPackDialog — score drop", () => {
  it("waits for a score config with a healthy rule", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.logs = [{ name: "_llm_scores", settings: {} }];
    scoreConfigs = [{ entity_id: "c1", data_type: "numeric", healthy_threshold: null }];
    const wrapper = await mountDialog();

    expect(wrapper.find('[data-test="ai-alert-pack-rule-score_drop"]').text()).toContain(
      "aiAlertPack.waits.scoreRules",
    );
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(createdNames()).not.toContain("ai_score_drop");
  });

  it("installs a query built from each config's own healthy rule", async () => {
    listByFolderId.mockResolvedValue(installed());
    streamLists.logs = [{ name: "_llm_scores", settings: {} }];
    scoreConfigs = [
      {
        entity_id: "c1",
        data_type: "numeric",
        healthy_threshold: { value: 0.2, direction: "lte" },
      },
    ];
    const wrapper = await mountDialog();
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();

    type AlertBody = { name: string; stream_name: string; query_condition: { sql: string } };
    const bodies = (createAlert.mock.calls as unknown as [unknown, AlertBody][]).map((c) => c[1]);
    const body = bodies.find((b) => b.name === "ai_score_drop");
    expect(body?.stream_name).toBe("_llm_scores");
    expect(body?.query_condition.sql).toContain(
      "WHEN score_config_id = 'c1' THEN CASE WHEN value_numeric IS NULL THEN NULL WHEN value_numeric > 0.2 THEN 1",
    );
  });
});

describe("AiAlertPackDialog — after a partial install", () => {
  it("retries only the rules that failed", async () => {
    listByFolderId.mockResolvedValue(installed());
    createAlert.mockImplementation(async (...args: unknown[]) => {
      const payload = args[1] as { name: string }; // the create payload
      if (payload.name === "ai_hourly_cost") throw new Error("boom");
      return {};
    });
    const wrapper = await mountDialog();
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    const first = createdNames();
    expect(first).toContain("ai_hourly_cost");

    createAlert.mockClear();
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(createdNames()).toEqual(["ai_hourly_cost"]);
    // The toast names the server's reason beside the rule.
    expect(JSON.stringify(vi.mocked(toast).mock.calls[0])).toContain("boom");
    expect(
      wrapper
        .find('[data-test="ai-alert-pack-rule-failure_rate"]')
        .find('[data-test="ai-alert-pack-rule-installed"]')
        .exists(),
    ).toBe(true);
  });
});
