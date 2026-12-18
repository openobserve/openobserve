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
  <OTag
    v-if="isRedactionSet(orgId, finding)"
    variant="success-soft"
    size="sm"
    data-test="telemetry-advisor-sensitive-redaction-set"
  >
    {{ t("telemetryAdvisor.sensitive.redactionSet") }}
    <OTooltip side="left" :content="t('telemetryAdvisor.sensitive.redactionSetHelp')" />
  </OTag>
  <OButton
    v-else
    variant="outline"
    size="xs"
    data-test="o2-table-row-action-redact"
    @click.stop="emit('redact')"
  >
    {{ t("regex_patterns.redact") }}
  </OButton>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useOrgId } from "@/composables/query";
import { useI18nTyped } from "@/types/i18n";
import type { FindingView } from "@/services/telemetry_advisor";
import { isRedactionSet } from "./advisorRedactionMarks";

defineProps<{ finding: FindingView }>();
const emit = defineEmits<{ redact: [] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
</script>
