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
  <OFormSelect :options="options" />
</template>

<script setup lang="ts">
import { computed } from "vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import { useI18nTyped, raw } from "@/types/i18n";

const { t } = useI18nTyped();

// The value saved stays the bare operator; the label shows words and a one-character symbol.
const OPERATORS: [string, string, string][] = [
  [">", "gt", ">"],
  [">=", "gte", "≥"],
  ["<", "lt", "<"],
  ["<=", "lte", "≤"],
  ["=", "eq", "="],
  ["!=", "neq", "≠"],
];

const options = computed(() =>
  OPERATORS.map(([value, key, glyph]) => ({
    value,
    label: raw(`${t(`alerts.operatorWords.${key}`)} (${glyph})`),
  })),
);
</script>
