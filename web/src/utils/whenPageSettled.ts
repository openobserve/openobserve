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

const QUIET_MS = 2_000;
const LONGEST_WAIT_MS = 30_000;
/** The assistant waits less, so a page that never stops asking for data still gets it soon. */
export const ASSISTANT_WAIT_MS = 10_000;

/** Runs a background download once the page's own requests have stopped for a moment: a page that waits on a slow network has an idle CPU. */
export function whenPageSettled(task: () => void, longestWaitMs = LONGEST_WAIT_MS): void {
  const whenIdle = () => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(task, { timeout: 3000 });
    else setTimeout(task, 0);
  };
  if (typeof PerformanceObserver !== "function") {
    setTimeout(whenIdle, QUIET_MS);
    return;
  }
  let lastRequest = performance.now();
  const deadline = lastRequest + longestWaitMs;
  const observer = new PerformanceObserver(() => {
    lastRequest = performance.now();
  });
  observer.observe({ type: "resource" });
  const timer = setInterval(() => {
    const now = performance.now();
    if (now - lastRequest < QUIET_MS && now < deadline) return;
    clearInterval(timer);
    observer.disconnect();
    whenIdle();
  }, 250);
}
