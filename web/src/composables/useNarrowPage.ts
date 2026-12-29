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

import { computed, type ComputedRef } from "vue";

import useBreakpoint from "@/composables/useBreakpoint";
import { useMainWidth } from "@/composables/useMainWidth";

/** Mirrors the `@max-4xl/page` variant, so JS-driven layout switches with the CSS. */
export const NARROW_PAGE_PX = 896;

/** Below `lg`, or a laptop whose open assistant leaves the page a tablet's width. */
export default function useNarrowPage(): ComputedRef<boolean> {
  const { lgUp } = useBreakpoint();
  const mainWidthPx = useMainWidth();
  return computed(
    () => !lgUp.value || (mainWidthPx.value > 0 && mainWidthPx.value < NARROW_PAGE_PX),
  );
}
