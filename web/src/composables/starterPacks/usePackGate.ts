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

import { computed, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";

import { ruleCount } from "@/composables/useOrgResources";
import { setKvMutation } from "@/services/kv.queries";
import { createdOrgs } from "@/services/orgSummaryRefresh";
import { orgSummaryQuery } from "@/services/organizations.queries";

import { signedIn } from "./useBrowserMatches";
import { packKeysQuery } from "./useInstallRecords";

/** Org flag beside the other `starter_pack_*` keys; once set, packs never show again. */
export const PACKS_RETIRED_KEY = "starter_pack_retired";

const LIMIT = 10;

// One write per org per page, however many pack surfaces watch the counts.
const written = new Set<string>();

// A read still on its way when an answer is dropped must not store it again.
const forgotten = new Set<string>();

export const resetPackGate = () => {
  written.clear();
  forgotten.clear();
};

const openKey = (org: string) => `o2.starterPacks.gate.${org}.${signedIn()}`;

// Its own key, since any value under `openKey` has always meant "open".
const retiredKey = (org: string) => `o2.starterPacks.retired.${org}.${signedIn()}`;

// Storage can be missing or throw, and then every page load asks.
const heldForSession = (key: string): boolean => {
  try {
    return !!signedIn() && window.sessionStorage.getItem(key) !== null;
  } catch {
    return false;
  }
};

const keepForSession = (key: string) => {
  try {
    if (signedIn()) window.sessionStorage.setItem(key, "1");
  } catch {
    // The next page load then asks again.
  }
};

/** Drops the session's "open", so the next page load asks the server again; "past onboarding" is never undone. */
export const forgetPackGate = (org: string) => {
  forgotten.add(org);
  try {
    window.sessionStorage.removeItem(openKey(org));
  } catch {
    // Storage that cannot be reached holds no answer either.
  }
};

/** Packs are for onboarding only: an org past both counts, or flagged once, is done with them. */
export const packsRetired = (flag: string | null | undefined, summary: any): boolean => {
  if (flag === "1") return true;
  if (!summary) return false;
  // NaN from a missing count compares false, so an unknown answer keeps packs showing.
  return Number(summary.total_dashboards) > LIMIT && ruleCount(summary.alerts) > LIMIT;
};

/**
 * The one gate every pack surface reads: chip, Home section, banner and Data sources row.
 * Given `askAgain`, it trusts this session's "not retired" until the counts may have moved.
 */
export function usePackGate(
  org: string,
  enabled: () => boolean = () => true,
  askAgain?: () => boolean,
) {
  // Read before "open", so an org past onboarding neither shows packs for a moment nor asks again.
  const pastOnboarding = heldForSession(retiredKey(org));
  const trusted = !!askAgain && heldForSession(openKey(org));
  const cached = useQuery(() => ({ ...orgSummaryQuery(org), enabled: false }));
  const moved = () => !trusted || cached.data.value !== undefined || createdOrgs.has(org);
  const wanted = () => !pastOnboarding && (!!askAgain?.() || (enabled() && moved()));
  // The key list answers 200 for a missing flag where a single-key read logs a 404.
  const flag = useQuery(() => ({
    ...packKeysQuery(org),
    enabled: wanted(),
    // The list holds every pack's keys, so only the exact flag counts.
    select: (keys: string[]) => (keys.includes(PACKS_RETIRED_KEY) ? "1" : null),
  }));
  // The counts cost the server a lot, so they wait for the flag and are skipped once it is set.
  const summary = useQuery(() => ({
    ...orgSummaryQuery(org),
    enabled: wanted() && !flag.isPending.value && flag.data.value !== "1",
  }));
  // No one asked for this write, so a refusal is not the user's to hear about.
  const setKv = useMutation(() => setKvMutation(org, { silentForbidden: true }));

  const retired = computed(
    () => pastOnboarding || packsRetired(flag.data.value, summary.data.value),
  );
  // An unread flag may already be set, so the write waits for the read to answer.
  const crossed = computed(
    () =>
      flag.data.value !== undefined &&
      flag.data.value !== "1" &&
      packsRetired(null, summary.data.value),
  );

  watch(
    crossed,
    (now) => {
      if (!now || written.has(org)) return;
      written.add(org);
      // A user who cannot write the flag still has packs hidden by the counts themselves.
      setKv.mutateAsync({ key: PACKS_RETIRED_KEY, value: "1" }).catch(() => {});
    },
    { immediate: true },
  );

  // A failed read answers nothing, so it is never kept.
  const answer = computed(() => {
    if (retired.value) return "retired";
    return summary.data.value !== undefined && flag.data.value !== undefined ? "open" : null;
  });
  watch(
    answer,
    (now) => {
      if (now === "open" && !forgotten.has(org)) keepForSession(openKey(org));
      else if (now === "retired") {
        keepForSession(retiredKey(org));
        forgetPackGate(org);
      }
    },
    { immediate: true },
  );

  // A failed read leaves status "error", not "pending", so packs still show when a count cannot load.
  const loading = computed(() => summary.isPending.value || flag.isPending.value);
  const visible = computed(() => !retired.value && (trusted || !loading.value));
  return { visible, retired };
}
