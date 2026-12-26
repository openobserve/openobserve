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

import type { Ref } from "vue";

interface ResizeByKeyOptions {
  min: number;
  max: number;
  step: number;
  /** The arrow that shrinks the pane, then the one that grows it. */
  keys: [string, string];
}

/** Keyboard counterpart of a useResizer drag, for the separator that owns `size`. */
export function resizeByKey(event: KeyboardEvent, size: Ref<number>, options: ResizeByKeyOptions) {
  const { min, max, step, keys } = options;
  const next =
    event.key === keys[0]
      ? size.value - step
      : event.key === keys[1]
        ? size.value + step
        : event.key === "Home"
          ? min
          : event.key === "End"
            ? max
            : null;
  if (next === null) return;
  event.preventDefault();
  // Up and Down are also the trace's page-wide span shortcuts.
  event.stopPropagation();
  size.value = Math.max(min, Math.min(max, next));
}
