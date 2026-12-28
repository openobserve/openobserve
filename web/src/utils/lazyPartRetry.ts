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

import { runBeforeAppReloadHooks } from "@/utils/beforeAppReload";

/**
 * Retry for the parts of one page whose code can fail to download. Chrome keeps a failed download until the page
 * reloads, so a part that fails again after its Retry reloads the page.
 */
export function lazyPartRetry() {
  const retried = new Set<unknown>();
  return {
    /** The user pressed Retry on this part. */
    retry: (part: unknown) => void retried.add(part),
    /** This part's code failed to download. */
    failed: (part: unknown) => {
      // Offline, a reload would replace the app with the browser's own error page.
      if (!retried.delete(part) || !navigator.onLine) return;
      // The page saves what the user typed first, as before a language switch.
      void runBeforeAppReloadHooks().finally(() => window.location.reload());
    },
  };
}
