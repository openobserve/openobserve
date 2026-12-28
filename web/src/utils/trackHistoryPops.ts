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

import type { Router } from "vue-router";

/**
 * Tells whether the navigation that just ended came from Back or Forward. vue-router keeps every
 * history listener's closure for good, so this one is made here, where it cannot reach the page.
 */
export function trackHistoryPops(router: Router): { takePop(): boolean; stop(): void } {
  let pending = false;
  const stop = router.options.history.listen((_to, _from, info) => {
    pending = info.type === "pop";
  });
  const takePop = () => {
    const isPop = pending;
    pending = false;
    return isPop;
  };
  return { takePop, stop };
}
