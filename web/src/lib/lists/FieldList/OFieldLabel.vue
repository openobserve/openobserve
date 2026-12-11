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
  <div class="o-field-label flex min-w-0 flex-1 items-center gap-1.5 py-1">
    <OIcon
      v-if="showTypeIcon"
      :name="getTypeIcon(field.type)"
      :label="typeLabel"
      size="xs"
      class="text-field-list-label-icon flex-shrink-0 opacity-60"
    >
      <OTooltip :content="typeLabel" side="top" />
    </OIcon>
    <OTooltip overflow-only :content="raw(field.label ?? field.name)" side="right">
      <span class="text-compact text-field-list-label-text min-w-0 flex-1 truncate leading-relaxed">
        {{ field.label ?? field.name }}
      </span>
    </OTooltip>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

interface Props {
  field: { name: string; label?: string; type?: string };
  showTypeIcon?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  showTypeIcon: false,
});

const { t } = useI18nTyped();

const NUMBER_TYPE = /^(u?int(8|16|32|64)?|float(16|32|64)?|decimal(32|64|128|256)?|double|number)$/;
const TIMESTAMP_TYPE = /^(timestamp|date(32|64)|time(32|64))$/;

type FieldKind = "text" | "number" | "boolean" | "timestamp";

// Arrow types can carry parameters, e.g. "Timestamp(Microsecond, None)" or "Decimal128(38, 10)".
function getFieldKind(type: string | undefined): FieldKind {
  const base = (type ?? "").toLowerCase().split("(")[0].trim();
  if (base === "boolean" || base === "bool") return "boolean";
  if (NUMBER_TYPE.test(base)) return "number";
  if (TIMESTAMP_TYPE.test(base)) return "timestamp";
  return "text";
}

const KIND_ICON: Record<FieldKind, string> = {
  text: "text-fields",
  number: "tag",
  boolean: "rule",
  timestamp: "schedule",
};

function getTypeIcon(type: string | undefined): string {
  return KIND_ICON[getFieldKind(type)];
}

const typeLabel = computed(() => {
  switch (getFieldKind(props.field.type)) {
    case "number":
      return t("common.typeNumber");
    case "boolean":
      return t("common.typeBoolean");
    case "timestamp":
      return t("common.typeTimestamp");
    default:
      return t("common.typeText");
  }
});
</script>
