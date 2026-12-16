// @vitest-environment jsdom
import { defineComponent, h } from "vue";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import { onlineEvalKeys } from "@/services/online-evals.service.querykeys";
import type { QualityScoresParams } from "@/services/online-evals.service";

// An absolute range in the URL, so the window only moves when the test says so.
const { START, END, DAY, mocks, route, replace } = await vi.hoisted(async () => {
  const { reactive } = await import("vue");
  const START = 1_791_100_000_000_000;
  return {
    START,
    END: START + 3_600_000_000,
    DAY: 86_400_000_000,
    mocks: {
      list: vi.fn(),
      scores: vi.fn(),
      timeline: vi.fn(),
      listAgents: vi.fn(),
      jobsList: vi.fn(),
    },
    route: reactive({ name: "aiEvaluations", query: {} as Record<string, string> }),
    replace: vi.fn(() => Promise.resolve()),
  };
});

// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("@/services/online-evals.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  const empty = () => Promise.resolve([]);
  return {
    ...actual,
    default: {
      ...actual.default,
      providers: { ...actual.default.providers, list: empty },
      scoreConfigs: { ...actual.default.scoreConfigs, list: empty },
      scorers: { ...actual.default.scorers, list: empty },
      jobs: { ...actual.default.jobs, list: (...args: unknown[]) => mocks.jobsList(...args) },
      quality: { list: mocks.list, scores: mocks.scores, timeline: mocks.timeline },
    },
  };
});

vi.mock("@/services/gen-ai-agent-mapping.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, default: { ...actual.default, listAgents: mocks.listAgents } };
});

vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({
    push: vi.fn(() => Promise.resolve()),
    replace,
    back: vi.fn(),
    resolve: () => ({ href: "/" }),
  }),
}));

import OnlineEvals from "./OnlineEvals.vue";
import { useAiDateRange } from "@/enterprise/composables/useAiDateRange";
import { rememberScope, storedScope } from "@/enterprise/composables/useAgentScope";

const PickerStub = defineComponent({
  name: "DateTime",
  inheritAttrs: false,
  props: {
    defaultType: { type: String, default: "" },
    defaultRelativeTime: { type: String, default: "" },
  },
  emits: ["on:date-change"],
  setup(props) {
    return () =>
      h("div", {
        "data-test": "picker-stub",
        "data-type": props.defaultType,
        "data-period": props.defaultRelativeTime,
      });
  },
});

const SHARED_DEFAULT = {
  valueType: "relative" as const,
  startTime: null,
  endTime: null,
  relativeTimePeriod: "15m",
};

// Lets the test page the score list the way the real table's pager does.
const ScoresTableStub = defineComponent({
  name: "OTable",
  inheritAttrs: false,
  emits: ["update:current-page"],
  setup(_, { emit }) {
    return () =>
      h("button", { "data-test": "next-page", onClick: () => emit("update:current-page", 2) });
  },
});

const PaneStub = defineComponent({
  name: "QualityScorePane",
  props: ["score"],
  setup(props) {
    return () => h("div", { "data-test": "pane-stub" }, props.score?.id ?? "");
  },
});

const scoreRow = (id: string) => ({
  id,
  timestamp: 1,
  refTimestamp: 1,
  sourceType: "llm_judge",
  targetScope: "trace",
  targetId: id,
  spanId: null,
  traceId: id,
  sessionId: null,
  sourceStream: "default",
  sourceStreamType: "traces",
  value: "low",
  unhealthy: false,
  reasoning: null,
  evaluatorTraceId: null,
  taskId: null,
  inputPreview: null,
  outputPreview: null,
  inputSpanId: null,
  outputSpanId: null,
});

const PAGE = {
  average: null,
  distribution: [
    { key: "low", count: 10, unhealthy: 0 },
    { key: "medium", count: 15, unhealthy: 15 },
  ],
  total: 25,
};

const scoreCalls = () => mocks.scores.mock.calls.map((call) => call[2] as QualityScoresParams);

function mountPage() {
  return mount(OnlineEvals, {
    props: { hideTabBar: true },
    global: {
      plugins: [store],
      stubs: {
        DateTime: PickerStub,
        AiLastRefreshed: true,
        OTable: ScoresTableStub,
        QualityDistributionChart: true,
        QualityScorePane: PaneStub,
        QualityConfigsTable: true,
        ScorerFormPage: true,
        JobFormPage: true,
        ImportScoreConfig: true,
        ImportScorer: true,
        ScoreConfigList: true,
        ScorerList: true,
        EvalJobList: true,
        ScorerTypeDialog: true,
        ScoreConfigDialog: true,
        ScoreConfigDetail: true,
        ScorerDetail: true,
        EvalJobDetail: true,
        ScoreConfigLibrary: true,
        ScorerLibrary: true,
        ConfirmDialog: true,
        ODrawer: true,
      },
    },
  });
}

/** Opens the toxicity detail on page 2, so page 1 stays in the cache as an earlier view. */
async function openOnSecondPage() {
  const wrapper = mountPage();
  await flushPromises();
  await wrapper.find('[data-test="next-page"]').trigger("click");
  await flushPromises();
  expect(scoreCalls().map((params) => params.from)).toEqual([0, 10]);
  // The trend takes no page, so paging leaves it alone.
  expect(mocks.timeline).toHaveBeenCalledTimes(1);
  for (const mock of Object.values(mocks)) mock.mockClear();
  return wrapper;
}

const cachedPage = (from: number) =>
  queryClient
    .getQueryCache()
    .findAll({ queryKey: onlineEvalKeys.quality("default") })
    .filter((query) => query.queryKey[4] === "scores" && (query.queryKey[6] as any).from === from);

// Mounted pages read the shared reactive route, so each test unmounts its own.
enableAutoUnmount(afterEach);

function resetMocks() {
  useAiDateRange().state.value = { ...SHARED_DEFAULT };
  replace.mockClear();
  mocks.list.mockReset().mockResolvedValue([]);
  mocks.listAgents.mockReset().mockResolvedValue({ agents: [] });
  mocks.jobsList.mockReset().mockResolvedValue([]);
  mocks.timeline.mockReset().mockResolvedValue({ timeline: [] });
  mocks.scores.mockReset().mockImplementation((_org, _id, params) =>
    Promise.resolve({
      ...PAGE,
      list: [scoreRow(`s${params.from}`), scoreRow(`s${params.from + 1}`)],
      from: params.from,
      size: params.size,
    }),
  );
}

const listWindow = () => {
  const params = mocks.list.mock.calls.at(-1)?.[1];
  return params ? params.end_time - params.start_time : null;
};

describe("OnlineEvals Quality range", () => {
  beforeEach(() => {
    route.query = { tab: "quality" };
    resetMocks();
  });

  it("opens Quality on the range shared by every AI page", async () => {
    useAiDateRange().state.value = { ...SHARED_DEFAULT, relativeTimePeriod: "24h" };
    const wrapper = mountPage();
    await flushPromises();
    const pickerStub = wrapper.find('[data-test="picker-stub"]');
    expect(pickerStub.attributes("data-type")).toBe("relative");
    expect(pickerStub.attributes("data-period")).toBe("24h");
    expect(listWindow()).toBe(DAY);
  });

  it("keeps a chosen range in the URL and shares it with the other AI pages", async () => {
    const wrapper = mountPage();
    await flushPromises();
    wrapper.findComponent(PickerStub).vm.$emit("on:date-change", {
      valueType: "relative",
      relativeTimePeriod: "7d",
      startTime: START,
      endTime: START + 7 * DAY,
    });
    await flushPromises();
    expect(listWindow()).toBe(7 * DAY);
    expect(replace).toHaveBeenLastCalledWith({
      query: expect.objectContaining({ tab: "quality", period: "7d" }),
    });
    expect(useAiDateRange().state.value).toMatchObject({
      valueType: "relative",
      relativeTimePeriod: "7d",
    });
  });

  it("keeps Past 24 hours in the URL, so a link reopens on it rather than the shared range", async () => {
    const wrapper = mountPage();
    await flushPromises();
    wrapper.findComponent(PickerStub).vm.$emit("on:date-change", {
      valueType: "relative",
      relativeTimePeriod: "24h",
      startTime: START,
      endTime: START + DAY,
    });
    await flushPromises();
    expect(replace).toHaveBeenLastCalledWith({
      query: expect.objectContaining({ tab: "quality", period: "24h" }),
    });
  });

  it("ignores the picker replaying the range it already shows", async () => {
    const wrapper = mountPage();
    await flushPromises();
    const calls = mocks.list.mock.calls.length;
    wrapper.findComponent(PickerStub).vm.$emit("on:date-change", {
      valueType: "relative",
      relativeTimePeriod: "15m",
      startTime: START,
      endTime: END,
    });
    await flushPromises();
    expect(mocks.list.mock.calls.length).toBe(calls);
  });

  it("reopens at the range in the URL after a reload", async () => {
    route.query = { tab: "quality", period: "7d" };
    const relative = mountPage();
    await flushPromises();
    expect(relative.find('[data-test="picker-stub"]').attributes("data-period")).toBe("7d");
    expect(listWindow()).toBe(7 * DAY);

    route.query = { tab: "quality", from: String(START), to: String(END) };
    const absolute = mountPage();
    await flushPromises();
    expect(absolute.find('[data-test="picker-stub"]').attributes("data-type")).toBe("absolute");
    expect(mocks.list).toHaveBeenLastCalledWith(
      "default",
      expect.objectContaining({ start_time: START, end_time: END }),
      expect.any(AbortSignal),
    );
  });
});

describe("OnlineEvals Quality detail header", () => {
  beforeEach(() => {
    route.query = { tab: "quality", config: "tox", from: String(START), to: String(END) };
    resetMocks();
  });

  it("uses one header, the detail header, with the range, Refresh and the agent filters kept", async () => {
    const wrapper = mountPage();
    await flushPromises();
    const headers = wrapper.findAll("header");
    expect(headers).toHaveLength(1);
    expect(headers[0].find('[data-test="quality-detail-back"]').exists()).toBe(true);
    expect(headers[0].find('[data-test="quality-detail-edit-config"]').exists()).toBe(true);
    expect(headers[0].find('[data-test="picker-stub"]').exists()).toBe(true);
    expect(headers[0].find('[data-test="quality-refresh-btn"]').exists()).toBe(true);
    expect(
      wrapper.find('[data-test="quality-scope-bar"] [data-test="quality-agent-selector"]').exists(),
    ).toBe(true);
  });
});

describe("OnlineEvals Quality round trip through a link", () => {
  beforeEach(() => {
    route.query = { tab: "quality", config: "tox", from: String(START), to: String(END) };
    resetMocks();
  });

  it("writes the page and score with replace, then reopens them from the cache after Back", async () => {
    const wrapper = await openOnSecondPage();
    expect(replace).toHaveBeenLastCalledWith({
      name: "aiEvaluations",
      query: expect.objectContaining({ config: "tox", page: "2", score: "s10" }),
    });
    wrapper.unmount();

    // Back from the trace: the page remounts from the URL it left with.
    route.query = { ...route.query, page: "2", score: "s11" };
    const restored = mountPage();
    await flushPromises();
    expect(restored.find('[data-test="pane-stub"]').text()).toBe("s11");
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.scores).not.toHaveBeenCalled();
    expect(mocks.timeline).not.toHaveBeenCalled();
    expect(mocks.listAgents).not.toHaveBeenCalled();
  });
});

describe("OnlineEvals Quality Refresh", () => {
  beforeEach(() => {
    route.query = { tab: "quality", config: "tox", from: String(START), to: String(END) };
    resetMocks();
  });
  afterEach(() => vi.useRealTimers());

  it("fetches each read once, keeps the scores page, and marks earlier views stale", async () => {
    const wrapper = await openOnSecondPage();
    await wrapper.find('[data-test="quality-refresh-btn"]').trigger("click");
    await flushPromises();

    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.listAgents).toHaveBeenCalledTimes(1);
    expect(mocks.timeline).toHaveBeenCalledTimes(1);
    expect(scoreCalls()).toEqual([expect.objectContaining({ from: 10, start_time: START })]);
    expect(cachedPage(0).every((query) => query.state.isInvalidated)).toBe(true);
    expect(cachedPage(10).every((query) => !query.state.isInvalidated)).toBe(true);
  });

  it("forces the score pane's cached spans too, like the other reads on the view", async () => {
    const wrapper = await openOnSecondPage();
    // Loaded before the Refresh, so the "not fetched by this Refresh" rule applies.
    const updatedAt = Date.now() - 1000;
    const spansKey = onlineEvalKeys.qualitySpans("default", "default", ["span-1"]);
    queryClient.setQueryData(spansKey, [], { updatedAt });
    const otherOrg = onlineEvalKeys.qualitySpans("other", "default", ["span-1"]);
    queryClient.setQueryData(otherOrg, [], { updatedAt });
    await wrapper.find('[data-test="quality-refresh-btn"]').trigger("click");
    await flushPromises();
    expect(queryClient.getQueryState(spansKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherOrg)?.isInvalidated).toBe(false);
  });

  it("keeps the shown scores when a Refresh is cancelled after only the hidden stream changed", async () => {
    const wrapper = await openOnSecondPage();
    // The stream only seeds the one-click dialog; no Quality read is scoped by it.
    wrapper.findComponent({ name: "AiScopeBar" }).vm.$emit("update:active-stream", "other");
    mocks.list.mockReturnValue(new Promise(() => {}));
    const button = () => wrapper.find('[data-test="quality-refresh-btn"]');
    await button().trigger("click");
    await flushPromises();
    expect(button().text()).toContain("Cancel");

    await button().trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="quality-cancelled"]').exists()).toBe(false);
  });

  it("keeps the stream the other pages chose, not the busiest agent's", async () => {
    rememberScope({ stream: "chosen", agent: "", env: "", version: "" });
    mocks.listAgents.mockResolvedValue({
      agents: [
        { name: "bot", source_stream: "busiest", source_stream_type: "traces", last_seen: 9 },
      ],
    });
    try {
      const wrapper = mountPage();
      await flushPromises();
      expect(wrapper.findComponent({ name: "AiScopeBar" }).props("activeStream")).toBe("chosen");
      expect(storedScope()?.stream).toBe("chosen");
    } finally {
      localStorage.clear();
    }
  });

  it("fetches each read once when the Refresh moves the window into a new minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(END / 1000);
    route.query = { tab: "quality", config: "tox", period: "1h" };
    const wrapper = await openOnSecondPage();
    vi.setSystemTime((END + 120_000_000) / 1000);
    await wrapper.find('[data-test="quality-refresh-btn"]').trigger("click");
    await flushPromises();

    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.list).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ start_time: START + 120_000_000 }),
      expect.any(AbortSignal),
    );
    expect(scoreCalls()).toEqual([
      expect.objectContaining({ from: 10, start_time: START + 120_000_000 }),
    ]);
    // The reads of the old window stay in the cache, marked stale.
    const oldWindow = cachedPage(10).filter(
      (query) => (query.queryKey[6] as any).start_time < START + 60_000_000,
    );
    expect(oldWindow.length).toBe(1);
    expect(oldWindow[0].state.isInvalidated).toBe(true);
  });
});

describe("OnlineEvals list Cancel", () => {
  beforeEach(() => {
    route.query = { tab: "jobs" };
    resetMocks();
    queryClient.removeQueries({ queryKey: onlineEvalKeys.all("default") });
  });

  const jobList = (wrapper: ReturnType<typeof mountPage>) =>
    wrapper.findComponent({ name: "EvalJobList" });

  it("shows a cancelled first load as cancelled, not as an org with no jobs", async () => {
    mocks.jobsList.mockReturnValue(new Promise(() => {}));
    const wrapper = mountPage();
    await flushPromises();
    expect(jobList(wrapper).props("cancelled")).toBe(false);

    jobList(wrapper).vm.$emit("cancel");
    await flushPromises();
    expect(jobList(wrapper).props("cancelled")).toBe(true);
    expect(jobList(wrapper).props("loading")).toBe(false);

    mocks.jobsList.mockResolvedValue([{ id: "j1", name: "job" }]);
    jobList(wrapper).vm.$emit("refresh");
    await flushPromises();
    expect(jobList(wrapper).props("cancelled")).toBe(false);
    expect(jobList(wrapper).props("rows")).toHaveLength(1);
  });

  it("keeps the rows of a loaded list when its Refresh is cancelled", async () => {
    mocks.jobsList.mockResolvedValue([{ id: "j1", name: "job" }]);
    const wrapper = mountPage();
    await flushPromises();
    expect(jobList(wrapper).props("rows")).toHaveLength(1);

    mocks.jobsList.mockReturnValue(new Promise(() => {}));
    jobList(wrapper).vm.$emit("refresh");
    await flushPromises();
    jobList(wrapper).vm.$emit("cancel");
    await flushPromises();
    expect(jobList(wrapper).props("cancelled")).toBe(false);
    expect(jobList(wrapper).props("rows")).toHaveLength(1);
  });
});
