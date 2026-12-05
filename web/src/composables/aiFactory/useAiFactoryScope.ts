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

/**
 * The scope every AI Factory page shares, held in the URL: time range and
 * tenant. A page is a shareable link because nothing else carries scope.
 */

import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";

import {
  periodToMinutes,
  rangeFromQuery,
  rangeToQuery,
  type DbmDateChange,
  type DbmRange,
} from "@/composables/dbm/useDbmScope";
import { useOrgId } from "@/composables/query/useOrgId";
import type { AiFactoryParams } from "@/services/ai_factory";

const MINUTE_US = 60_000_000;

/** Query keys that travel between the tabs; everything else is page-local. */
export const AI_FACTORY_SCOPE_KEYS = ["period", "from", "to", "tenant"] as const;

/** Pinned to the minute so a remount inside the minute reuses the cached read. */
const nowMinute = () => Math.floor(Date.now() / 60_000) * MINUTE_US;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export const scopeQuery = (query: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const key of AI_FACTORY_SCOPE_KEYS) {
    const value = text(query[key]);
    if (value) out[key] = value;
  }
  return out;
};

/** The microsecond bounds of a range, relative ranges ending at `anchor`. */
export const windowOf = (range: DbmRange, anchor: number) =>
  range.type === "absolute"
    ? { start: range.startTime, end: range.endTime }
    : { start: anchor - periodToMinutes(range.relativeTimePeriod) * MINUTE_US, end: anchor };

export function useAiFactoryScope() {
  const route = useRoute();
  const router = useRouter();
  const orgId = useOrgId();
  const anchor = ref(nowMinute());

  const range = computed<DbmRange>(() => rangeFromQuery(route.query));
  const tenant = computed(() => text(route.query.tenant));

  const params = computed<AiFactoryParams>(() => ({
    ...windowOf(range.value, anchor.value),
    tenant: tenant.value,
  }));

  /** Merge into the current query; `undefined` clears a key. */
  const patchQuery = (patch: Record<string, string | undefined>) =>
    router.replace({ query: { ...route.query, ...patch } });

  const refresh = () => {
    anchor.value = nowMinute();
  };

  const setRange = (change: DbmDateChange) => {
    const next: DbmRange = change.relativeTimePeriod
      ? {
          type: "relative",
          relativeTimePeriod: change.relativeTimePeriod,
          startTime: 0,
          endTime: 0,
        }
      : {
          type: "absolute",
          relativeTimePeriod: null,
          startTime: change.startTime ?? 0,
          endTime: change.endTime ?? 0,
        };
    if (next.type === "absolute" && !(next.endTime > next.startTime)) return;
    refresh();
    return patchQuery(rangeToQuery(next));
  };

  return { orgId, range, tenant, params, anchor, refresh, setRange, patchQuery };
}
