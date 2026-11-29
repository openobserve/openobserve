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
 * useAiIcon — returns the theme-aware AI button icon src.
 *
 * Draws the assistant's Twin Spark (AssistantSpark.vue) with its light or dark Aurora gradient.
 *
 * Use in any component that renders an "Ask AI" button to keep the icon
 * consistent with the header AI button.
 *
 * Usage:
 *   const { aiIconSrc } = useAiIcon()
 *   <img :src="aiIconSrc" class="w-4 h-4 shrink-0" />
 */

import { computed } from "vue";
import { useThemeRevision } from "@/composables/useTheme";
import {
  AURORA_STOPS,
  TWIN_MAIN,
  TWIN_MINI,
} from "@/components/ai-assistant/common/AssistantSpark.vue";

const token = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// An <img> sits in inline buttons, which stay crisp like an inline AssistantSpark: no bloom, no motion.
const sparkDataUri = (): string => {
  const stops = AURORA_STOPS.map(
    (stop, i) =>
      `<stop offset="${stop.offset}" stop-color="${token(`--color-assistant-aurora-${i + 1}`)}"/>`,
  ).join("");
  const core = token("--color-assistant-core");
  const mini = token("--color-assistant-companion");
  const main = (paint: string) =>
    `<path d="${TWIN_MAIN}" fill="${paint}" stroke="${paint}" stroke-width="1.6" stroke-linejoin="round"/>`;
  const companion = `<path d="${TWIN_MINI}" fill="${mini}" stroke="${mini}" stroke-width="1.1" stroke-linejoin="round"/>`;
  return (
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" overflow="visible"><defs><linearGradient id="g" x1="7" y1="7" x2="21" y2="21" gradientUnits="userSpaceOnUse">${stops}</linearGradient><radialGradient id="c" cx="12.8" cy="12.8" r="5.6" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${core}"/><stop offset="0.45" stop-color="${core}" stop-opacity="0.45"/><stop offset="1" stop-color="${core}" stop-opacity="0"/></radialGradient></defs>${main("url(#g)")}<path d="${TWIN_MAIN}" fill="url(#c)"/>${companion}</svg>`,
    )
  );
};

export function useAiIcon() {
  const themeRevision = useThemeRevision();

  // An <img> cannot read CSS variables, so the token values are resolved per theme revision.
  const aiIconSrc = computed<string>(() => {
    void themeRevision.value;
    return sparkDataUri();
  });

  return { aiIconSrc };
}
