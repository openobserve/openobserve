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

import { computed, reactive, ref, type Ref } from "vue";
import { useQueries } from "@tanstack/vue-query";
import type { AlertFiring } from "@/plugins/correlation/alertSignal";
import type { FieldAlias, StreamInfo } from "@/services/service_streams";
import { streamSchemaQuery } from "@/services/stream.queries";
import {
  narrowStreams,
  scopeTarget,
  type StreamColumn,
  type TelemetryScope,
} from "./telemetryScope";

interface SchemaAnswer {
  uds_schema?: StreamColumn[] | null;
  schema?: StreamColumn[] | null;
  fields?: StreamColumn[] | null;
}

/** The user-defined schema, when the stream has one, is the set of fields a search can use. */
const columnsOf = (answer: SchemaAnswer): StreamColumn[] =>
  (answer.uds_schema?.length ? answer.uds_schema : (answer.schema ?? answer.fields ?? [])).map(
    ({ name, type }) => ({ name, type: String(type ?? "") }),
  );

export interface TelemetryScopeInput {
  org: Ref<string>;
  type: "logs" | "traces";
  streams: Ref<StreamInfo[]>;
  firings: Ref<AlertFiring[]>;
  groups: Ref<FieldAlias[]>;
}

/** The "Whole incident / This pod" choice of a tab, and the streams it searches. */
export function useTelemetryScope(input: TelemetryScopeInput) {
  const names = computed(() => [...new Set(input.streams.value.map((s) => s.stream_name))]);
  const schemas = useQueries({
    queries: () =>
      names.value.map((name) => ({
        ...streamSchemaQuery(input.org.value, name, input.type, { silentForbidden: true }),
        enabled: !!input.org.value,
      })),
  });
  const columns = computed(
    () =>
      new Map(
        names.value.map((name, index) => {
          const answer = schemas.value[index]?.data as SchemaAnswer | undefined;
          return [name, answer ? columnsOf(answer) : null] as const;
        }),
      ),
  );
  const columnsPending = computed(() => schemas.value.some((query) => query.isPending));

  const target = computed(() => scopeTarget(input.firings.value));
  const narrowed = computed(
    () =>
      target.value &&
      narrowStreams(input.streams.value, target.value, columns.value, input.groups.value),
  );
  const scope = ref<TelemetryScope>("incident");
  const applied = computed(() => (scope.value === "target" ? narrowed.value : null));

  return reactive({
    scope,
    columns,
    columnsPending,
    /** Null while nothing can be narrowed, so the switch stays hidden. */
    target: computed(() => (narrowed.value ? target.value : null)),
    streams: computed(() => applied.value?.streams ?? input.streams.value),
    leftOut: computed(() => applied.value?.leftOut ?? []),
  });
}
