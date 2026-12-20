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

import { computed, toValue, type MaybeRefOrGetter } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { INCIDENT_PAGE } from "@/components/ai-assistant/shell/threadsBar";
import { incidentsQuery } from "@/services/incidents.queries";
import { alertRcaRuns } from "@/utils/incidents/rcaCell";
import { toast } from "@/lib/feedback/Toast/useToast";
import i18n from "@/locales";
import { raw } from "@/types/i18n";

/** The alert list's Follow in thread: which alerts fired into an open incident that has a run. */
export function useAlertRcaFollow(org: MaybeRefOrGetter<string>) {
  // The same first page of open incidents the threads bar reads, so both share one cached read.
  const open = useQuery(
    computed(() => ({
      ...incidentsQuery(toValue(org), "open", INCIDENT_PAGE, 0),
      enabled: !!toValue(org),
    })),
  );
  const runs = computed(() => alertRcaRuns(open.data.value?.incidents ?? []));

  const runFor = (alertId: string) => runs.value.get(alertId) ?? null;

  const followAlert = (alertId: string, invoker: HTMLElement | null = null) => {
    const run = runFor(alertId);
    if (!run) return;
    const target = { org: toValue(org), ...run };
    // The assistant runtime loads on first follow, so the list page does not download it.
    import("@/components/ai-assistant/shell/rcaFollow").then(
      // An org switch during the download drops the follow, so the new org never shows the old one's run.
      (m) => toValue(org) === target.org && m.useRcaFollow().follow(target, invoker),
      () =>
        toast({ variant: "error", message: raw(i18n.global.t("emptyState.loadError.reloadPage")) }),
    );
  };

  return { runFor, followAlert };
}
