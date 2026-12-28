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

<!-- The words on a filter's button: its name, or "Owner: Nobody" in accent once it is set. -->
<template>
  <span
    class="inline-block max-w-60 truncate align-bottom"
    :class="value ? 'text-accent font-medium' : undefined"
    >{{ value ? t("alerts.incidents.v8.list.filterIs", { name, value }) : name }}</span
  >
</template>

<script setup lang="ts">
import { useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{ name: I18nText; value: I18nText | null }>();

const { t } = useI18nTyped();
</script>
