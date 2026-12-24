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

// On a slow link one large file can take over half a second, and nothing finishes meanwhile.
const QUIET_MS = 1000;
// A page that polls is never quiet, so the warm-up starts here at the latest.
const MAX_WAIT_MS = 10_000;

/**
 * Runs a warm-up in an idle moment after a second without a completed download, or ten seconds after
 * the call at the latest. Idle alone is not enough: a page that waits for its own files is idle too.
 * The returned function cancels it.
 */
export function whenPageQuiet(run: () => void): () => void {
  let observer: PerformanceObserver | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let latest: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const stopWaiting = () => {
    clearTimeout(quiet);
    observer?.disconnect();
  };
  const cancel = () => {
    ended = true;
    stopWaiting();
    clearTimeout(latest);
  };
  const start = () => {
    if (ended) return;
    cancel();
    run();
  };
  const startWhenIdle = () => {
    stopWaiting();
    if (typeof window.requestIdleCallback === "function")
      window.requestIdleCallback(start, { timeout: 3000 });
    else quiet = setTimeout(start, 1500);
  };
  const waitForQuiet = () => {
    clearTimeout(quiet);
    quiet = setTimeout(startWhenIdle, QUIET_MS);
  };
  try {
    observer = new PerformanceObserver(waitForQuiet);
    observer.observe({ type: "resource" });
    latest = setTimeout(start, MAX_WAIT_MS);
    waitForQuiet();
  } catch {
    // This browser cannot watch downloads.
    startWhenIdle();
  }
  return cancel;
}
