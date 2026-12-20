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
import { useI18nTyped } from "@/types/i18n";
import type { McpAppClass } from "@/types/mcpOAuth";

defineProps<{ appClass: McpAppClass }>();

const { t } = useI18nTyped();
</script>

<template>
  <OTag
    size="sm"
    variant="default-soft"
    :icon="appClass === 'web' ? 'public' : 'computer'"
    :label="appClass === 'web' ? t('mcpOAuth.appClass.web') : t('mcpOAuth.appClass.local')"
    data-test="mcp-oauth-type"
  />
</template>
