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
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MutationOptions } from "@tanstack/vue-query";
import { queryClient } from "@/composables/query/queryClient";
import llmDatasetsService from "./llm-datasets.service";
import llmDiscoveryService from "./llm-discovery.service";
import llmQueuesService from "./llm-queues.service";
import * as datasets from "./llm-datasets.service.queries";
import * as queues from "./llm-queues.service.queries";

vi.mock("./llm-datasets.service");
vi.mock("./llm-discovery.service");
vi.mock("./llm-queues.service");

const ORG = "acme";
const run = (options: unknown) =>
  queryClient
    .getMutationCache()
    .build(queryClient, options as MutationOptions<unknown, Error, object>)
    .execute({});

describe("a list that is being read when a write to it settles", () => {
  beforeEach(() => queryClient.clear());

  it.each([
    ["queues", "a review", queues.submitQueueReviewMutation(ORG)],
    ["queues", "an add", queues.addToQueueMutation(ORG)],
    ["queues", "a removal", queues.removeQueueItemsMutation(ORG)],
    ["datasets", "a queue push", queues.pushQueueItemToDatasetMutation(ORG)],
    ["datasets", "a telemetry add", datasets.addDatasetTelemetryItemMutation(ORG)],
    ["datasets", "an item save", datasets.saveDatasetItemMutation(ORG, () => null)],
    ["datasets", "an item removal", datasets.removeDatasetItemMutation(ORG)],
    ["datasets", "an import", datasets.importDatasetItemsMutation(ORG)],
  ])("keeps the %s stale after %s", async (list, _write, mutation) => {
    const read = Promise.withResolvers<never[]>();
    const service = list === "queues" ? llmQueuesService : llmDatasetsService;
    vi.mocked(service.list).mockReturnValueOnce(read.promise);
    const options = list === "queues" ? queues.llmQueuesQuery(ORG) : datasets.llmDatasetsQuery(ORG);
    const answer = queryClient.fetchQuery(options as ReturnType<typeof queues.llmQueuesQuery>);
    await run(mutation);
    read.resolve([]);
    await answer;
    await Promise.resolve();
    expect(queryClient.getQueryState(options.queryKey)).toMatchObject({
      data: [],
      isInvalidated: true,
    });
  });

  it("keeps the queues stale after an add that failed, because some items may be queued", async () => {
    vi.mocked(llmDiscoveryService.addToQueue).mockRejectedValueOnce(new Error("partly added"));
    queryClient.setQueryData(queues.llmQueuesQuery(ORG).queryKey, []);
    await expect(run(queues.addToQueueMutation(ORG))).rejects.toThrow("partly added");
    expect(queryClient.getQueryState(queues.llmQueuesQuery(ORG).queryKey)?.isInvalidated).toBe(
      true,
    );
  });
});
