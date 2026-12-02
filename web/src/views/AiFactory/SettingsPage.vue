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

<!--
  AI Factory settings: the one settings document (site, tenants and their
  mapping rules, diagnosis thresholds, rate cards, SLAs). Saved as a whole with
  PUT; a 400 shows the server's message, which names the offending field.
-->
<template>
  <AiFactoryPageChrome
    title-data-test="ai-factory-settings-title"
    :range="range"
    :scope-controls="false"
    :tenant="tenant"
  >
    <div
      v-if="draft"
      class="flex max-w-5xl flex-col gap-4 pt-3 pb-24"
      data-test="ai-factory-settings"
    >
      <p class="text-text-secondary text-sm">{{ t("aiFactory.settings.intro") }}</p>

      <OInlineNotice
        v-if="saveError"
        variant="error"
        wrap
        :text="raw(saveError)"
        data-test="ai-factory-settings-error"
      />

      <OCard>
        <OCardSection>
          <h3 class="text-text-heading mb-2 text-sm font-semibold">
            {{ t("aiFactory.settings.site.title") }}
          </h3>
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
            <OInput
              v-model="draft.site.name"
              :label="t('aiFactory.settings.site.name')"
              data-test="ai-factory-site-name"
            />
            <OInput
              v-model="draft.site.site_meter_id"
              :label="t('aiFactory.settings.site.meter')"
              data-test="ai-factory-site-meter"
            />
            <OInput
              :model-value="formatList(draft.site.cooling_meter_ids)"
              :label="t('aiFactory.settings.site.cooling')"
              :help-text="t('aiFactory.settings.site.coolingHelp')"
              data-test="ai-factory-site-cooling"
              @update:model-value="(v) => (draft!.site.cooling_meter_ids = parseList(String(v)))"
            />
            <OInput
              type="number"
              :model-value="draft.site.energy_price_per_kwh ?? ''"
              :label="t('aiFactory.settings.site.price')"
              data-test="ai-factory-site-price"
              @update:model-value="(v) => (draft!.site.energy_price_per_kwh = numberOrNull(v))"
            />
            <OInput
              v-model="draft.site.currency"
              :label="t('aiFactory.settings.site.currency')"
              data-test="ai-factory-site-currency"
            />
          </div>
        </OCardSection>
      </OCard>

      <OCard>
        <OCardSection>
          <h3 class="text-text-heading mb-2 text-sm font-semibold">
            {{ t("aiFactory.settings.tenants.title") }}
          </h3>
          <div
            v-for="(tenantRow, ti) in draft.tenants"
            :key="ti"
            class="border-border-default rounded-default mb-3 flex flex-col gap-2 border p-3"
            :data-test="`ai-factory-tenant-row-${ti}`"
          >
            <div class="flex items-end gap-3">
              <OInput v-model="tenantRow.id" :label="t('aiFactory.settings.tenants.id')" />
              <OInput
                v-model="tenantRow.display_name"
                :label="t('aiFactory.settings.tenants.displayName')"
              />
              <OSelect
                :model-value="tenantRow.reservation ?? 'reserved'"
                :options="reservationOptions"
                :label="t('aiFactory.settings.tenants.reservation')"
                :searchable="false"
                @update:model-value="(v) => (tenantRow.reservation = v as Reservation)"
              />
              <OButton variant="ghost-destructive" size="sm" @click="draft.tenants.splice(ti, 1)">{{
                t("aiFactory.common.remove")
              }}</OButton>
            </div>
            <div v-for="(rule, ri) in tenantRow.rules" :key="ri" class="flex items-end gap-3">
              <OSelect
                v-model="rule.kind"
                :options="ruleKindOptions"
                :label="t('aiFactory.settings.tenants.ruleKind')"
                :searchable="false"
              />
              <OInput
                :model-value="formatList(rule.values)"
                :label="t('aiFactory.settings.tenants.ruleValues')"
                @update:model-value="(v) => (rule.values = parseList(String(v)))"
              />
              <OButton
                variant="ghost-destructive"
                size="sm"
                @click="tenantRow.rules.splice(ri, 1)"
                >{{ t("aiFactory.common.remove") }}</OButton
              >
            </div>
            <OButton
              variant="ghost-primary"
              size="xs"
              class="self-start"
              @click="tenantRow.rules.push(blankRule())"
              >{{ t("aiFactory.settings.tenants.addRule") }}</OButton
            >
          </div>
          <OButton
            variant="outline"
            size="sm"
            data-test="ai-factory-add-tenant"
            @click="draft.tenants.push(blankTenant())"
            >{{ t("aiFactory.settings.tenants.addTenant") }}</OButton
          >
        </OCardSection>
      </OCard>

      <OCard>
        <OCardSection>
          <h3 class="text-text-heading mb-2 text-sm font-semibold">
            {{ t("aiFactory.settings.thresholds.title") }}
          </h3>
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2" data-test="ai-factory-thresholds">
            <OInput
              v-for="key in thresholdKeys"
              :key="key"
              type="number"
              :model-value="draft.thresholds[key] ?? ''"
              :label="raw(key)"
              :help-text="raw(help[key] ?? '')"
              :data-test="`ai-factory-threshold-${key}`"
              @update:model-value="(v) => setThreshold(key, v)"
            />
          </div>
        </OCardSection>
      </OCard>

      <OCard>
        <OCardSection>
          <h3 class="text-text-heading mb-2 text-sm font-semibold">
            {{ t("aiFactory.settings.rateCards.title") }}
          </h3>
          <div
            v-for="(card, ci) in draft.rate_cards"
            :key="ci"
            class="mb-2 flex items-end gap-3"
            :data-test="`ai-factory-rate-card-${ci}`"
          >
            <OInput v-model="card.gpu_model" :label="t('aiFactory.settings.rateCards.gpuModel')" />
            <OSelect
              v-model="card.reservation"
              :options="reservationOptions"
              :label="t('aiFactory.settings.rateCards.reservation')"
              :searchable="false"
            />
            <OInput
              type="number"
              :model-value="card.price_per_gpu_hour ?? undefined"
              :label="t('aiFactory.settings.rateCards.price')"
              @update:model-value="(v) => (card.price_per_gpu_hour = numberOrNull(v))"
            />
            <OButton
              variant="ghost-destructive"
              size="sm"
              @click="draft.rate_cards.splice(ci, 1)"
              >{{ t("aiFactory.common.remove") }}</OButton
            >
          </div>
          <OButton
            variant="outline"
            size="sm"
            data-test="ai-factory-add-rate-card"
            @click="draft.rate_cards.push(blankRateCard())"
            >{{ t("aiFactory.settings.rateCards.add") }}</OButton
          >
        </OCardSection>
      </OCard>

      <OCard>
        <OCardSection>
          <h3 class="text-text-heading mb-2 text-sm font-semibold">
            {{ t("aiFactory.settings.slas.title") }}
          </h3>
          <div
            v-for="(sla, si) in draft.slas"
            :key="si"
            class="mb-3 flex flex-wrap items-end gap-3"
            :data-test="`ai-factory-sla-${si}`"
          >
            <OSelect
              v-model="sla.tenant_id"
              :options="tenantOptions"
              :label="t('aiFactory.settings.slas.tenant')"
              :searchable="false"
            />
            <OSelect
              v-model="sla.kind"
              :options="slaKindOptions"
              :label="t('aiFactory.settings.slas.kind')"
              :searchable="false"
            />
            <OInput
              type="number"
              :model-value="sla.target ?? undefined"
              :label="t('aiFactory.settings.slas.target')"
              @update:model-value="(v) => (sla.target = numberOrNull(v))"
            />
            <OSelect
              v-model="sla.period"
              :options="periodOptions"
              :label="t('aiFactory.settings.slas.period')"
              :searchable="false"
            />
            <OInput
              type="number"
              :model-value="sla.credit_pct_per_point ?? undefined"
              :label="t('aiFactory.settings.slas.creditPerPoint')"
              @update:model-value="(v) => (sla.credit_pct_per_point = numberOrNull(v))"
            />
            <OInput
              type="number"
              :model-value="sla.max_credit_pct ?? undefined"
              :label="t('aiFactory.settings.slas.maxCredit')"
              @update:model-value="(v) => (sla.max_credit_pct = numberOrNull(v))"
            />
            <OButton variant="ghost-destructive" size="sm" @click="draft.slas.splice(si, 1)">{{
              t("aiFactory.common.remove")
            }}</OButton>
          </div>
          <OButton
            variant="outline"
            size="sm"
            data-test="ai-factory-add-sla"
            @click="draft.slas.push(blankSla(draft.tenants[0]?.id))"
            >{{ t("aiFactory.settings.slas.add") }}</OButton
          >
        </OCardSection>
      </OCard>

      <div
        class="bg-surface-base border-border-default sticky bottom-0 flex items-center gap-2 border-t py-3"
      >
        <OButton
          variant="primary"
          :loading="saving"
          :disabled="!moneyComplete"
          data-test="ai-factory-settings-save"
          @click="save"
          >{{ t("aiFactory.common.save") }}</OButton
        >
        <OButton
          variant="ghost"
          :disabled="saving"
          data-test="ai-factory-settings-reset"
          @click="resetDraft"
          >{{ t("aiFactory.common.reset") }}</OButton
        >
      </div>
    </div>
    <OInlineNotice
      v-else-if="settingsQuery.error.value"
      variant="error"
      :text="t('aiFactory.common.loadFailed')"
      :action-label="t('aiFactory.common.retry')"
      @action="settingsQuery.refetch()"
    />
    <OSpinner v-else />
  </AiFactoryPageChrome>
</template>

<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";

import AiFactoryPageChrome from "@/components/aiFactory/AiFactoryPageChrome.vue";
import { useAiFactoryScope } from "@/composables/aiFactory/useAiFactoryScope";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import aiFactoryService, { type AiFactorySettings, type Reservation } from "@/services/ai_factory";
import { aiFactoryKeys, aiFactorySettingsQuery } from "@/services/ai_factory.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  blankRateCard,
  blankRule,
  blankSla,
  blankTenant,
  formatList,
  numberOrNull,
  parseList,
  settingsErrorMessage,
  toSettingsDocument,
} from "@/utils/aiFactory/settings";

defineOptions({ name: "AiFactorySettingsPage" });

const { t } = useI18nTyped();
const queryClient = useQueryClient();
const { orgId, range, tenant } = useAiFactoryScope();

const settingsQuery = useQuery(() => ({
  ...aiFactorySettingsQuery(orgId.value),
  enabled: !!orgId.value,
}));

const draft = ref<AiFactorySettings | null>(null);
const saveError = ref("");

const help = computed(() => settingsQuery.data.value?.threshold_help ?? {});
const thresholdKeys = computed(() => Object.keys(draft.value?.thresholds ?? {}));

const resetDraft = () => {
  saveError.value = "";
  draft.value = settingsQuery.data.value ? toSettingsDocument(settingsQuery.data.value) : null;
};

watch(() => settingsQuery.data.value, resetDraft, { immediate: true });

const setThreshold = (key: string, value: string | number) => {
  const n = numberOrNull(value);
  if (draft.value && n !== null) draft.value.thresholds[key] = n;
};

const option = (value: string, key: string) => ({ value, label: t(key) });
const ruleKindOptions = computed(() =>
  ["slurm_account", "slurm_partition", "k8s_namespace", "host_set"].map((k) =>
    option(k, `aiFactory.settings.tenants.kinds.${k}`),
  ),
);
const reservationOptions = computed(() =>
  ["reserved", "on_demand", "spot"].map((k) =>
    option(k, `aiFactory.settings.rateCards.reservations.${k}`),
  ),
);
const slaKindOptions = computed(() =>
  ["training_tokens_per_s", "generated_tokens_per_s"].map((k) =>
    option(k, `aiFactory.settings.slas.kinds.${k}`),
  ),
);
const periodOptions = computed(() =>
  ["day", "week", "month"].map((k) => option(k, `aiFactory.settings.slas.periods.${k}`)),
);
const tenantOptions = computed(() =>
  (draft.value?.tenants ?? []).map((row) => ({
    value: row.id,
    label: raw(row.display_name || row.id),
  })),
);

const mutation = useMutation({
  mutationFn: (document: AiFactorySettings) =>
    aiFactoryService.putSettings(orgId.value, document).then((res) => res.data),
  onSuccess: async () => {
    saveError.value = "";
    toast({ variant: "success", message: t("aiFactory.common.saved") });
    // Settings feed every read (money, tenants, thresholds), so drop them all.
    await queryClient.invalidateQueries({ queryKey: aiFactoryKeys.all(orgId.value) });
  },
  onError: (error) => {
    saveError.value = settingsErrorMessage(error) || t("aiFactory.settings.validation");
  },
});
const saving = computed(() => mutation.isPending.value);

const moneyComplete = computed(
  () =>
    draft.value === null ||
    (draft.value.rate_cards.every((c) => c.price_per_gpu_hour !== null) &&
      draft.value.slas.every(
        (s) => s.target !== null && s.credit_pct_per_point !== null && s.max_credit_pct !== null,
      )),
);

const save = () => {
  if (draft.value && moneyComplete.value) mutation.mutate(draft.value);
};
</script>
