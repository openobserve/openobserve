// Copyright 2026 OpenObserve Inc.

import { mount } from "@vue/test-utils";
import { ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Prompt, PromptVersion } from "@/services/llm-prompts.service";

const queryMocks = vi.hoisted(() => ({
  executeQuery: vi.fn().mockResolvedValue([]),
  executeQueryOnce: vi.fn().mockResolvedValue([]),
  cancelAll: vi.fn(),
}));

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => queryMocks,
}));

const list = vi.hoisted(() => vi.fn());
vi.mock("@/services/llm-experiments.service", () => ({ default: { list } }));

import { usePromptAnalytics } from "./usePromptAnalytics";

describe("usePromptAnalytics", () => {
  afterEach(() => {
    queryMocks.executeQuery.mockReset().mockResolvedValue([]);
    queryMocks.executeQueryOnce.mockReset().mockResolvedValue([]);
    queryMocks.cancelAll.mockReset();
    list.mockReset();
  });

  it("queries trace streams that do not contain error_type", async () => {
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    const analytics = usePromptAnalytics(prompt, version, ref("default"), ref("24h"), ref(true));

    await vi.waitFor(() => expect(queryMocks.executeQuery).toHaveBeenCalledTimes(3));
    const sql = queryMocks.executeQuery.mock.calls.map(([query]) => query).join("\n");

    expect(sql).not.toContain("error_type");
    expect(sql).toContain("span_status = 'ERROR'");
    expect(analytics.error.value).toBeNull();
  });

  // A stream with its own `model` column binds `GROUP BY model` to that column and fails planning.
  it("groups the label and model breakdown by expression, not by alias", async () => {
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    usePromptAnalytics(prompt, version, ref("default"), ref("24h"), ref(true));

    await vi.waitFor(() => expect(queryMocks.executeQuery).toHaveBeenCalledTimes(3));
    const breakdown = String(
      queryMocks.executeQuery.mock.calls.find(([query]) => String(query).includes("GROUP BY"))?.[0],
    );
    expect(breakdown).toContain(
      "GROUP BY COALESCE(gen_ai_prompt_label, ''), COALESCE(gen_ai_response_model, gen_ai_request_model, '')",
    );
    expect(breakdown).not.toMatch(/GROUP BY[^\n]*\b(label|model)\s*(,|$)/m);
  });

  it("does not search streams that are not LLM streams", async () => {
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    const isLlmStream = ref(false);
    usePromptAnalytics(prompt, version, ref("default"), ref("24h"), isLlmStream);

    await Promise.resolve();
    expect(queryMocks.executeQuery).not.toHaveBeenCalled();

    isLlmStream.value = true;
    await vi.waitFor(() => expect(queryMocks.executeQuery).toHaveBeenCalledTimes(3));
  });

  it("converts microsecond trace durations to milliseconds", async () => {
    queryMocks.executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("GROUP BY")) return [];
      if (sql.includes("COUNT(*) AS calls")) return [{ calls: 1, errors: 0 }];
      return [
        {
          span_id: "span-1",
          trace_id: "trace-1",
          _timestamp: 1790160215949866,
          duration: 9_255_898,
          span_status: "OK",
        },
      ];
    });
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    const analytics = usePromptAnalytics(prompt, version, ref("default"), ref("24h"), ref(true));

    await vi.waitFor(() => expect(analytics.recent.value).toHaveLength(1));
    const sql = queryMocks.executeQuery.mock.calls.map(([query]) => query).join("\n");
    expect(sql).toContain("TRY_CAST(duration AS DOUBLE) / 1000.0");
    expect(analytics.recent.value[0].latencyMs).toBe(9255.898);
  });

  it("Cancel stops the traffic read and a late answer never lands", async () => {
    let answer: (rows: Record<string, unknown>[]) => void = () => {};
    queryMocks.executeQuery.mockImplementation(async (sql: string) =>
      sql.includes("COUNT(*) AS calls,\n") && !sql.includes("GROUP BY")
        ? new Promise((resolve) => (answer = resolve))
        : [],
    );
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    const analytics = usePromptAnalytics(prompt, version, ref("default"), ref("24h"), ref(true));
    await vi.waitFor(() => expect(analytics.loading.value).toBe(true));

    analytics.cancel();
    expect(queryMocks.cancelAll).toHaveBeenCalled();
    expect(analytics.loading.value).toBe(false);

    answer([{ calls: 7, errors: 0 }]);
    await new Promise((resolve) => setTimeout(resolve));
    expect(analytics.kpis.value.calls).toBe(0);
    expect(analytics.loading.value).toBe(false);
  });

  it("drops an LLM stream's read that lands after switching to a stream that is not one", async () => {
    let answer: (rows: Record<string, unknown>[]) => void = () => {};
    queryMocks.executeQuery.mockImplementation(async (sql: string) =>
      sql.includes("COUNT(*) AS calls,\n") && !sql.includes("GROUP BY")
        ? new Promise((resolve) => (answer = resolve))
        : [],
    );
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    const isLlmStream = ref(true);
    const analytics = usePromptAnalytics(prompt, version, ref("default"), ref("24h"), isLlmStream);
    await vi.waitFor(() => expect(analytics.loading.value).toBe(true));

    isLlmStream.value = false;
    await vi.waitFor(() => expect(analytics.loading.value).toBe(false));
    answer([{ calls: 7, errors: 0 }]);
    await new Promise((resolve) => setTimeout(resolve));

    expect(analytics.kpis.value.calls).toBe(0);
    expect(analytics.lastRunAt.value).toBeNull();
  });

  it("stamps the run once its traffic lands", async () => {
    const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
    const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
    const analytics = usePromptAnalytics(prompt, version, ref("default"), ref("24h"), ref(true));

    await vi.waitFor(() => expect(analytics.lastRunAt.value).not.toBeNull());
  });

  describe("experiment evidence", () => {
    const experiment = (id: string) => ({ id, task: { type: "inline_prompt" } });

    it("keeps the newest version's evidence when an older read answers last", async () => {
      const pending: Array<(rows: unknown[]) => void> = [];
      list.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
      const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
      const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
      const analytics = usePromptAnalytics(prompt, version, ref(""), ref("24h"), ref(true));

      const older = analytics.loadExperimentEvidence("acme");
      const newer = analytics.loadExperimentEvidence("acme");
      expect(list.mock.calls[0][1].signal.aborted).toBe(true);
      pending[2]([experiment("new")]);
      pending[3]([experiment("new"), experiment("match")]);
      await newer;
      pending[0]([experiment("old")]);
      pending[1]([]);
      await older;

      expect(analytics.evidence.value.map((row) => [row.experiment.id, row.kind])).toEqual([
        ["new", "managed"],
        ["match", "content_match"],
      ]);
    });

    it("stays quiet when a superseded read is aborted, and reports a real failure", async () => {
      const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
      const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
      const analytics = usePromptAnalytics(prompt, version, ref(""), ref("24h"), ref(true));
      list.mockImplementation(
        (_org: string, options: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            options.signal.addEventListener("abort", () => reject(new Error("canceled"))),
          ),
      );
      const superseded = analytics.loadExperimentEvidence("acme");
      list.mockRejectedValue(new Error("down"));

      await expect(analytics.loadExperimentEvidence("acme")).rejects.toThrow("down");
      await expect(superseded).resolves.toBeUndefined();
    });

    it("aborts the evidence read when the panel is left", async () => {
      list.mockReturnValue(new Promise(() => {}));
      const prompt = ref({ name: "qa_prompt", entityId: "prompt-1" } as Prompt);
      const version = ref({ version: 2, contentHash: "hash" } as PromptVersion);
      const panel = mount({
        setup() {
          const analytics = usePromptAnalytics(prompt, version, ref(""), ref("24h"), ref(true));
          void analytics.loadExperimentEvidence("acme");
          return () => null;
        },
      });
      const signal = list.mock.calls.at(-1)?.[1].signal as AbortSignal;
      expect(signal.aborted).toBe(false);

      panel.unmount();
      expect(signal.aborted).toBe(true);
    });
  });
});
