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

import { computed, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { orgKey } from "@/composables/query/keys";
import {
  tokenizeTemplate,
  type TemplateToken,
  type WildcardValues,
} from "@/composables/useLogs/useTemplateTokenizer";
import {
  patternSeverityKeyForPattern,
  type PatternSeverityKey,
} from "@/plugins/logs/patterns/patternUtils";
import patternsService from "@/services/patterns";
import { apiErrorStatus } from "@/utils/oncall";
import { mapWithConcurrency } from "@/utils/rum/batching";
import { quotedStream, whereClause, type LogSearch, type TimeRange } from "./logSearch";

const EXTRACTIONS_AT_ONCE = 2;
/** The newest lines of each stream the patterns are found in, as in the dashboard's log drawer. */
const SAMPLE = 1000;

interface ExtractedPattern {
  pattern_id?: string;
  template?: string;
  description?: string;
  frequency?: number;
  level?: string | number | null;
  wildcard_values?: WildcardValues[];
}

export interface PatternsAnswer {
  patterns?: ExtractedPattern[];
  statistics?: { total_logs_analyzed?: number };
}

export interface PatternRow {
  id: string;
  stream: string;
  tokens: TemplateToken[];
  severity: PatternSeverityKey;
  lines: number;
  /** Of all the lines read, 0 to 1. */
  share: number;
}

export interface LogPatterns {
  rows: PatternRow[];
  /** Lines the patterns were found in. */
  analyzed: number;
  /** Streams that couldn't be read while others could. */
  failed: string[];
}

/** The streams' patterns in one list, the most frequent first. */
export function mergePatterns(
  answers: readonly { stream: string; answer: PatternsAnswer }[],
): Omit<LogPatterns, "failed"> {
  const analyzed = answers.reduce(
    (sum, { answer }) => sum + (Number(answer.statistics?.total_logs_analyzed) || 0),
    0,
  );
  const rows = answers.flatMap(({ stream, answer }) =>
    (answer.patterns ?? []).map((pattern, index): PatternRow => {
      const template = pattern.template || pattern.description || "";
      const lines = Number(pattern.frequency) || 0;
      return {
        id: `${stream}:${pattern.pattern_id ?? index}`,
        stream,
        tokens: tokenizeTemplate(template, pattern.wildcard_values ?? []),
        severity: patternSeverityKeyForPattern({ level: pattern.level, template }),
        lines,
        share: analyzed ? Math.min(1, lines / analyzed) : 0,
      };
    }),
  );
  return { rows: rows.sort((a, b) => b.lines - a.lines), analyzed };
}

export interface LogPatternsInput {
  org: Ref<string>;
  searches: Ref<LogSearch[]>;
  range: Ref<TimeRange>;
}

/** Reads its own answers: the Logs page's pattern state is shared by the whole app. */
export function useLogPatterns({ org, searches, range }: LogPatternsInput) {
  const query = useQuery(() => ({
    queryKey: orgKey(org.value, "incidents", "logPatterns", searches.value, range.value),
    enabled: !!org.value && searches.value.length > 0,
    staleTime: LIVE_STALE_TIME,
    // A failed read waits for the Retry button; each try mines every stream again.
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<LogPatterns> => {
      const failed: string[] = [];
      let firstError: unknown;
      const { startTime, endTime } = range.value;
      const answers = await mapWithConcurrency(
        searches.value,
        EXTRACTIONS_AT_ONCE,
        async (search) => {
          try {
            const { data } = await patternsService.extractPatterns({
              org_identifier: org.value,
              stream_name: search.stream,
              query: {
                query: {
                  sql: `SELECT * FROM ${quotedStream(search.stream)}${whereClause(search)}`,
                  start_time: startTime,
                  end_time: endTime,
                  from: 0,
                  size: SAMPLE,
                },
              },
              signal,
            });
            return { stream: search.stream, answer: data as PatternsAnswer };
          } catch (error) {
            if (signal.aborted) throw error;
            failed.push(search.stream);
            firstError ??= error;
            return null;
          }
        },
      );
      const read = answers.flatMap((each) => (each ? [each] : []));
      if (!read.length) throw firstError;
      return { ...mergePatterns(read), failed };
    },
  }));
  return {
    data: computed(() => query.data.value ?? null),
    // A query with no stream to read never starts, so it stays pending without loading.
    loading: computed(() => query.isLoading.value),
    error: computed(() => query.error.value),
    refused: computed(() => apiErrorStatus(query.error.value) === 403),
    retry: () => void query.refetch(),
  };
}
