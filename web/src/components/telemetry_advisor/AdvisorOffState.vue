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
  <OEmptyState
    size="block"
    illustration="data-scene"
    :title="t('telemetryAdvisor.off.title')"
    :description="t('telemetryAdvisor.off.description')"
    data-test="telemetry-advisor-off"
  >
    <template #actions>
      <div class="flex flex-col items-center gap-2">
        <OButton
          variant="primary"
          size="sm-action"
          :loading="update.isPending.value"
          :disabled="!config.can_edit"
          data-test="telemetry-advisor-enable"
          @click="enable"
        >
          {{ t("telemetryAdvisor.off.enable") }}
        </OButton>
        <OText variant="meta" as="p" data-test="telemetry-advisor-off-hint">
          {{ config.can_edit ? t("telemetryAdvisor.off.hint") : t("telemetryAdvisor.noEditRight") }}
        </OText>
      </div>
    </template>
  </OEmptyState>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { serverMessage, type AdvisorConfig } from "@/services/telemetry_advisor";
import { updateAdvisorConfigMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";

defineProps<{ config: AdvisorConfig }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const update = useMutation(() => updateAdvisorConfigMutation(orgId.value));

async function enable() {
  try {
    await update.mutateAsync({ enabled: true });
    analytics.track("telemetry_advisor_enabled");
    toast({ message: t("telemetryAdvisor.settings.savedFirstRun"), variant: "success" });
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.settings.saveFailed", {
        message: raw(serverMessage(error) ?? ""),
      }),
      variant: "error",
    });
  }
}
</script>
