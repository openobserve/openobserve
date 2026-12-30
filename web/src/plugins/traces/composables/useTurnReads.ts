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

import { reactive } from "vue";
import type { SessionTraceRow } from "./useSessions";

/** One kind of per-turn read. A turn that is neither done nor running failed or was cancelled. */
export interface TurnReadTracker {
  done: Set<string>;
  running: Set<string>;
  missing: (turns: SessionTraceRow[]) => SessionTraceRow[];
  /** Reads the turns not read yet; false, and no `apply`, when `abort` ended it. */
  run: <T extends { failedTraceIds: string[] }>(
    turns: SessionTraceRow[],
    read: (turns: SessionTraceRow[], signal: AbortSignal) => Promise<T>,
    apply: (result: T, turns: SessionTraceRow[]) => void,
  ) => Promise<boolean>;
}

/** Tracks which turns of the shown session have been read, under one signal that ends them all. */
export function useTurnReads() {
  let controller = new AbortController();
  const trackers: TurnReadTracker[] = [];

  function track(): TurnReadTracker {
    const done = reactive(new Set<string>());
    const running = reactive(new Set<string>());
    const missing = (turns: SessionTraceRow[]) =>
      turns.filter(({ traceId }) => !done.has(traceId) && !running.has(traceId));

    const tracker: TurnReadTracker = {
      done,
      running,
      missing,
      async run(turns, read, apply) {
        const pending = missing(turns);
        if (!pending.length) return true;
        const { signal } = controller;
        for (const { traceId } of pending) running.add(traceId);
        let failed: Set<string>;
        try {
          const result = await read(pending, signal);
          if (signal.aborted) return false;
          failed = new Set(result.failedTraceIds);
          apply(result, pending);
        } catch (e: unknown) {
          if (signal.aborted) return false;
          console.error("Session turn fetch error:", e);
          failed = new Set(pending.map(({ traceId }) => traceId));
        }
        for (const { traceId } of pending) {
          running.delete(traceId);
          if (!failed.has(traceId)) done.add(traceId);
        }
        return true;
      },
    };
    trackers.push(tracker);
    return tracker;
  }

  /** Ends every running read; its turns become `missing` again. */
  function abort() {
    controller.abort();
    controller = new AbortController();
    for (const { running } of trackers) running.clear();
  }

  return { track, abort };
}
