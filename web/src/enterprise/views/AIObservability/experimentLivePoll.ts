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

import { onBeforeUnmount, onMounted } from "vue";
import type { LlmExperiment } from "@/services/llm-experiments.service";

const LIVE_STATUSES = new Set(["pending", "running", "scoring"]);
const LIVE_POLL_MS = 5_000;
const LIVE_POLL_MAX_MS = 60_000;

export function isLiveExperiment(run: LlmExperiment): boolean {
  return LIVE_STATUSES.has(run.status);
}

/** What the live runs have done so far; empty when none is live. */
function liveProgress(rows: LlmExperiment[]): string {
  return rows
    .filter(isLiveExperiment)
    .map(
      (row) =>
        `${row.id}:${row.status}:${row.executionProgress?.completed ?? 0}:${row.scoringProgress?.completed ?? 0}`,
    )
    .join("|");
}

/** Re-reads while a run is live; a stalled run backs off to once a minute, as a dead SDK run stays "running" for 24 h. */
export function useExperimentLivePoll(rows: () => LlmExperiment[], poll: () => Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = LIVE_POLL_MS;
  let lastProgress = "";
  // A read that settles, or a cancel that runs, after unmount must not start a timer for a page that is gone.
  let unmounted = false;

  function schedule() {
    clearTimeout(timer);
    if (unmounted) return;
    const progress = liveProgress(rows());
    delay =
      progress && progress === lastProgress ? Math.min(delay * 2, LIVE_POLL_MAX_MS) : LIVE_POLL_MS;
    lastProgress = progress;
    if (!progress || document.hidden) return;
    timer = setTimeout(() => void poll(), delay);
  }

  function onVisibilityChange() {
    if (document.hidden || !liveProgress(rows())) return;
    clearTimeout(timer);
    void poll();
  }

  onMounted(() => document.addEventListener("visibilitychange", onVisibilityChange));
  onBeforeUnmount(() => {
    unmounted = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });

  return { schedule };
}
