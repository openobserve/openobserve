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

// Behavior tests for the experiment create form. At least one test drives the
// REAL <OForm> so an unwired `:schema` (which would let an empty form "save")
// is caught rather than assumed.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import ExperimentForm from "./ExperimentForm.vue";
import { MAX_TRIAL_COUNT } from "./ExperimentForm.schema";
import llmExperimentsService from "@/services/llm-experiments.service";
import llmDatasetsService, { type LlmDatasetItem } from "@/services/llm-datasets.service";
import llmPromptsService, {
  type Prompt,
  type ResolvedPrompt,
} from "@/services/llm-prompts.service";
import remoteTasksService from "@/services/remote-tasks.service";
import onlineEvalsService from "@/services/online-evals.service";
import i18n from "@/locales";

const push = vi.fn();

const { routeQuery } = vi.hoisted(() => ({ routeQuery: {} as Record<string, string> }));

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: routeQuery }),
  useRouter: () => ({ push }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));

vi.mock("@/services/llm-experiments.service", () => ({
  default: { create: vi.fn(), preview: vi.fn(), get: vi.fn(), clone: vi.fn() },
}));
vi.mock("@/services/llm-datasets.service", async () => ({
  // The real helpers (commonInputFields, page-size ceiling) stay; only I/O is stubbed.
  ...(await vi.importActual<typeof import("@/services/llm-datasets.service")>(
    "@/services/llm-datasets.service",
  )),
  default: { list: vi.fn(), listItems: vi.fn() },
}));
vi.mock("@/services/online-evals.service", () => ({
  default: {
    scorers: { list: vi.fn() },
    providers: { list: vi.fn(), testConfig: vi.fn().mockResolvedValue("ok") },
  },
}));
vi.mock("@/services/llm-prompts.service", () => ({
  default: { list: vi.fn(), resolve: vi.fn() },
}));
vi.mock("@/services/remote-tasks.service", () => ({
  default: { list: vi.fn() },
}));

const store = createStore({
  state: { theme: "light", selectedOrganization: { identifier: "test-org" } },
});

const dataset = {
  id: "ds-1",
  name: "RAG regression set",
  description: null,
  // 128 single-item writes and one batch: the row counter and the shown
  // version differ, and only the row counter is a valid pin.
  globalVersion: 12,
  writeVersion: 4,
  itemCount: 128,
  tags: [],
  sources: { trace: 0, annotation: 0, manual: 0 },
};

const scorer = {
  id: "sc-1",
  entityId: "sc-1",
  name: "answer_correctness_judge",
  version: 2,
  scorerType: "llm_judge",
  template: "",
  referenceBased: true,
};

const provider = {
  id: "pe-1",
  name: "Production OpenAI",
  providerType: "openai",
  resolvedEndpoint: "https://api.openai.com/v1/chat/completions",
  availableModels: ["gpt-4o"],
};

const previewResult = {
  datasetId: "ds-1",
  datasetVersion: 12,
  rowCount: 128,
  trialCount: 1,
  slotCount: 128,
  pinnedScorers: [{ id: "sc-1", version: 2 }],
  applicability: {
    fullySkippedRowCount: 10,
    partiallySkippedRowCount: 0,
    fullySkippedSlotCount: 10,
    partiallySkippedSlotCount: 0,
    eligibleTaskSlotCount: 118,
    scorerApplicability: [],
  },
  sampleSlots: [],
};

const emptyItemPage = { items: [], total: 0, from: 0, size: 0, hasMore: false };

function oform(w: any) {
  return w.findComponent({ name: "OForm" }).vm as any;
}
function setField(w: any, name: string, value: unknown) {
  oform(w).form.setFieldValue(name, value);
}
async function submit(w: any) {
  await oform(w).form.handleSubmit();
  await flushPromises();
}

async function createWrapper() {
  const w = mount(ExperimentForm, { global: { plugins: [store, i18n] } });
  await flushPromises();
  return w;
}

/** A form filled just enough to be valid. */
function fillValid(w: any) {
  setField(w, "name", "prompt v4 probe");
  setField(w, "datasetId", "ds-1");
  setField(w, "providerId", "pe-1");
  setField(w, "userPrompt", "{{ input }}");
  setField(w, "scorerIds", ["sc-1"]);
}

describe("ExperimentForm", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(routeQuery)) delete routeQuery[key];
    (llmDatasetsService.list as any).mockResolvedValue([dataset]);
    vi.mocked(llmDatasetsService.listItems).mockResolvedValue(emptyItemPage);
    (onlineEvalsService.scorers.list as any).mockResolvedValue([scorer]);
    (onlineEvalsService.providers.list as any).mockResolvedValue([provider]);
    (llmExperimentsService.preview as any).mockResolvedValue(previewResult);
    vi.mocked(llmPromptsService.list).mockResolvedValue([]);
    vi.mocked(remoteTasksService.list).mockResolvedValue([]);
    (llmExperimentsService.create as any).mockResolvedValue({
      experiment: { id: "exp-1" },
      preview: previewResult,
      created: true,
    });
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it("does not create an experiment when the form is empty", async () => {
    wrapper = await createWrapper();
    await submit(wrapper);
    expect(oform(wrapper).form.state.isValid).toBe(false);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();
  });

  it("requires a dataset", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "datasetId", "");
    await submit(wrapper);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();
  });

  it("requires at least one scorer", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "scorerIds", []);
    await submit(wrapper);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();
  });

  it("requires a provider and a user prompt", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "providerId", "");
    await submit(wrapper);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();

    setField(wrapper, "providerId", "pe-1");
    setField(wrapper, "userPrompt", "   ");
    await submit(wrapper);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();
  });

  it("sends the payload with explicit keys, a numeric trial count and the pinned dataset version", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "trialCount", 3);
    setField(wrapper, "systemPrompt", "Answer from context only.");
    await submit(wrapper);

    expect(llmExperimentsService.create).toHaveBeenCalledTimes(1);
    const [org, payload] = (llmExperimentsService.create as any).mock.calls[0];
    expect(org).toBe("test-org");
    expect(payload.name).toBe("prompt v4 probe");
    expect(payload.datasetId).toBe("ds-1");
    expect(payload.datasetVersion).toBe(12);
    expect(typeof payload.trialCount).toBe("number");
    expect(payload.trialCount).toBe(3);
    expect(payload.task.type).toBe("inline_prompt");
    expect(payload.task.params).toEqual({ temperature: 0 });
    expect(payload.task.messages).toEqual([
      { role: "system", content: "Answer from context only." },
      { role: "user", content: "{{ input }}" },
    ]);
    // No schema-only keys leak into the request body.
    expect(payload).not.toHaveProperty("temperature");
    expect(payload).not.toHaveProperty("sources");
    expect(payload).not.toHaveProperty("userPrompt");
  });

  it("pins the dataset's row version but shows its write version", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    await flushPromises();

    const meta = wrapper.find('[data-test="ai-experiment-form-dataset-meta"]').text();
    expect(meta).toContain("v4");
    expect(meta).not.toContain("v12");

    await submit(wrapper);
    const [, payload] = vi.mocked(llmExperimentsService.create).mock.calls[0];
    expect(payload.datasetVersion).toBe(12);
  });

  it("omits the system message when it is blank", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    await submit(wrapper);
    const [, payload] = (llmExperimentsService.create as any).mock.calls[0];
    expect(payload.task.params).toEqual({ temperature: 0 });
    expect(payload.task.messages).toEqual([{ role: "user", content: "{{ input }}" }]);
  });

  it("sends a source filter only when sources are chosen", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    await submit(wrapper);
    expect((llmExperimentsService.create as any).mock.calls[0][1].datasetFilter).toBeNull();

    setField(wrapper, "sources", ["annotation"]);
    await submit(wrapper);
    expect((llmExperimentsService.create as any).mock.calls[1][1].datasetFilter).toEqual({
      sources: ["annotation"],
    });
  });

  it("routes to the new experiment after creating it", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    await submit(wrapper);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "aiExperiments",
        query: expect.objectContaining({ selected: "exp-1" }),
      }),
    );
  });

  // The actions live outside the scrolling columns (as in ScorerFormPage and
  // JobFormPage), so they stay on screen however long the form gets.
  it("keeps the actions outside the scrolling columns", async () => {
    wrapper = await createWrapper();
    const save = wrapper.find('[data-test="ai-experiment-form-submit-btn"]');
    const scrollingColumn = wrapper.find(".overflow-auto");
    expect(save.exists()).toBe(true);
    expect(scrollingColumn.element.contains(save.element)).toBe(false);
  });

  it("keeps Save enabled on an invalid form", async () => {
    wrapper = await createWrapper();
    await submit(wrapper);
    const save = wrapper.find('[data-test="ai-experiment-form-submit-btn"]');
    expect(save.exists()).toBe(true);
    expect(save.attributes("disabled")).toBeUndefined();
  });

  // Name and description are labelled fields inside Identity, not inline-edits
  // in the page header — same shape as the New LLM Judge Scorer form.
  it("puts name, description and the dataset in one Identity section", async () => {
    wrapper = await createWrapper();
    const identity = wrapper.find('[data-test="ai-experiment-form-identity-section"]');
    expect(identity.exists()).toBe(true);

    for (const field of ["name-input", "description-input", "dataset-select"]) {
      const el = wrapper.find(`[data-test="ai-experiment-form-${field}"]`);
      expect(el.exists()).toBe(true);
      expect(identity.element.contains(el.element)).toBe(true);
    }

    // The heading is static text; the name is not the page title.
    const title = wrapper.find('[data-test="ai-experiment-form-title"]');
    expect(title.exists()).toBe(true);
    expect(
      title.element.contains(wrapper.find('[data-test="ai-experiment-form-name-input"]').element),
    ).toBe(false);
  });

  // Task and Scorers are both required, so neither may sit behind a tab where
  // an untouched required field only surfaces as a validation error.
  it("shows the task and scorer sections at the same time", async () => {
    wrapper = await createWrapper();
    expect(wrapper.find('[data-test="ai-experiment-form-task-section"]').isVisible()).toBe(true);
    expect(wrapper.find('[data-test="ai-experiment-form-scorers-section"]').isVisible()).toBe(true);
  });

  // Inline prompt is the only task the backend accepts (validate_task_config
  // rejects remote and sdk), so the form must not offer a choice.
  it("offers no task-type picker", async () => {
    wrapper = await createWrapper();
    const section = wrapper.find('[data-test="ai-experiment-form-task-section"]');
    expect(section.findAll("[role='radio']").length).toBe(0);
    expect(section.text()).not.toContain("SDK");
    expect(wrapper.find('[data-test="ai-experiment-form-sdk-snippet"]').exists()).toBe(false);
  });

  // The backend accepts 1..MAX_TRIAL_COUNT, so the field must not be restricted
  // to a fixed list.
  it("accepts any trial count the backend allows", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "trialCount", MAX_TRIAL_COUNT);
    await submit(wrapper);
    expect((llmExperimentsService.create as any).mock.calls[0][1].trialCount).toBe(MAX_TRIAL_COUNT);
  });

  // The server rejects anything above its own ceiling, so the form must not send
  // it and then surface the refusal as a failed create.
  it("rejects a trial count outside the server's range", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "trialCount", MAX_TRIAL_COUNT + 1);
    await submit(wrapper);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();

    setField(wrapper, "trialCount", 0);
    await submit(wrapper);
    expect(llmExperimentsService.create).not.toHaveBeenCalled();
  });

  it("sends the chosen temperature in task.params", async () => {
    wrapper = await createWrapper();
    fillValid(wrapper);
    setField(wrapper, "temperature", 0.7);
    await submit(wrapper);
    const [, payload] = (llmExperimentsService.create as any).mock.calls[0];
    expect(payload.task.params).toEqual({ temperature: 0.7 });
    expect(typeof payload.task.params.temperature).toBe("number");
  });

  it("warns that trials are identical at temperature 0", async () => {
    wrapper = await createWrapper();
    setField(wrapper, "trialCount", 3);
    await flushPromises();
    expect(wrapper.find('[data-test="ai-experiment-form-task-section"]').text()).toContain(
      "At temperature 0 every trial returns the same answer",
    );
  });

  it("shows the resolved provider endpoint once a provider is chosen", async () => {
    wrapper = await createWrapper();
    expect(wrapper.find('[data-test="ai-experiment-form-provider-summary"]').exists()).toBe(false);
    setField(wrapper, "providerId", "pe-1");
    await flushPromises();
    const summary = wrapper.find('[data-test="ai-experiment-form-provider-summary"]');
    expect(summary.exists()).toBe(true);
    expect(summary.text()).toContain("https://api.openai.com/v1/chat/completions");
  });

  it("re-fetches the provider list from the refresh button", async () => {
    wrapper = await createWrapper();
    (onlineEvalsService.providers.list as any).mockClear();
    await wrapper.find('[data-test="ai-experiment-form-provider-refresh-btn"]').trigger("click");
    await flushPromises();
    expect(onlineEvalsService.providers.list).toHaveBeenCalledWith("test-org");
  });

  it("waits for a complete task before previewing, instead of reporting a failure", async () => {
    wrapper = await createWrapper();
    setField(wrapper, "datasetId", "ds-1");
    await flushPromises();
    expect(llmExperimentsService.preview).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="ai-experiment-form-preview"]').text()).toContain(
      "Finish the task section",
    );
  });

  describe("cost confirmation", () => {
    const costEstimate = {
      estimatedCost: 42.5,
      taskCostEstimated: true,
      incomplete: false,
      warningThreshold: 10,
      confirmationRequired: true,
    };
    const overThreshold = {
      response: {
        status: 412,
        data: {
          code: 412,
          message:
            "the estimated scoring cost of 42.50 USD is above the 10.00 USD warning threshold",
        },
      },
    };

    function costDialog(w: any) {
      return w
        .findAllComponents({ name: "ConfirmDialog" })
        .find((d: any) => d.props("title") === "Run this costly experiment?");
    }

    // The server prices the task from every message (characters / 4) times the
    // task model's price, so these edits must refresh the estimate.
    it.each([
      ["userPrompt", "Summarise this much longer prompt: {{ input }}"],
      ["systemPrompt", "Answer from context only."],
      ["model", "gpt-4o-mini"],
    ])("re-requests the preview when %s changes", async (field, value) => {
      const settle = () => new Promise((resolve) => setTimeout(resolve, 600)); // past the typing debounce
      wrapper = await createWrapper();
      fillValid(wrapper);
      await settle();
      await flushPromises();
      expect(llmExperimentsService.preview).toHaveBeenCalled();
      (llmExperimentsService.preview as any).mockClear();

      setField(wrapper, field, value);
      await settle();
      await flushPromises();
      expect(llmExperimentsService.preview).toHaveBeenCalled();
    });

    it("shows the estimate in the preview panel", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({
        ...previewResult,
        costEstimate: { ...costEstimate, incomplete: true, taskCostEstimated: false },
      });
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      const text = wrapper.find('[data-test="ai-experiment-form-cost-estimate"]').text();
      expect(text).toContain("$42.50");
      expect(text).toContain("order of magnitude");
      // A Remote/SDK task is incomplete by design; that is "scoring cost only",
      // not a missing price.
      expect(text).not.toContain("lower bound");
      expect(text).toContain("scoring cost only");
    });

    it("calls the estimate a lower bound only when a model has no price", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({
        ...previewResult,
        costEstimate: { ...costEstimate, incomplete: true, hasUnpricedModel: true },
      });
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      const text = wrapper.find('[data-test="ai-experiment-form-cost-estimate"]').text();
      expect(text).toContain("lower bound, some models have no price");
    });

    it("says when the cost could not be estimated", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({
        ...previewResult,
        costEstimate: { ...costEstimate, estimatedCost: null, confirmationRequired: false },
      });
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      expect(wrapper.find('[data-test="ai-experiment-form-cost-estimate"]').text()).toContain(
        "could not be estimated",
      );
    });

    it("does not qualify a missing cost as scoring cost only", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({
        ...previewResult,
        costEstimate: { ...costEstimate, estimatedCost: null, taskCostEstimated: false },
      });
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      const text = wrapper.find('[data-test="ai-experiment-form-cost-estimate"]').text();
      expect(text).toContain("Cost could not be estimated");
      expect(text).not.toContain("scoring cost only");
    });

    it("asks before creating when the preview requires confirmation", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({ ...previewResult, costEstimate });
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      await submit(wrapper);
      expect(llmExperimentsService.create).not.toHaveBeenCalled();
      expect(costDialog(wrapper).props("modelValue")).toBe(true);
      expect(costDialog(wrapper).props("message")).toContain("$42.50");
      expect(costDialog(wrapper).props("message")).toContain("$10.00");
    });

    it("opens the dialog on a 412 and resends the same payload with confirmCostEstimate on confirm", async () => {
      (llmExperimentsService.create as any).mockRejectedValueOnce(overThreshold);
      wrapper = await createWrapper();
      fillValid(wrapper);
      await submit(wrapper);

      expect(llmExperimentsService.create).toHaveBeenCalledTimes(1);
      const dialog = costDialog(wrapper);
      expect(dialog.props("modelValue")).toBe(true);
      // No estimate on the preview: the app's own words, never the API text.
      expect(dialog.props("message")).toBe(
        "This experiment is estimated to cost more than the warning threshold. Create and run it anyway?",
      );

      dialog.vm.$emit("update:ok");
      await flushPromises();

      expect(llmExperimentsService.create).toHaveBeenCalledTimes(2);
      const [first, retry] = (llmExperimentsService.create as any).mock.calls.map((c: any) => c[1]);
      expect(retry).toEqual({ ...first, confirmCostEstimate: true });
      expect(push).toHaveBeenCalled();
    });

    it("refreshes the preview on a 412, so the dialog shows the server's cost", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({
        ...previewResult,
        costEstimate: { ...costEstimate, estimatedCost: 0.22, confirmationRequired: false },
      });
      (llmExperimentsService.create as any).mockRejectedValueOnce(overThreshold);
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      // The server now prices the run above the threshold.
      (llmExperimentsService.preview as any).mockResolvedValue({ ...previewResult, costEstimate });
      await submit(wrapper);

      const message = String(costDialog(wrapper).props("message"));
      expect(message).toContain("$42.50");
      expect(message).not.toContain("$0.22");
    });

    it("does not send a judge removed while the next preview is loading", async () => {
      const pinned = (ids: string[]) => ids.map((id) => ({ id, version: 1 }));
      (llmExperimentsService.preview as any).mockResolvedValue({
        ...previewResult,
        pinnedScorers: pinned(["sc-1", "sc-2"]),
        costEstimate,
      });
      wrapper = await createWrapper();
      fillValid(wrapper);
      setField(wrapper, "scorerIds", ["sc-1", "sc-2"]);
      await flushPromises();

      // The preview for the edit below never lands; a fresh one does.
      (llmExperimentsService.preview as any)
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue({ ...previewResult, pinnedScorers: pinned(["sc-1"]), costEstimate });
      setField(wrapper, "scorerIds", ["sc-1"]);
      await submit(wrapper);
      costDialog(wrapper).vm.$emit("update:ok");
      await flushPromises();

      const sent = (llmExperimentsService.create as any).mock.calls[0][1];
      expect(sent.scorers.map((s: any) => s.id)).toEqual(["sc-1"]);
    });

    it("explains the cost even when the 412 has no message", async () => {
      (llmExperimentsService.create as any).mockRejectedValueOnce({
        response: { status: 412, data: {} },
      });
      wrapper = await createWrapper();
      fillValid(wrapper);
      await submit(wrapper);

      const message = String(costDialog(wrapper).props("message"));
      expect(message).toContain("warning threshold");
      expect(message).not.toContain("confirmCostEstimate");
    });

    it("stays busy until the confirmed create ends, and sends it once", async () => {
      (llmExperimentsService.preview as any).mockResolvedValue({ ...previewResult, costEstimate });
      (llmExperimentsService.create as any).mockReturnValue(new Promise(() => {}));
      wrapper = await createWrapper();
      fillValid(wrapper);
      await flushPromises();
      await submit(wrapper);
      costDialog(wrapper).vm.$emit("update:ok");
      await flushPromises();

      const submitBtn = wrapper
        .findAllComponents({ name: "OButton" })
        .find((b: any) => b.attributes("data-test") === "ai-experiment-form-submit-btn");
      expect(submitBtn.props("loading")).toBe(true);

      await submit(wrapper); // a second click while the first create is pending
      if (costDialog(wrapper).props("modelValue")) costDialog(wrapper).vm.$emit("update:ok");
      await flushPromises();
      expect(llmExperimentsService.create).toHaveBeenCalledTimes(1);
    });

    it("does not resend on cancel and keeps the form", async () => {
      (llmExperimentsService.create as any).mockRejectedValueOnce(overThreshold);
      wrapper = await createWrapper();
      fillValid(wrapper);
      await submit(wrapper);

      const dialog = costDialog(wrapper);
      dialog.vm.$emit("update:modelValue", false);
      dialog.vm.$emit("update:cancel");
      await flushPromises();

      expect(dialog.props("modelValue")).toBe(false);
      expect(llmExperimentsService.create).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
      expect(oform(wrapper).form.state.values.name).toBe("prompt v4 probe");
    });
  });

  // The backend rejects a variable any row lacks, so only shared fields are chips.
  it("offers the dataset's shared input fields as chips, but never expected_output", async () => {
    vi.mocked(llmDatasetsService.listItems).mockResolvedValue({
      ...emptyItemPage,
      items: [
        { rawInput: { question: "a", context: "b" }, source: "manual" },
        { rawInput: { question: "c" }, source: "manual" },
      ] as unknown as LlmDatasetItem[],
    });
    wrapper = await createWrapper();
    setField(wrapper, "datasetId", "ds-1");
    await flushPromises();

    expect(llmDatasetsService.listItems).toHaveBeenCalledWith("test-org", "ds-1", { size: 100 });
    expect(wrapper.find('[data-test="ai-experiment-form-variable-context"]').exists()).toBe(false);
    setField(wrapper, "userPrompt", "Q:");
    await wrapper.get('[data-test="ai-experiment-form-variable-question"]').trigger("click");
    expect(oform(wrapper).form.state.values.userPrompt).toBe("Q:\n{{ question }}");

    const expectedOutput = wrapper.get('[data-test="ai-experiment-form-variable-expected_output"]');
    expect(expectedOutput.element.tagName).toBe("SPAN");
    await expectedOutput.trigger("click");
    expect(oform(wrapper).form.state.values.userPrompt).toBe("Q:\n{{ question }}");
    expect(wrapper.find('[data-test="ai-experiment-form-expected-leak-warning"]').exists()).toBe(
      false,
    );
  });

  it("derives chips from the rows of the selected sources only", async () => {
    vi.mocked(llmDatasetsService.listItems).mockResolvedValue({
      ...emptyItemPage,
      items: [
        { rawInput: { question: "a", context: "b" }, source: "trace" },
        { rawInput: { question: "c" }, source: "manual" },
      ] as unknown as LlmDatasetItem[],
    });
    wrapper = await createWrapper();
    setField(wrapper, "datasetId", "ds-1");
    await flushPromises();
    expect(wrapper.find('[data-test="ai-experiment-form-variable-context"]').exists()).toBe(false);

    setField(wrapper, "sources", ["trace"]);
    await flushPromises();
    expect(wrapper.find('[data-test="ai-experiment-form-variable-context"]').exists()).toBe(true);
  });

  it("opens on the prompt and version named in the URL, resolved to that version", async () => {
    routeQuery.prompt = "prompt-1";
    routeQuery.prompt_version = "3";
    const prompt = {
      entityId: "prompt-1",
      name: "support-answer",
      status: "active",
      latestVersion: 4,
    } as Prompt;
    vi.mocked(llmPromptsService.list).mockResolvedValue([prompt]);
    vi.mocked(llmPromptsService.resolve).mockResolvedValue({
      prompt,
      version: { version: 3, config: { model: "gpt-4o", params: { temperature: 0.2 } } },
      label: null,
    } as ResolvedPrompt);

    wrapper = await createWrapper();
    const values = oform(wrapper).form.state.values;

    expect(llmPromptsService.resolve).toHaveBeenCalledWith("test-org", {
      name: "support-answer",
      version: 3,
    });
    expect(values.taskType).toBe("prompt_ref");
    expect(values.promptId).toBe("prompt-1");
    expect(values.promptVersion).toBe("3");
    expect(values.model).toBe("gpt-4o");
  });

  it("warns when the user prompt references expected_output", async () => {
    wrapper = await createWrapper();
    setField(wrapper, "userPrompt", "Compare to {{ expected_output }}");
    await flushPromises();
    expect(wrapper.find('[data-test="ai-experiment-form-expected-leak-warning"]').exists()).toBe(
      true,
    );
  });

  it("warns when the system prompt references expected_output", async () => {
    wrapper = await createWrapper();
    setField(wrapper, "systemPrompt", "Grade against {{ expected_output }}");
    await flushPromises();
    expect(wrapper.find('[data-test="ai-experiment-form-expected-leak-warning"]').exists()).toBe(
      true,
    );
  });
});

// Cloning opens this same form seeded from the source run, so a copy can be
// edited before it costs an execution.
describe("ExperimentForm — clone", () => {
  const source = {
    id: "exp-source",
    name: "prompt v3 probe",
    description: "the run we are iterating on",
    datasetId: "ds-1",
    // Deliberately BEHIND the dataset's head (12): the clone must stay on it.
    datasetVersion: 9,
    datasetFilter: { sources: ["trace"] },
    task: {
      type: "inline_prompt",
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: "Summarise {{ input }}" },
      ],
      providerId: "pe-1",
      model: "gpt-4o",
      params: { temperature: 0.7 },
    },
    scorers: [{ id: "sc-1", version: 2 }],
    trialCount: 3,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    routeQuery.clone_of = "exp-source";
    (llmDatasetsService.list as any).mockResolvedValue([dataset]);
    vi.mocked(llmDatasetsService.listItems).mockResolvedValue(emptyItemPage);
    (onlineEvalsService.scorers.list as any).mockResolvedValue([scorer]);
    (onlineEvalsService.providers.list as any).mockResolvedValue([provider]);
    (llmExperimentsService.preview as any).mockResolvedValue(previewResult);
    vi.mocked(llmPromptsService.list).mockResolvedValue([]);
    (llmExperimentsService.get as any).mockResolvedValue({ experiment: source });
    vi.mocked(remoteTasksService.list).mockResolvedValue([]);
    (llmExperimentsService.clone as any).mockResolvedValue({ id: "exp-copy" });
  });

  // `sampleSize` is validated server-side as 1..20, so 0 — the honest way to say
  // "definition only" — comes back 400 and the form never seeds.
  it("asks for a sample size the server accepts", async () => {
    const wrapper = await createWrapper();
    expect(llmExperimentsService.get).toHaveBeenCalledWith("test-org", "exp-source", 1);
    wrapper.unmount();
  });

  it("seeds every field from the source and names the copy", async () => {
    const wrapper = await createWrapper();
    const values = oform(wrapper).form.state.values;

    expect(values.name).toBe("prompt v3 probe (copy)");
    expect(values.datasetId).toBe("ds-1");
    expect(values.sources).toEqual(["trace"]);
    expect(values.providerId).toBe("pe-1");
    expect(values.model).toBe("gpt-4o");
    expect(values.systemPrompt).toBe("You are terse.");
    expect(values.userPrompt).toBe("Summarise {{ input }}");
    expect(values.temperature).toBe(0.7);
    expect(values.scorerIds).toEqual(["sc-1"]);
    expect(values.trialCount).toBe(3);
    wrapper.unmount();
  });

  // Re-pinning to the dataset head would compare two runs over different rows
  // and report the difference as a result.
  it("clones through the clone endpoint and never re-pins the dataset", async () => {
    const wrapper = await createWrapper();
    await submit(wrapper);

    expect(llmExperimentsService.create).not.toHaveBeenCalled();
    const [org, sourceId, overrides] = (llmExperimentsService.clone as any).mock.calls[0];
    expect(org).toBe("test-org");
    expect(sourceId).toBe("exp-source");
    expect(overrides).not.toHaveProperty("datasetId");
    expect(overrides).not.toHaveProperty("datasetVersion");
    expect(overrides.trialCount).toBe(3);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ selected: "exp-copy" }) }),
    );
    wrapper.unmount();
  });
});
