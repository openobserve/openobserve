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

import {
  isRangeClamp,
  isRowCap,
  PARTIAL_DATA_MESSAGE,
  toMessages,
} from "@/utils/dashboard/panelDiagnostics";
import type { OrgTraceTimeRangeResponse } from "@/ts/interfaces/traces/traceTimeRange.types";
import { getConsumableRelativeTime } from "@/utils/date";
import { getFunctionErrorMessage } from "@/utils/timezone";
import { isOutOfMemoryError } from "@/utils/traces/tracesSqlErrors";

const SECOND_US = 1_000_000;
const HOUR_US = 3_600_000_000;

/** The fields of one streamed search answer that say how the run went. */
export interface TracesAnswer {
  function_error?: unknown;
  is_partial?: boolean;
  new_start_time?: number;
  new_end_time?: number;
}

/** What every answer of one run said, gathered until the run settles. */
export interface TracesRunMessages {
  failures: string[];
  rowCap: boolean;
  /** The bare partial-data notice came, which is not a failure on its own. */
  partialNotice: boolean;
  partialWithoutMessage: boolean;
  clampMessages: string[];
  clampRange: { start: number; end: number } | null;
}

/** How a settled run reads: banner text, the row-limit icon and the memory card. */
export interface TracesRunNotice {
  functionError: string;
  rowLimitCut: boolean;
  outOfMemory: boolean;
}

export function emptyRunMessages(): TracesRunMessages {
  return {
    failures: [],
    rowCap: false,
    partialNotice: false,
    partialWithoutMessage: false,
    clampMessages: [],
    clampRange: null,
  };
}

/** The cap note can ride after another message on its own line, so each line is read alone. */
export function collectRunMessages(into: TracesRunMessages, answer: TracesAnswer): void {
  let explained = false;
  for (const message of toMessages(answer?.function_error)) {
    const lines = message
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    // The streaming clamp note is the partial-data notice plus the clamp line, so it stays whole.
    if (lines.some(isRangeClamp)) {
      pushUnique(into.clampMessages, lines.join("\n"));
      explained = true;
      continue;
    }
    for (const line of lines) {
      if (line === PARTIAL_DATA_MESSAGE) into.partialNotice = true;
      else if (isRowCap(line)) into.rowCap = explained = true;
      else {
        pushUnique(into.failures, line);
        explained = true;
      }
    }
  }
  const start = answer?.new_start_time;
  const end = answer?.new_end_time;
  if (typeof start === "number" && typeof end === "number") {
    into.clampRange = { start, end };
    explained = true;
  }
  if (answer?.is_partial === true && !explained) into.partialWithoutMessage = true;
}

export function settleRunNotice(
  messages: TracesRunMessages,
  options: { timezone: string },
): TracesRunNotice {
  const failed = messages.failures.length > 0;
  const clamped = messages.clampMessages.length > 0 || messages.clampRange !== null;
  const lines = failed ? [...messages.failures] : [];
  if (failed && messages.partialNotice) lines.push(PARTIAL_DATA_MESSAGE);
  if (clamped) lines.push(clampText(messages, options.timezone));
  return {
    functionError: lines.join("\n"),
    rowLimitCut: !failed && !clamped && (messages.rowCap || messages.partialWithoutMessage),
    outOfMemory: messages.failures.some((text) => isOutOfMemoryError(0, text)),
  };
}

export function indexedTraceWindow(
  data: OrgTraceTimeRangeResponse | undefined,
  stream: string,
  id: string,
) {
  if (data?.partial_coverage !== false || data.results?.length !== 1) return null;
  const hit = data.results[0];
  if (
    hit?.status !== "found" ||
    hit.partial ||
    hit.stream !== stream ||
    hit.trace_id !== id ||
    !hit.range
  )
    return null;
  const { start_time: start, end_time: end } = hit.range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;

  const startTime = Math.floor(start / SECOND_US) * SECOND_US;
  // A point on a whole second would otherwise produce an empty search window.
  const endTime = Math.max(startTime + SECOND_US, Math.ceil(end / SECOND_US) * SECOND_US);
  return startTime > 0 && Number.isSafeInteger(endTime) ? { startTime, endTime } : null;
}

/** The largest relative period within the limit, or null when the pick fits or there is no limit. */
export function clampRelativePeriod(period: string, maxHours: number): string | null {
  if (!(maxHours > 0)) return null;
  const window = getConsumableRelativeTime(period);
  if (!window) return null;
  return window.endTime - window.startTime > maxHours * HOUR_US ? `${maxHours}h` : null;
}

/** Keeps the end of an absolute window and moves its start so the window fits the limit. */
export function clampToMaxRange(
  window: { startTime: number; endTime: number },
  maxHours: number,
): { startTime: number; endTime: number; clamped: boolean } {
  const limitUs = maxHours * HOUR_US;
  if (!(maxHours > 0) || window.endTime - window.startTime <= limitUs) {
    return { ...window, clamped: false };
  }
  return { startTime: window.endTime - limitUs, endTime: window.endTime, clamped: true };
}

function clampText(messages: TracesRunMessages, timezone: string): string {
  const text = messages.clampMessages.join("\n");
  const range = messages.clampRange;
  return range ? getFunctionErrorMessage(text, range.start, range.end, timezone) : text;
}

function pushUnique(target: string[], value: string) {
  if (!target.includes(value)) target.push(value);
}
