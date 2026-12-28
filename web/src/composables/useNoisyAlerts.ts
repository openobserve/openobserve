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
import { lookbackRange } from "@/components/alert_calibration/digests";
import type { DigestRecord, RunRow } from "@/components/alert_calibration/digests";
import { useAlertCalibrationEnabled } from "@/composables/alertCalibration/useAlertCalibrationEnabled";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import alertCalibration, { httpStatus } from "@/services/alert_calibration";
import { activeDismissalsQuery } from "@/services/alert_calibration.queries";
import { alertCalibrationKeys } from "@/services/alert_calibration.querykeys";
import { noisyAlertsOf, type NoisyAlert } from "@/utils/incidents/noisyAlerts";

/** The server's largest page; an org with more noise findings than this is told of the worst ones. */
const RECORDS_SIZE = 1000;
const NONE: ReadonlyMap<string, NoisyAlert> = new Map();

interface NoiseRun {
  run: RunRow;
  records: DigestRecord[];
}

const latestNoiseQuery = (org: string) => ({
  queryKey: [...alertCalibrationKeys.all(org), "latestNoise"] as const,
  queryFn: async ({ signal }: { signal: AbortSignal }): Promise<NoiseRun | null> => {
    const quiet = { silentForbidden: true };
    const [run] = await alertCalibration.readDigests<RunRow>(
      org,
      "",
      { ...lookbackRange(Date.now() * 1000), size: 1 },
      signal,
      quiet,
    );
    if (!run) return null;
    const { window_start, window_end } = run;
    const records = await alertCalibration.readDigests<DigestRecord>(
      org,
      "/records",
      { window_start, window_end, kind: "finding", rule_id: "noise", size: RECORDS_SIZE },
      signal,
      quiet,
    );
    return { run, records };
  },
  staleTime: NORMAL_STALE_TIME,
});

/**
 * The alerts the latest calibration run called noisy, by alert id, without dismissed findings.
 * `enabled` turns false when the deployment has calibration off, so callers hide their part.
 */
export function useNoisyAlerts(org: MaybeRefOrGetter<string>) {
  const configured = useAlertCalibrationEnabled();
  const active = computed(() => configured.value && !!toValue(org));

  const noise = useQuery(() => ({ ...latestNoiseQuery(toValue(org)), enabled: active.value }));
  const dismissals = useQuery(() => ({
    ...activeDismissalsQuery(toValue(org)),
    enabled: active.value,
  }));

  // Without the dismissals a dismissed finding would come back, so both reads must succeed.
  const error = computed(() => {
    if (noise.data.value === undefined && noise.error.value) return noise.error.value;
    if (dismissals.data.value === undefined && dismissals.error.value) {
      return dismissals.error.value;
    }
    return null;
  });
  const enabled = computed(() => active.value && httpStatus(error.value) !== 404);
  const refused = computed(() => enabled.value && httpStatus(error.value) === 403);
  const failed = computed(() => enabled.value && !!error.value && !refused.value);
  const loading = computed(
    () =>
      enabled.value &&
      !error.value &&
      (noise.data.value === undefined || dismissals.data.value === undefined),
  );
  const byAlertId = computed<ReadonlyMap<string, NoisyAlert>>(() => {
    const read = noise.data.value;
    if (!enabled.value || !read || !dismissals.data.value) return NONE;
    return noisyAlertsOf(read.run, read.records, dismissals.data.value);
  });
  /** False when no calibration run has been written yet, which is not the same as "no noise". */
  const hasRun = computed(() => !!noise.data.value);

  // A refetch runs even a disabled query, which would ask a server that has calibration off.
  const retry = async () => {
    if (active.value) await Promise.all([noise.refetch(), dismissals.refetch()]);
  };

  return { enabled, loading, refused, failed, hasRun, byAlertId, retry };
}
