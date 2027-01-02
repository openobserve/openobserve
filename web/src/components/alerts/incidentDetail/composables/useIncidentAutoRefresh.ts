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

import { onScopeDispose } from "vue";

export const INCIDENT_REFRESH_MS = 30_000;

/** Runs `refresh` on a timer while `live` is true, and when the reader comes back to the browser tab. */
export function useIncidentAutoRefresh(live: () => boolean, refresh: () => Promise<unknown>) {
  let running = false;
  let lastRun = Date.now();

  const run = async () => {
    if (running || document.hidden) return;
    running = true;
    lastRun = Date.now();
    try {
      await refresh();
    } finally {
      running = false;
    }
  };

  const onVisible = () => {
    if (Date.now() - lastRun >= INCIDENT_REFRESH_MS) void run();
  };
  const timer = setInterval(() => {
    if (live()) void run();
  }, INCIDENT_REFRESH_MS);
  document.addEventListener("visibilitychange", onVisible);
  onScopeDispose(() => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  });
}
