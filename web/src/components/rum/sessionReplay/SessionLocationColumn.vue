<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <div class="flex h-full min-w-0 flex-col justify-center gap-2 leading-tight">
    <div class="flex min-w-0 flex-nowrap items-center">
      <span
        v-if="flagEmoji"
        data-test="country-flag"
        :data-country-code="normalizedCountryCode"
        aria-hidden="true"
        class="me-1.5 inline-block shrink-0 text-sm leading-none"
        >{{ flagEmoji }}</span
      >
      <OTruncatedText as="div" class="text-xs">{{
        column.country || t("common.unknown")
      }}</OTruncatedText>
    </div>
    <div class="text-text-secondary flex min-w-0 flex-nowrap items-center text-xs">
      <template v-for="(part, index) in detailParts" :key="`${index}-${part}`">
        <OIcon
          v-if="index > 0"
          data-test="circle-icon"
          name="circle"
          size="xs"
          class="text-icon-color mx-1.5 shrink-0"
        />
        <OTruncatedText>{{ part }}</OTruncatedText>
      </template>
    </div>
  </div>
</template>
<script lang="ts" setup>
import { computed } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

const { t } = useI18nTyped();

const props = defineProps({
  column: {
    type: Object,
    required: true,
  },
});

const ISO_ALIASES: Record<string, string> = { UK: "GB" };
const REGIONAL_INDICATOR_A = 0x1f1e6;

const normalizedCountryCode = computed(() => {
  const code =
    typeof props.column.country_iso_code === "string"
      ? props.column.country_iso_code.trim().toUpperCase()
      : "";
  const mapped = ISO_ALIASES[code] ?? code;
  return /^[A-Z]{2}$/.test(mapped) ? mapped : "";
});

// Regional indicator symbols render ISO-3166 alpha-2 flags without bundling 4+ MB of SVG assets.
const flagEmoji = computed(() => {
  const code = normalizedCountryCode.value;
  if (!code) return "";
  return String.fromCodePoint(
    REGIONAL_INDICATOR_A + code.charCodeAt(0) - 65,
    REGIONAL_INDICATOR_A + code.charCodeAt(1) - 65,
  );
});

// Only render the parts that are actually known — no dangling separators.
const detailParts = computed(() => {
  const parts = [props.column.city, props.column.browser, props.column.os]
    .map((part) => (part || "").trim())
    .filter(Boolean);
  return parts.length ? parts : [t("common.unknown")];
});
</script>
