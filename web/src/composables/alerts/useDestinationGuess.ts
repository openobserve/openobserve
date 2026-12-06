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

import { computed, toValue, type ComputedRef, type MaybeRefOrGetter } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { alertDependenciesQuery } from "@/services/alerts.queries";

export interface DestinationGuess {
  name: string;
  alertCount: number;
}

interface AlertRow {
  alert_id?: string;
  stream_type?: string;
  stream_name?: string;
  destinations?: string[];
}

/** Destinations alerts on this stream send to, most used first; a tie goes to the newest alert's. */
export function rankDestinations(
  alerts: readonly AlertRow[],
  streamType: string,
  streamName: string,
): DestinationGuess[] {
  const tally = new Map<string, { count: number; newest: string }>();
  for (const alert of alerts) {
    if (alert?.stream_type !== streamType || alert?.stream_name !== streamName) continue;
    // The list carries no edit time; a KSUID id sorts by creation, the closest it has.
    const id = alert.alert_id ?? "";
    for (const name of new Set(alert.destinations ?? [])) {
      const seen = tally.get(name);
      tally.set(name, {
        count: (seen?.count ?? 0) + 1,
        newest: seen && seen.newest > id ? seen.newest : id,
      });
    }
  }
  return [...tally]
    .sort(([, a], [, b]) => b.count - a.count || (b.newest > a.newest ? 1 : -1))
    .map(([name, { count }]) => ({ name, alertCount: count }));
}

/** The destination most alerts on this stream send to. */
export function guessDestination(
  alerts: readonly AlertRow[],
  streamType: string,
  streamName: string,
): DestinationGuess | null {
  return rankDestinations(alerts, streamType, streamName)[0] ?? null;
}

/** Reads the org's alert list with destinations (the dependency view's cached read), never a second fetch. */
export function useDestinationGuess(
  streamType: MaybeRefOrGetter<string | undefined>,
  streamName: MaybeRefOrGetter<string | undefined>,
): {
  guess: ComputedRef<DestinationGuess | null>;
  ranked: ComputedRef<DestinationGuess[]>;
  pending: ComputedRef<boolean>;
} {
  const store = useStore();
  const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
  const asked = computed(() => !!org.value && !!toValue(streamType) && !!toValue(streamName));
  const alerts = useQuery(() => ({ ...alertDependenciesQuery(org.value), enabled: asked.value }));
  const ranked = computed(() =>
    asked.value && alerts.data.value
      ? rankDestinations(alerts.data.value, toValue(streamType)!, toValue(streamName)!)
      : [],
  );
  const guess = computed(() => ranked.value[0] ?? null);
  const pending = computed(() => asked.value && alerts.isPending.value && !alerts.isError.value);
  return { guess, ranked, pending };
}
