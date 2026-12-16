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

import { ref } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import { toast } from "@/lib/feedback/Toast/useToast";
import llmQueuesService, { type LlmQueue } from "@/services/llm-queues.service";
import llmDiscoveryService from "@/services/llm-discovery.service";

export interface EnqueueTarget {
  scope: "trace" | "span" | "session";
  targetId: string;
  traceId: string | null;
  /** Reference start time in MICROSECONDS. */
  refTimestamp: number;
}

/** Lazily loads the org's queues and adds one trace, span or session to a picked queue. */
export function useEnqueueTarget(target: () => EnqueueTarget) {
  const { t } = useI18nTyped();
  const store = useStore();
  const queues = ref<LlmQueue[]>([]);
  const loading = ref(false);
  const submitting = ref(false);

  function orgId(): string {
    return store.state.selectedOrganization?.identifier ?? "";
  }

  async function loadQueues() {
    if (queues.value.length || loading.value || !orgId()) return;
    loading.value = true;
    try {
      queues.value = await llmQueuesService.list(orgId());
    } catch {
      toast({ variant: "error", message: t("aiObservability.discovery.queuesError") });
    } finally {
      loading.value = false;
    }
  }

  async function enqueue(queue: LlmQueue): Promise<boolean> {
    if (submitting.value) return false;
    submitting.value = true;
    try {
      await llmDiscoveryService.addToQueue(orgId(), queue.id, [target()]);
      toast({
        variant: "success",
        message: t("aiObservability.traceActions.annotate.success", { queue: queue.name }),
      });
      return true;
    } catch {
      toast({ variant: "error", message: t("aiObservability.traceActions.annotate.error") });
      return false;
    } finally {
      submitting.value = false;
    }
  }

  return { queues, loading, submitting, loadQueues, enqueue };
}
