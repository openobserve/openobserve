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

const LIVE = '[role="status"], [role="alert"], [aria-live]';

/** The live regions under `root` a screen reader announces: none in an aria-hidden subtree, and none under
 * `aria-busy`, which may hold a region's announcements until the busy state ends. */
export function liveRegions(root: Element): Element[] {
  return [root, ...root.querySelectorAll(LIVE)].filter(
    (el) =>
      el.matches(LIVE) && !el.closest('[aria-hidden="true"]') && !el.closest('[aria-busy="true"]'),
  );
}
