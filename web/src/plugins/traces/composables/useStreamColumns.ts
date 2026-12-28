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

import { ref, watch, type Ref } from "vue";
import useStreams from "@/composables/useStreams";
import { useI18nTyped } from "@/types/i18n";
import type { StreamColumns } from "../llmInsightsTabs";

/**
 * The trace stream's column names, so a tab never references a column the stream lacks (DataFusion
 * rejects the whole query). `columns` is null until the schema for the current stream lands; a
 * Refresh (`refreshKey` change) re-reads it, so newly ingested attributes appear.
 */
export function useStreamColumns(
  stream: () => string,
  refreshKey: () => number,
): { columns: Ref<StreamColumns | null>; failed: Ref<boolean>; reload: () => void } {
  const { t } = useI18nTyped();
  const { getStream } = useStreams(t);
  const columns = ref<StreamColumns | null>(null) as Ref<StreamColumns | null>;
  const failed = ref(false);
  let seq = 0;
  let lastKey = refreshKey();

  async function load(force: boolean) {
    const mine = ++seq;
    const name = stream();
    columns.value = null;
    failed.value = false;
    if (!name) return;
    try {
      const schema = await getStream(name, "traces", true, force);
      if (mine !== seq) return;
      columns.value = new Set(
        ((schema?.schema ?? []) as Array<{ name?: string }>).map((f) => f?.name ?? ""),
      );
    } catch {
      if (mine === seq) failed.value = true;
    }
  }

  watch(
    [stream, refreshKey],
    () => {
      const key = refreshKey();
      const force = key !== lastKey;
      lastKey = key;
      load(force);
    },
    { immediate: true },
  );

  return { columns, failed, reload: () => load(true) };
}
