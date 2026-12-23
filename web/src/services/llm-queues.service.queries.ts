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

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import llmQueuesService from "./llm-queues.service";
import type { LlmQueue } from "./llm-queues.service";
import llmDiscoveryService from "./llm-discovery.service";
import { llmQueueKeys } from "./llm-queues.service.querykeys";
import { llmDatasetKeys } from "./llm-datasets.service.querykeys";
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { invalidateAfterWrite } from "@/composables/query/invalidateAfterWrite";

export const llmQueuesQuery = (org: string) =>
  queryOptions({
    queryKey: llmQueueKeys.list(org),
    queryFn: (): Promise<LlmQueue[]> => llmQueuesService.list(org),
    staleTime: MEDIUM_STALE_TIME,
  });

// ── Writes ──────────────────────────────────────────────────────────────────

/** A submitted review moves the queue's reviewed/pending split, which the list shows. */
export const submitQueueReviewMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { queueId: string; itemId: string; payload: any }) =>
      llmQueuesService.submitReview(org, vars.queueId, vars.itemId, vars.payload),
    // The workbench advances to the next item and toasts that itself.
    onSuccess: () => invalidateAfterWrite(llmQueueKeys.all(org)),
    meta: { silentError: true },
  });

/** Queued items count towards the progress the queue list shows. */
export const addToQueueMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: {
      queueId: string;
      items: Parameters<typeof llmDiscoveryService.addToQueue>[2];
    }) => llmDiscoveryService.addToQueue(org, vars.queueId, vars.items),
    // Also after a failure: a bulk add can fail with some of its items queued.
    onSettled: () => invalidateAfterWrite(llmQueueKeys.all(org)),
    meta: { silentError: true },
  });

export const removeQueueItemsMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { queueId: string; itemIds: string[] }) =>
      llmQueuesService.removeItems(org, vars.queueId, vars.itemIds),
    onSuccess: () => invalidateAfterWrite(llmQueueKeys.all(org)),
    meta: { silentError: true },
  });

/** Distilling writes into a dataset, so it drops that scope rather than the queue's. */
export const pushQueueItemToDatasetMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { queueId: string; itemId: string; payload: any }) =>
      llmQueuesService.pushToDataset(org, vars.queueId, vars.itemId, vars.payload),
    onSuccess: () => invalidateAfterWrite(llmDatasetKeys.all(org)),
    meta: { silentError: true },
  });
