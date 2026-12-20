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
import { useI18nTyped } from "@/types/i18n";
import type { McpGrantRow } from "@/types/mcpOAuth";

defineProps<{ grant: Pick<McpGrantRow, "access" | "admin_read_only"> }>();

const { t } = useI18nTyped();
</script>

<template>
  <div class="flex min-w-0 flex-col">
    <span class="text-text-body truncate text-sm">
      {{ grant.access === "read" ? t("mcpOAuth.access.read") : t("mcpOAuth.access.role") }}
    </span>
    <span v-if="grant.admin_read_only" class="text-text-secondary truncate text-xs">
      {{ t("mcpOAuth.access.setByAdmin") }}
    </span>
  </div>
</template>
