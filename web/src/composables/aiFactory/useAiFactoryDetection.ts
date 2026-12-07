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

import useStreams from "@/composables/useStreams";
import { gt } from "@/types/i18n";

export type AiFactoryDetection = "unknown" | "undetected" | "detected";

const DCGM_PREFIX = "dcgm_fi_";

/** dcgm-exporter reports dozens of fields, so two matching streams mean it is running. */
export const aiFactoryStateFromNames = (metrics: string[] | null): AiFactoryDetection =>
  metrics == null
    ? "unknown"
    : metrics.filter((name) => name.toLowerCase().startsWith(DCGM_PREFIX)).length >= 2
      ? "detected"
      : "undetected";

/** Stream-name detection only picks which face of a page renders; it is never an access gate. */
export function useAiFactoryDetection() {
  const { getStreams } = useStreams(gt);
  const names = ref<string[] | null>(null);

  const refresh = async ({ force = false }: { force?: boolean } = {}) => {
    const res = await getStreams("metrics", false, false, force).catch(() => null);
    names.value =
      res == null ? null : ((res as any).list ?? []).map((s: { name: string }) => s.name);
  };

  const state = computed(() => aiFactoryStateFromNames(names.value));
  return { state, refresh };
}
