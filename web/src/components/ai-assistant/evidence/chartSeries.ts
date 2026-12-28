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

import type { FooterData } from "@/composables/assistant/pure";
import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";

const LABEL = /([A-Za-z_][\w]*)\s*=~?\s*"((?:[^"\\]|\\.)*)"/g;

const PROMQL_WORDS: ReadonlySet<string> = new Set([
  "by",
  "without",
  "on",
  "ignoring",
  "group_left",
  "group_right",
  "bool",
  "offset",
  "and",
  "or",
  "unless",
  "inf",
  "nan",
]);

/** C4 series as the reducer keeps them on a step or the footer. */
export type ChartSeries = NonNullable<FooterData["chartSeries"]>;

/** The chart of an answer and the step whose result drew it, when the answer still holds that step. */
export interface AnswerChart {
  chart: ChartSeries;
  step: ContentBlock | null;
}

/** The answer's chart: the last step that drew one, else the one `complete` carried. */
export function chartOf(message: ChatMessage | null | undefined): AnswerChart | null {
  const blocks = message?.contentBlocks ?? [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.type === "tool_call" && block.chartSeries)
      return { chart: block.chartSeries, step: block };
  }
  const footer = blocks.find((block) => block.type === "footer")?.footer;
  return footer?.chartSeries ? { chart: footer.chartSeries, step: null } : null;
}

/** A series as a reader names it: the one label's value, else its labels, else the name as sent. */
export function seriesLabel(name: string): string {
  const open = name.indexOf("{");
  if (open < 0 || !name.trimEnd().endsWith("}")) return name;
  const labels = [...name.slice(open + 1, name.lastIndexOf("}")).matchAll(LABEL)].map(
    ([, key, value]) => [key, value.replace(/\\(.)/g, "$1")] as const,
  );
  if (!labels.length) return name.slice(0, open).trim() || name;
  if (labels.length === 1) return labels[0][1];
  return labels.map(([key, value]) => `${key}=${value}`).join(", ");
}

/** The metric a PromQL query reads, for a chart whose series carry only labels; null when it reads several. */
export function promqlMetric(query: string): string | null {
  const bare = query
    .replace(/\{[^}]*\}|\[[^\]]*\]|"[^"]*"/g, " ")
    .replace(/\b(?:by|without|on|ignoring)\s*\([^)]*\)/g, " ");
  const names = new Set(
    [...bare.matchAll(/(?<![\w.])([A-Za-z_:][\w:]*)\s*(\()?/g)]
      .filter(([, word, call]) => !call && !PROMQL_WORDS.has(word))
      .map(([, word]) => word),
  );
  const [only] = names;
  return names.size === 1 ? only : null;
}

/** The metric every series shares, as the card's title; null when the series name different metrics. */
export function metricOf(chart: ChartSeries): string | null {
  const names = new Set(chart.series.map((line) => line.name.split("{")[0].trim()));
  const [only] = names;
  return names.size === 1 && only && only !== "value" ? only : null;
}
