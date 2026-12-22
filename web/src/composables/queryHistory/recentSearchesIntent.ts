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

import { onMounted } from "vue";
import type { Router } from "vue-router";
import { watchPaletteAdd } from "@/utils/paletteIntent";

/** The `?action=` a Command K pick carries to open a page's Recent searches drawer. */
export const RECENT_SEARCHES_ACTION = "recent_searches";

/** Opens the drawer on such a pick, on arrival and in place; waits for the host's drawer to mount. */
export function useRecentSearchesIntent(router: Router | undefined, show: () => unknown) {
  let mounted = false;
  let pending = false;
  onMounted(() => {
    mounted = true;
    if (!pending) return;
    pending = false;
    show();
  });
  const open = () => {
    if (mounted) show();
    else pending = true;
  };
  const current = () => router?.currentRoute?.value;
  watchPaletteAdd(router, () => current()?.query ?? {}, open, {
    routeName: () => current()?.name,
    action: RECENT_SEARCHES_ACTION,
  });
}
