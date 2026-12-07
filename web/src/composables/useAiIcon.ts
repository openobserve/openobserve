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

/**
 * useAiIcon — returns the theme-aware AI icon src: the gradient sparkle on light, the light one on dark.
 * Use it in any "Ask AI" button so the icon matches the header AI button.
 */

import { computed } from "vue";

import { useTheme } from "@/composables/useTheme";
import { getImageURL } from "@/utils/zincutils";

export function useAiIcon() {
  const { isDark } = useTheme();

  const aiIconSrc = computed<string>(() =>
    isDark.value
      ? getImageURL("images/common/ai_icon_dark.svg")
      : getImageURL("images/common/ai_icon_gradient.svg"),
  );

  return { aiIconSrc };
}
