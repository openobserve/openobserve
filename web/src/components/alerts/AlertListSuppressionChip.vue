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

<!-- Marks an alert that carries a "Suppress When" rule; hover reads the rule. -->
<template>
  <span
    v-if="hasRule"
    class="rounded-default focus-visible:outline-accent/40 inline-flex shrink-0 outline-none focus-visible:outline-2"
    tabindex="0"
    role="img"
    :aria-label="text"
  >
    <OTag variant="default-soft" size="sm" icon="filter-alt" :label="raw('')" />
    <OTooltip side="bottom" :content="text" />
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { suppressionFromWire, suppressionSummary } from "@/utils/alerts/suppression";
import type { SuppressionItem } from "@/ts/interfaces/alert";

const props = withDefaults(
  defineProps<{
    hasRule: boolean;
    /** The stored rule, when the list carries it; without it the chip says only that a rule exists. */
    suppression?: unknown;
    /** Name of an alert or folder id the rule references, when the page knows it. */
    nameOf?: (id: string) => string | undefined;
  }>(),
  { suppression: undefined, nameOf: () => undefined },
);

const { t } = useI18nTyped();

const text = computed(() => {
  const form = suppressionFromWire(props.suppression);
  const ids = (item: SuppressionItem) =>
    Object.values(item.args).filter((v): v is string => typeof v === "string" && !!v);
  const resolvable = form?.items.every((item) => ids(item).every((id) => !!props.nameOf(id)));
  if (!form || !resolvable) return t("alerts.suppressWhen.list.chip");
  return (
    suppressionSummary(
      form,
      { functions: [], nameOf: (item) => ids(item).map((id) => props.nameOf(id))[0] },
      t,
    ) ?? t("alerts.suppressWhen.list.chip")
  );
});
</script>
