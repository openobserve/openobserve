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

<script setup lang="ts">
import OTag from "@/lib/core/Badge/OTag.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { RichCardHostingCoverage } from "./types";

defineProps<{ items: RichCardHostingCoverage[] }>();

const { t } = useI18nTyped();

const VARIANT: Record<RichCardHostingCoverage["state"], BadgeVariant> = {
  yes: "success-soft",
  no: "default-soft",
  optional: "primary-soft",
};
const why = (c: RichCardHostingCoverage): I18nText => (c.whyKey ? t(c.whyKey) : (c.why ?? raw("")));
// The state rides in the text too, so the row reads without colour.
const text = (c: RichCardHostingCoverage): I18nText => {
  const label = c.labelKey ? t(c.labelKey) : (c.label ?? raw(""));
  if (c.state === "optional") return t("ingestion.setupCard.coverageOptional", { signal: label });
  return raw(`${c.state === "yes" ? "✓" : "✗"} ${label}`);
};
</script>

<template>
  <div class="flex flex-wrap gap-1.5" data-test="setup-card-coverage">
    <OTag
      v-for="c in items"
      :key="c.id"
      :variant="VARIANT[c.state]"
      size="sm"
      :title="why(c)"
      :data-test="`setup-card-coverage-${c.id}`"
      :data-state="c.state"
    >
      {{ text(c) }}
    </OTag>
  </div>
</template>
