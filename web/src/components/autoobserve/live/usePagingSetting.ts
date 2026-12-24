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

import { computed, ref } from "vue";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/vue-query";
import config from "@/aws-exports";
import { useOrgId } from "@/composables/query";
import autoobserve, {
  type AutoObservePagingSettings,
  type AutoObservePagingUpdate,
  type NonProductionSource,
} from "@/services/autoobserve";
import { autoobservePagingQuery } from "@/services/autoobserve.queries";
import { autoobserveKeys } from "@/services/autoobserve.querykeys";
import type { I18nText, TranslateFn } from "@/types/i18n";
import { liveFailureOf, type LiveFailure } from "./liveCopy";

export type PagingWriteError = "denied" | "failed";

interface HttpErrorLike {
  response?: { status?: number; data?: { error?: unknown } };
}

const NO_SOURCES: NonProductionSource[] = [];

// The switch and the list write one cache entry from separate hooks, so an org's saves run one at a time:
// each PUT is built from the cache after the previous response is applied, and responses land in server order.
interface WriteGroup {
  active: number;
  overlapped: boolean;
  tail: Promise<void>;
  settled: Promise<void>;
  settle: () => void;
}

const groups = new Map<string, WriteGroup>();
const latestSave = new Map<string, number>();

const writeErrorOf = (error: unknown): PagingWriteError =>
  (error as HttpErrorLike | null)?.response?.status === 403 ? "denied" : "failed";

const isUnavailable = (error: unknown): boolean => {
  const response = (error as HttpErrorLike | null)?.response;
  return response?.status === 409 && response.data?.error === "paging_unavailable";
};

const isSettings = (value: unknown): value is AutoObservePagingSettings =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as AutoObservePagingSettings).page_on_stop === "boolean" &&
  typeof (value as AutoObservePagingSettings).available === "boolean";

/** The shared denial and failure words a paging write ends in. */
export const pagingWriteErrorText = (t: TranslateFn, error: PagingWriteError): I18nText =>
  error === "denied"
    ? t("autoobserveLive.paging.denied", {
        denied: t("insight.decisions.error.denied"),
        askAdmin: t("accessBoundary.denied.askAdmin"),
      })
    : t("insight.decisions.error.failed");

/** Queues one save; resolves once it and every save queued with it have settled the cache. */
async function savePaging(
  queryClient: QueryClient,
  org: string,
  build: (current: AutoObservePagingSettings | null | undefined) => AutoObservePagingUpdate,
): Promise<void> {
  const queryKey = autoobserveKeys.pagingSettings(org);
  const group = groups.get(org) ?? openGroup(org);
  group.overlapped ||= group.active > 0;
  group.active += 1;
  latestSave.set(org, (latestSave.get(org) ?? 0) + 1);
  const turn = group.tail.then(async () => {
    void queryClient.cancelQueries({ queryKey });
    const change = build(queryClient.getQueryData<AutoObservePagingSettings | null>(queryKey));
    try {
      const body = (await autoobserve.setPagingSettings(org, change)).data;
      queryClient.setQueryData<AutoObservePagingSettings | null>(queryKey, (old) =>
        isSettings(body) ? body : old && { ...old, ...change },
      );
    } catch (error) {
      // Applied in its turn, so a later save's row is never overwritten by this refusal.
      if (isUnavailable(error)) {
        queryClient.setQueryData<AutoObservePagingSettings | null>(
          queryKey,
          (old) => old && { ...old, available: false },
        );
      }
      throw error;
    }
  });
  group.tail = turn.catch(() => undefined);
  try {
    await turn;
  } finally {
    group.active -= 1;
    if (group.active === 0) {
      groups.delete(org);
      if (group.overlapped || queryClient.isFetching({ queryKey }) > 0) {
        await reconcile(queryClient, org);
      }
      group.settle();
    }
    await group.settled;
  }
}

function openGroup(org: string): WriteGroup {
  let settle = () => {};
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const group = { active: 0, overlapped: false, tail: Promise.resolve(), settled, settle };
  groups.set(org, group);
  return group;
}

// A failed read keeps the last applied PUT view, the newest since saves run in order;
// a read that a newer save overtook is dropped.
async function reconcile(queryClient: QueryClient, org: string): Promise<void> {
  const queryKey = autoobserveKeys.pagingSettings(org);
  const save = latestSave.get(org);
  await queryClient.cancelQueries({ queryKey });
  try {
    const fresh = (await autoobserve.pagingSettings(org)).data;
    if (latestSave.get(org) === save && isSettings(fresh))
      queryClient.setQueryData(queryKey, fresh);
  } catch {
    return;
  }
}

/** The org's paging switch and its never-page list: `missing` on an OSS build or a server without the route. */
export function usePagingSetting() {
  const orgId = useOrgId();
  const queryClient = useQueryClient();
  const enterprise = config.isEnterprise === "true";
  const query = useQuery(() => ({ ...autoobservePagingQuery(orgId.value), enabled: enterprise }));
  const saving = ref(false);
  const pending = ref(false);
  const writeError = ref<PagingWriteError | null>(null);
  const sourcesSaving = ref(false);
  const sourcesError = ref<PagingWriteError | null>(null);

  const settings = computed(() => query.data.value ?? null);
  const missing = computed(() => !enterprise || query.data.value === null);
  const loading = computed(() => enterprise && query.isPending.value);
  const loadFailed = computed(() => enterprise && query.isError.value);
  const loadFailure = computed<LiveFailure | null>(() =>
    loadFailed.value ? liveFailureOf(query.error.value) : null,
  );
  const available = computed(() => settings.value?.available !== false);
  const sources = computed(() => settings.value?.non_production_sources ?? NO_SOURCES);
  // The switch shows the value being written, so a refused write flips it back; a deployment that cannot page reads off.
  const checked = computed(() =>
    saving.value ? pending.value : available.value && !!settings.value?.page_on_stop,
  );
  const retrying = computed(() => query.isFetching.value);
  const retry = () => query.refetch();

  async function set(next: boolean) {
    const org = orgId.value;
    const current = settings.value;
    if (saving.value || !current || !current.available) return;
    saving.value = true;
    pending.value = next;
    writeError.value = null;
    try {
      await savePaging(queryClient, org, () => ({ page_on_stop: next }));
    } catch (error) {
      if (!isUnavailable(error)) writeError.value = writeErrorOf(error);
    } finally {
      saving.value = false;
    }
  }

  // Sends only the list, so it never undoes a switch change; accepted while the deployment cannot page.
  // `edit` runs on the list as cached when this save's turn comes, so a queued save never sends an older list.
  async function setSources(
    edit: (list: NonProductionSource[]) => NonProductionSource[],
  ): Promise<boolean> {
    const org = orgId.value;
    const current = settings.value;
    if (sourcesSaving.value || !current) return false;
    sourcesSaving.value = true;
    sourcesError.value = null;
    try {
      await savePaging(queryClient, org, (cached) => ({
        non_production_sources: edit(cached?.non_production_sources ?? NO_SOURCES),
      }));
      return true;
    } catch (error) {
      sourcesError.value = writeErrorOf(error);
      return false;
    } finally {
      sourcesSaving.value = false;
    }
  }

  return {
    orgId,
    settings,
    missing,
    loading,
    loadFailed,
    loadFailure,
    retry,
    retrying,
    checked,
    available,
    saving,
    writeError,
    set,
    sources,
    sourcesSaving,
    sourcesError,
    setSources,
  };
}
