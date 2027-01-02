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

import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import { IncompleteSearchError } from "@/utils/searchComplete";
import { useAiOnCancel } from "@/enterprise/composables/useAiCancelView";
import { useLLMStreamQuery } from "./useLLMStreamQuery";

/**
 * An Insights tab's coverage count: one row telling "nothing in this window" from "not loaded".
 * `sql` is null until the tab knows its columns; `version` reruns it on a Refresh that keeps the SQL.
 */
export function useTabCoverage<T>(opts: {
  sql: () => string | null;
  startTime: () => number;
  endTime: () => number;
  version: () => unknown;
  map: (hit: Record<string, unknown> | undefined) => T;
  label: string;
}): {
  coverage: Ref<T | null>;
  error: Ref<"failed" | "incomplete" | null>;
  cancelled: Ref<boolean>;
} {
  const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
  const coverage = ref(null) as Ref<T | null>;
  const error = ref<"failed" | "incomplete" | null>(null);
  const cancelled = ref(false);
  let loading = false;
  let seq = 0;

  async function load() {
    const mine = ++seq;
    cancelAll();
    coverage.value = null;
    error.value = null;
    cancelled.value = false;
    const sql = opts.sql();
    const start = opts.startTime();
    const end = opts.endTime();
    loading = !!(sql && start && end);
    if (!loading) return;
    try {
      const hits = (await executeQuery(sql!, start, end, "traces", {
        rejectIncomplete: true,
      })) as Array<Record<string, unknown>>;
      if (mine !== seq) return;
      coverage.value = opts.map(hits[0]);
    } catch (e) {
      if (mine !== seq) return;
      cancelAll();
      const incomplete = e instanceof IncompleteSearchError;
      error.value = incomplete ? "incomplete" : "failed";
      if (!incomplete) console.error(`[${opts.label}] coverage fetch error`, e);
    } finally {
      if (mine === seq) loading = false;
    }
  }

  watch(() => [opts.sql(), opts.startTime(), opts.endTime(), opts.version()], load, {
    immediate: true,
  });
  onBeforeUnmount(() => {
    seq++;
    cancelAll();
  });
  // A Cancel before the count lands leaves it unknown, which is not "nothing in this window".
  useAiOnCancel(() => {
    seq++;
    cancelAll();
    if (loading) cancelled.value = true;
    loading = false;
  });

  return { coverage, error, cancelled };
}
