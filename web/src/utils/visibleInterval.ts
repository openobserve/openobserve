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

/** `setInterval` that skips ticks in a hidden tab and runs one catch-up tick when the tab is shown again. Returns the stop function. */
export function setVisibleInterval(tick: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setInterval>;
  let missed = false;

  const start = () => {
    timer = setInterval(() => {
      if (document.visibilityState === "hidden") missed = true;
      else tick();
    }, ms);
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden" || !missed) return;
    missed = false;
    // Restarted, so the next regular tick does not land right after the catch-up.
    clearInterval(timer);
    start();
    tick();
  };

  start();
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
