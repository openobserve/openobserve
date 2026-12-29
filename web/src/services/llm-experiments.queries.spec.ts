// Copyright 2026 OpenObserve Inc.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import experiments from "./llm-experiments.service";
import {
  cancelExperimentMutation,
  experimentsBareListQuery,
  experimentsListQuery,
} from "./llm-experiments.queries";
import { experimentKeys } from "./llm-experiments.querykeys";

vi.mock("./llm-experiments.service", () => ({
  default: {
    list: vi.fn().mockResolvedValue([]),
    cancel: vi.fn().mockResolvedValue({}),
  },
}));

beforeEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
});

describe("experiment list queries", () => {
  // The summary costs the server a search per run, so only the list that renders it may ask.
  it("asks for summaries on the summarized list only, each list cached on its own", async () => {
    await queryClient.fetchQuery(experimentsListQuery("org-a"));
    expect(experiments.list).toHaveBeenLastCalledWith("org-a", {
      includeSummary: true,
      signal: expect.any(AbortSignal),
    });

    await queryClient.fetchQuery(experimentsBareListQuery("org-a"));
    expect(experiments.list).toHaveBeenLastCalledWith("org-a");

    await queryClient.fetchQuery(experimentsListQuery("org-a"));
    await queryClient.fetchQuery(experimentsBareListQuery("org-a"));
    expect(experiments.list).toHaveBeenCalledTimes(2);
  });

  it("drops both lists after a write to a run, in that organization only", async () => {
    await queryClient.fetchQuery(experimentsListQuery("org-a"));
    await queryClient.fetchQuery(experimentsBareListQuery("org-a"));
    await queryClient.fetchQuery(experimentsBareListQuery("org-b"));

    const mutation = queryClient
      .getMutationCache()
      .build(queryClient, cancelExperimentMutation("org-a"));
    await mutation.execute("run-1");

    expect(queryClient.getQueryState(experimentKeys.list("org-a"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(experimentKeys.bareList("org-a"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(experimentKeys.bareList("org-b"))?.isInvalidated).toBe(false);
  });
});
