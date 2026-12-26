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
  <OPageLayout
    :back="{
      label: backToGaps ? t('modelPricing.unpriced.title') : t('modelPricing.header'),
      onClick: goBack,
      dataTest: 'model-pricing-editor-back-btn',
    }"
    :title="headerTitle"
    bleed
  >
    <template #title>
      <span data-test="model-pricing-editor-title">{{ headerTitle }}</span>
    </template>

    <!-- Form Body -->
    <OForm :form="form" v-slot="{ isSubmitting }" class="flex min-h-0 flex-1 flex-col">
      <ConstrainedPage size="md" align="left" :padded="false" class="min-h-0 flex-1">
        <div
          class="flex flex-col gap-6 px-3 py-3"
          :inert="isLoadingModel || undefined"
          :aria-busy="isLoadingModel ? 'true' : undefined"
          data-test="model-pricing-editor-form-body"
        >
          <OFormSection
            variant="plain"
            :title="t('modelPricing.modelDetails')"
            :info="t('modelPricing.modelDetailsDesc')"
          >
            <div class="flex flex-row gap-4 max-md:flex-col max-md:gap-2">
              <div class="flex-1">
                <OFormInput
                  name="name"
                  :label="t('modelPricing.modelNameField')"
                  :placeholder="t('modelPricing.modelNamePlaceholder', { example: raw('GPT-4o') })"
                  data-test="model-pricing-name-input"
                >
                  <template #tooltip>
                    <OTooltip
                      side="right"
                      max-width="18.75rem"
                      :content="t('modelPricing.modelNameTooltip')"
                    />
                  </template>
                </OFormInput>
              </div>
              <div class="flex flex-1 items-end gap-1">
                <div class="flex-1">
                  <OFormInput
                    name="match_pattern"
                    :label="t('modelPricing.matchPatternField')"
                    :placeholder="
                      t('modelPricing.matchPatternPlaceholder', { example: raw('gpt-4.*') })
                    "
                    data-test="model-pricing-pattern-input"
                  >
                    <template #tooltip>
                      <OTooltip
                        side="right"
                        max-width="18.75rem"
                        :content="t('modelPricing.matchPatternTooltip')"
                      />
                    </template>
                  </OFormInput>
                </div>
                <OButton
                  variant="ghost"
                  size="icon-xs-sq"
                  class="text-theme-accent opacity-50 hover:opacity-100"
                  data-test="model-pricing-pattern-examples-btn"
                  @click="showExamples = true"
                >
                  <OIcon name="lightbulb-outline" size="xs" />
                  <OTooltip
                    side="top"
                    align="end"
                    :side-offset="4"
                    :content="t('modelPricing.patternExamplesBtn')"
                  />
                </OButton>
              </div>
            </div>
            <!-- Known models the pattern would price if saved -->
            <div
              v-if="capturedPreview.pattern"
              class="mt-2 flex flex-col gap-2"
              data-test="model-pricing-captured-models"
            >
              <OText variant="meta" class="text-2xs block">
                {{ t("modelPricing.capturedModelsTitle") }}
              </OText>
              <div v-if="capturedPreview.models.length" class="flex flex-wrap gap-1.5">
                <OTag
                  v-for="m in visibleCapturedModels"
                  :key="m.model_name"
                  :variant="m.primary ? 'default-soft' : 'warning-soft'"
                  :data-test="`model-pricing-captured-${m.model_name}`"
                >
                  {{ m.model_name }}
                  <OTooltip side="top" :content="capturedTooltip(m)" />
                </OTag>
                <OTag v-if="hiddenCapturedCount" variant="default-soft">
                  {{ t("modelPricing.capturedModelsMore", { count: hiddenCapturedCount }) }}
                </OTag>
              </div>
              <OText v-else variant="meta" class="text-2xs block">
                {{ t("modelPricing.capturedModelsEmpty") }}
              </OText>
              <OBanner
                v-if="otherCapturedModels.length"
                variant="warning"
                icon="warning"
                data-test="model-pricing-captured-warning"
                :content="
                  t('modelPricing.capturedOtherModelsWarning', {
                    count: otherCapturedModels.length,
                    example: raw('^gpt-4o$'),
                  })
                "
              />
            </div>
          </OFormSection>

          <!-- Pattern Examples Dialog -->
          <ODialog
            data-test="model-pricing-editor-examples-dialog"
            v-model:open="showExamples"
            size="sm"
            :title="t('modelPricing.patternExamplesTitle')"
            :sub-title="t('modelPricing.patternExamplesDesc')"
          >
            <OTable
              :data="patternExamples"
              :columns="patternExampleColumns"
              row-key="match_pattern"
              pagination="none"
              sorting="none"
              selection="none"
              :show-global-filter="false"
              :default-columns="false"
              :fill-height="false"
              :sticky-header="false"
              dense
            >
              <template #cell-name="{ row }">
                <OText variant="body-strong" class="text-xs">{{ row.name }}</OText>
              </template>
              <!-- Not `copyable`: navigator.clipboard fails on HTTP and inside the focus trap. -->
              <template #cell-match_pattern="{ row }">
                <OCode truncate>{{ row.match_pattern }}</OCode>
              </template>
              <template #cell-actions="{ row }">
                <OButton
                  variant="ghost"
                  size="icon-xs-sq"
                  :icon-left="copiedPattern === row.match_pattern ? 'check' : 'content-copy'"
                  :aria-label="t('modelPricing.copyPattern')"
                  :data-test="`model-pricing-example-copy-btn-${row.name}`"
                  @click="copyPattern(row.match_pattern)"
                >
                  <OTooltip
                    :side-offset="4"
                    :content="
                      copiedPattern === row.match_pattern
                        ? t('modelPricing.copied')
                        : t('modelPricing.copyPattern')
                    "
                  />
                </OButton>
              </template>
            </OTable>
          </ODialog>

          <OFormSection variant="plain" :title="t('modelPricing.pricingTiers')">
            <template #actions>
              <OPopover
                v-model:open="tiersHintOpen"
                side="bottom"
                align="start"
                :aria-label="t('modelPricing.aboutPricingTiers')"
              >
                <template #trigger>
                  <OButton
                    variant="ghost"
                    size="xs"
                    icon-left="info-outline"
                    data-test="model-pricing-tiers-hint-trigger"
                  >
                    <span class="max-md:sr-only">{{ t("modelPricing.aboutPricingTiers") }}</span>
                  </OButton>
                </template>
                <p
                  class="w-96 max-w-[calc(100vw-1.5rem)] p-3 leading-5"
                  data-test="model-pricing-tiers-hint"
                >
                  <OText variant="meta">{{ t("modelPricing.pricingTiersDesc") }}</OText>
                </p>
              </OPopover>
            </template>

            <div class="flex flex-col gap-3">
              <div
                v-for="(tier, idx) in formTiers"
                :key="idx"
                class="border-border-default flex flex-col gap-3 not-first:border-t not-first:pt-3"
              >
                <!-- Tier Header -->
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span
                      class="tier-name-label text-text-secondary shrink-0 text-xs font-medium whitespace-nowrap"
                      >{{ t("modelPricing.tierName") }}</span
                    >
                    <OFormInput
                      :name="`tiers[${idx}].name`"
                      :placeholder="t('modelPricing.tierNamePlaceholder')"
                      :data-test="`model-pricing-tier-name-input-${idx}`"
                    />
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <OButton
                      :aria-label="t('common.remove')"
                      v-if="idx > 0"
                      variant="outline-destructive"
                      size="icon"
                      type="button"
                      :data-test="`model-pricing-tier-remove-btn-${idx}`"
                      @click="removeTier(idx)"
                    >
                      <OIcon name="delete" size="sm" />
                    </OButton>
                  </div>
                </div>

                <!-- Tier Body -->
                <div class="tier-body flex flex-col gap-3">
                  <div
                    v-if="idx > 0"
                    class="flex flex-col gap-2"
                    :data-test="`model-pricing-tier-filter-${idx}`"
                  >
                    <div class="flex items-center gap-1">
                      <OText variant="section">
                        {{ t("modelPricing.applyTierWhen") }}
                      </OText>
                      <span
                        tabindex="0"
                        role="img"
                        class="text-text-secondary inline-flex items-center"
                        :aria-label="t('modelPricing.attributeRulesDesc')"
                      >
                        <OIcon name="info-outline" size="sm" />
                        <OTooltip
                          :content="t('modelPricing.attributeRulesDesc')"
                          max-width="20rem"
                        />
                      </span>
                    </div>
                    <FilterBuilder
                      profile="model-pricing"
                      :model-value="tierFilter(tier)"
                      :fields="tierFilterFields(tier)"
                      :data-test="`model-pricing-tier-filter-builder-${idx}`"
                      @update:model-value="(next) => setTierFilter(idx, next)"
                    />
                    <div
                      v-if="tierFilterErrors(idx).length"
                      class="text-input-error-text mt-1 flex flex-col text-xs"
                      role="alert"
                      :data-test="`model-pricing-tier-filter-errors-${idx}`"
                    >
                      <span v-for="message in tierFilterErrors(idx)" :key="message">{{
                        message
                      }}</span>
                    </div>
                  </div>

                  <!-- Recurring UTC time windows (non-default tiers only). Used by
                       providers that bill peak / off-peak rates, e.g. DeepSeek. -->
                  <div v-if="idx > 0 && tierWindows(tier).length" class="flex flex-col gap-2">
                    <div class="flex items-center gap-1">
                      <OText variant="section">
                        {{ t("modelPricing.timeWindows") }}
                      </OText>
                      <span
                        tabindex="0"
                        role="img"
                        class="text-text-secondary inline-flex items-center"
                        :aria-label="t('modelPricing.timeWindowsDesc')"
                      >
                        <OIcon name="info-outline" size="sm" />
                        <OTooltip :content="t('modelPricing.timeWindowsDesc')" max-width="20rem" />
                      </span>
                    </div>
                    <!-- Key by INDEX to match the index-based field names — see the
                         price-row comment below for why a stable-id key breaks binding. -->
                    <div v-for="(win, winIdx) in tierWindows(tier)" :key="winIdx" class="py-0.5">
                      <div class="flex flex-nowrap items-end gap-2 max-md:flex-wrap">
                        <div class="w-35 shrink-0">
                          <OFormTime
                            :name="`tiers[${idx}].utc_windows[${winIdx}].start`"
                            :label="t('modelPricing.timeWindowFrom')"
                            format24
                            :data-test="`model-pricing-tier-window-start-${idx}-${winIdx}`"
                          />
                        </div>
                        <div class="w-35 shrink-0">
                          <OFormTime
                            :name="`tiers[${idx}].utc_windows[${winIdx}].end`"
                            :label="t('modelPricing.timeWindowTo')"
                            format24
                            :data-test="`model-pricing-tier-window-end-${idx}-${winIdx}`"
                          />
                        </div>
                        <div class="flex h-8.5 items-center gap-2">
                          <OButton
                            variant="outline-destructive"
                            size="icon"
                            type="button"
                            :data-test="`model-pricing-tier-window-remove-btn-${idx}-${winIdx}`"
                            @click="removeWindow(idx, winIdx)"
                          >
                            <OIcon name="delete" size="sm" />
                            <OTooltip
                              :side-offset="4"
                              :content="t('modelPricing.removeTimeWindow')"
                            />
                          </OButton>
                          <span
                            v-if="windowWraps(win)"
                            class="text-2xs text-text-secondary whitespace-nowrap"
                            :data-test="`model-pricing-tier-window-wrap-hint-${idx}-${winIdx}`"
                          >
                            {{ t("modelPricing.timeWindowWrapsHint") }}
                          </span>
                        </div>
                      </div>
                      <!-- The same window in the viewer's timezone -->
                      <div
                        v-if="windowLocalHint(win)"
                        class="text-2xs text-text-secondary mt-1"
                        :data-test="`model-pricing-tier-window-local-hint-${idx}-${winIdx}`"
                      >
                        {{ t("modelPricing.localTimeHint", { range: windowLocalHint(win) }) }}
                      </div>
                    </div>
                    <!-- Live 24h preview of the hours the tier covers -->
                    <UtcHoursBar
                      v-if="parsedTierWindows(tier).length"
                      class="mt-3"
                      :windows="parsedTierWindows(tier)"
                      :data-test="`model-pricing-tier-window-bar-${idx}`"
                    />
                  </div>

                  <!-- Add a restriction to a non-default tier -->
                  <div v-if="idx > 0" class="flex flex-wrap items-center gap-2">
                    <OButton
                      variant="outline"
                      size="sm-action"
                      type="button"
                      :data-test="`model-pricing-tier-add-window-btn-${idx}`"
                      @click="addWindow(idx)"
                    >
                      {{ t("modelPricing.addTimeWindow") }}
                    </OButton>
                    <div class="ms-auto flex shrink-0 items-end gap-1">
                      <div class="w-30">
                        <OFormInput
                          :name="`tiers[${idx}].priority`"
                          :label="t('modelPricing.tierPriority')"
                          type="number"
                          :data-test="`model-pricing-tier-priority-input-${idx}`"
                        />
                      </div>
                      <!-- OFormInput's label only hosts a tooltip icon, so the popover trigger sits beside the input. -->
                      <div class="flex h-8.5 items-center">
                        <OPopover
                          :open="priorityHintOpenIdx === idx"
                          side="bottom"
                          align="end"
                          :aria-label="t('modelPricing.aboutTierPriority')"
                          @update:open="
                            (open: boolean) => (priorityHintOpenIdx = open ? idx : null)
                          "
                        >
                          <template #trigger>
                            <OButton
                              variant="ghost"
                              size="icon-xs-sq"
                              icon-left="info-outline"
                              :aria-label="t('modelPricing.aboutTierPriority')"
                              :data-test="`model-pricing-tier-priority-hint-trigger-${idx}`"
                            />
                          </template>
                          <p
                            class="w-96 max-w-[calc(100vw-1.5rem)] p-3 leading-5"
                            :data-test="`model-pricing-tier-priority-hint-${idx}`"
                          >
                            <OText variant="meta">{{ t("modelPricing.tierPriorityHint") }}</OText>
                          </p>
                        </OPopover>
                      </div>
                    </div>
                  </div>

                  <!-- Quick Setup -->
                  <div class="flex flex-wrap items-center gap-2">
                    <OText variant="section">{{ t("modelPricing.quickSetup") }}</OText>
                    <OButton
                      v-for="tpl in usageTemplates"
                      :key="tpl.name"
                      variant="pricing-chip"
                      type="button"
                      :active="isTemplateActive(idx, tpl.keys)"
                      class="h-auto! gap-1.5! rounded-full! px-3.5! py-1.25! text-xs! font-medium!"
                      :data-test="`model-pricing-tier-template-btn-${idx}-${tpl.name.toLowerCase()}`"
                      @click="applyTemplate(idx, tpl.keys)"
                      :aria-keyshortcuts="isTemplateActive(idx, tpl.keys) ? 'Delete' : undefined"
                      @keydown.delete.prevent="
                        isTemplateActive(idx, tpl.keys) && clearTemplate(idx, tpl.keys)
                      "
                    >
                      <template #icon-left>
                        <span
                          class="pricing-chip-dot inline-block h-1.75 w-1.75 shrink-0 rounded-full"
                          :style="{ background: tpl.color }"
                        />
                      </template>
                      {{ tpl.name }}
                      <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse target inside the button; Delete or Backspace on the focused button clears the template -->
                      <span
                        v-if="isTemplateActive(idx, tpl.keys)"
                        class="ms-0.5 text-sm leading-none opacity-75 hover:opacity-100"
                        @click.stop="clearTemplate(idx, tpl.keys)"
                      >
                        {{ "×" }}</span
                      >
                    </OButton>
                  </div>

                  <!-- Price Table -->
                  <div>
                    <div class="mb-2">
                      <OText variant="label">{{ t("modelPricing.tokenPrices") }}</OText>
                      <OText variant="meta"> {{ t("modelPricing.tokenPricesUnit") }}</OText>
                    </div>

                    <div class="price-table overflow-hidden max-lg:overflow-x-auto">
                      <!-- Column headers (only when rows exist) -->
                      <div
                        v-if="tier.prices.length"
                        class="price-table-head text-2xs text-text-secondary grid grid-cols-[1fr_10rem_auto] gap-2 py-1.5 font-semibold tracking-[0.01em] max-lg:grid-cols-[1fr_6rem_auto]"
                      >
                        <span>{{ t("modelPricing.usageKeyCol") }}</span>
                        <span>{{ t("modelPricing.colPrice") }}</span>
                        <span></span>
                      </div>

                      <!-- Existing rows — form-owned (tiers[i].prices[j]); value
                         is held PER-MILLION so it binds directly. -->
                      <!-- Key by INDEX (matching the index-based field names): a
                         stable-id key makes Vue reuse+reorder row components on a
                         middle delete, but each field's `form.Field` binds to its
                         `name` at creation and does NOT re-bind when the name
                         shifts — so reused rows would show stale (shifted) values.
                         Index keys keep each position's name fixed. -->
                      <div
                        v-for="(_entry, entryIdx) in tier.prices"
                        :key="entryIdx"
                        class="price-row grid grid-cols-[1fr_10rem_auto] items-start gap-2 py-0.5 max-lg:grid-cols-[1fr_6rem_auto]"
                      >
                        <OFormInput
                          :name="`tiers[${idx}].prices[${entryIdx}].key`"
                          :placeholder="
                            t('modelPricing.usageKeyPlaceholder', {
                              example: raw('input'),
                            })
                          "
                          :data-test="`model-pricing-price-key-input-${idx}-${entryIdx}`"
                        />
                        <OFormInput
                          :name="`tiers[${idx}].prices[${entryIdx}].value`"
                          type="number"
                          :min="0"
                          step="0.01"
                          :placeholder="raw('0.00')"
                          :data-test="`model-pricing-price-value-input-${idx}-${entryIdx}`"
                        >
                          <template #icon-left>
                            <span class="price-dollar pb-0.5 text-xs">$</span></template
                          >
                        </OFormInput>
                        <!-- Fixed input-height band keeps the delete button centered
                           against the input row even when the key field grows a
                           below-field error (row is items-start so the error can't
                           push the value input / this button downward). -->
                        <div class="flex h-8.5 items-center">
                          <OButton
                            :aria-label="t('common.remove')"
                            variant="outline-destructive"
                            size="icon"
                            type="button"
                            :data-test="`model-pricing-price-delete-btn-${idx}-${entryIdx}`"
                            @click="removePrice(idx, entryIdx)"
                          >
                            <OIcon name="delete" size="sm" />
                          </OButton>
                        </div>
                      </div>

                      <!-- Empty state -->
                      <OEmptyState
                        v-if="!tier.prices.length"
                        size="inline"
                        hide-action
                        :title="t('modelPricing.noPricesDefined')"
                      />

                      <!-- Add row (staging draft, form-owned) -->
                      <div
                        class="price-add-row grid grid-cols-[1fr_10rem_auto] items-center gap-2 py-1 max-lg:grid-cols-[1fr_6rem_auto]"
                        :class="{
                          'price-add-row--no-top': !tier.prices.length,
                        }"
                      >
                        <OFormInput
                          :name="`tiers[${idx}].draftKey`"
                          :placeholder="
                            t('modelPricing.addUsageKeyPlaceholder', {
                              example: raw('input'),
                            })
                          "
                          :data-test="`model-pricing-add-price-key-input-${idx}`"
                        />
                        <OFormInput
                          :name="`tiers[${idx}].draftValue`"
                          type="number"
                          :min="0"
                          step="0.01"
                          :placeholder="raw('0.00')"
                          :data-test="`model-pricing-add-price-value-input-${idx}`"
                        >
                          <template #icon-left>
                            <span class="price-dollar pb-0.5 text-xs">$</span></template
                          >
                        </OFormInput>
                        <OButton
                          :aria-label="t('common.add')"
                          variant="outline"
                          size="icon"
                          type="button"
                          :disabled="!String(tier.draftKey ?? '').trim()"
                          :data-test="`model-pricing-add-price-btn-${idx}`"
                          @click="addPrice(idx)"
                        >
                          <OIcon name="add" size="xs" />
                        </OButton>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <OBanner
                v-if="ambiguousTierPairs.length"
                variant="warning"
                icon="warning"
                data-test="model-pricing-tier-tie-warning"
              >
                <div class="text-xs font-semibold">{{ t("modelPricing.tierTieWarning") }}</div>
                <ul class="m-0 mt-1 ps-4 text-xs">
                  <li v-for="pair in ambiguousTierPairs" :key="pair.join('-')">
                    {{
                      t("modelPricing.tierTiePair", {
                        first: formTiers[pair[0]]?.name || `#${pair[0] + 1}`,
                        second: formTiers[pair[1]]?.name || `#${pair[1] + 1}`,
                      })
                    }}
                  </li>
                </ul>
              </OBanner>
              <OBanner
                v-if="unreachableTierPairs.length"
                variant="warning"
                icon="warning"
                data-test="model-pricing-tier-unreachable-warning"
              >
                <div class="text-xs font-semibold">
                  {{ t("modelPricing.tierUnreachableWarning") }}
                </div>
                <ul class="m-0 mt-1 ps-4 text-xs">
                  <li v-for="pair in unreachableTierPairs" :key="pair.join('-')">
                    {{
                      t("modelPricing.tierUnreachablePair", {
                        first: formTiers[pair[0]]?.name || `#${pair[0] + 1}`,
                        second: formTiers[pair[1]]?.name || `#${pair[1] + 1}`,
                      })
                    }}
                  </li>
                </ul>
              </OBanner>
              <OButton
                variant="outline"
                size="sm-action"
                type="button"
                class="self-start"
                :disabled="formTiers.length >= MAX_TIERS"
                data-test="model-pricing-add-tier-btn"
                @click="addTier"
              >
                {{ t("modelPricing.addTier") }}
              </OButton>
            </div>
          </OFormSection>
        </div>
      </ConstrainedPage>

      <!-- Footer -->
      <div
        class="page-footer border-card-glass-border px-page-edge flex h-12.5 shrink-0 items-center justify-end gap-2 border-t"
      >
        <OButton
          variant="outline"
          size="sm-action"
          type="button"
          :disabled="isSubmitting"
          @click="goBack"
          data-test="model-pricing-editor-cancel-btn"
        >
          {{ t("modelPricing.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          type="submit"
          :loading="isSubmitting || isLoadingModel"
          data-test="model-pricing-editor-save-btn"
        >
          {{ t("modelPricing.save") }}
        </OButton>
      </div>
    </OForm>

    <ConfirmDialog
      v-model="otherModelsConfirm.show"
      :title="t('modelPricing.confirmOtherModelsTitle')"
      :message="otherModelsConfirm.message"
      :ok-label="t('modelPricing.confirmOtherModelsOk')"
      focus-cancel
      @update:ok="settleOtherModels(true)"
      @update:cancel="settleOtherModels(false)"
    />
    <EditorDraftDialogs :draft="pricingDraft" />
  </OPageLayout>
</template>

<script lang="ts" setup>
import { ref, computed, onBeforeMount, onBeforeUnmount, watch } from "vue";
import { useI18nTyped, raw, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter, useRoute } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import modelPricingService from "@/services/model_pricing";
import { saveModelPricingMutation } from "@/services/model_pricing.queries";
import { useMutation } from "@tanstack/vue-query";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { firstFieldError } from "@/lib/forms/Form/fieldError";
import FilterBuilder from "@/components/filterBar/FilterBuilder.vue";
import {
  TIER_RULE_OPERATORS,
  TIER_USAGE_OPERATORS,
  TIER_USAGE_PAYLOAD,
  type ModelPricingFilter,
} from "@/components/filterBar/codecs";
import type { FilterField } from "@/utils/query/filterBar";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTime from "@/lib/forms/Time/OFormTime.vue";
import UtcHoursBar, { type UtcHoursWindow } from "@/components/settings/UtcHoursBar.vue";
import OCode from "@/lib/core/Code/OCode.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import ConstrainedPage from "@/components/common/ConstrainedPage.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { copyToClipboard } from "@/utils/clipboard";
import { formatUtcWindowsInTz } from "@/utils/formatters";
import { toast } from "@/lib/feedback/Toast/useToast";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import { useEditorDraft } from "@/composables/useEditorDraft";
import {
  findAmbiguousTiers,
  findUnreachableTiers,
  KNOWN_RULE_OPS,
  makeModelPricingSchema,
  MAX_TIERS,
  NUMERIC_RULE_OPS,
  splitList,
  SET_RULE_OPS,
  stripInlineFlags,
  type ModelPricingForm,
  type ModelPricingTier,
  type ModelPricingTierRule,
  type ModelPricingTierWindow,
} from "./ModelPricingEditor.schema";

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const route = useRoute();

const existingModels = ref<any[]>([]);

const showExamples = ref(false);
const tiersHintOpen = ref(false);
// One index, not a flag, so opening one tier's hint never opens every tier's.
const priorityHintOpenIdx = ref<number | null>(null);
const copiedPattern = ref<string | null>(null);

function copyPattern(pattern: string) {
  copyToClipboard(pattern, t, { silent: true }).then((success) => {
    if (success) {
      copiedPattern.value = pattern;
      setTimeout(() => {
        copiedPattern.value = null;
      }, 1500);
    }
  });
}

const patternExamples = [
  { name: raw("GPT-4o"), match_pattern: "gpt-4o" },
  { name: "o3", match_pattern: "o3" },
  { name: raw("Claude Sonnet 4.6"), match_pattern: "claude-sonnet-4-6" },
  { name: raw("Gemini 2.5 Pro"), match_pattern: "gemini-2.5-pro" },
  { name: raw("GPT-4o Mini"), match_pattern: "gpt-4o-mini" },
];
type PatternExample = (typeof patternExamples)[number];

const patternExampleColumns = computed<OTableColumnDef<PatternExample>[]>(() => [
  {
    id: "name",
    header: t("modelPricing.patternExamplesModelCol"),
    accessorKey: "name",
    size: 180,
    meta: { align: "left", isName: true },
  },
  {
    id: "match_pattern",
    header: t("modelPricing.patternExamplesPatternCol"),
    accessorKey: "match_pattern",
    size: 200,
    meta: { align: "left", autoWidth: true },
  },
  {
    id: "actions",
    header: raw(""),
    size: 48,
    isAction: true,
    meta: { align: "center", actionCount: 1 },
  },
]);

const orgIdentifier = computed(() => store.state.selectedOrganization?.identifier || "");
const saveModelPricing = useMutation(() => saveModelPricingMutation(orgIdentifier.value));

// Scalar validation is schema-driven (name + match_pattern).
const modelPricingSchema = makeModelPricingSchema(t);

const isEdit = computed(() => !!route.query.id && route.query.duplicate !== "true");
// An edit or a duplicate is locked from the first render until the saved model is in the form.
const isLoadingModel = ref(!!route.query.id);
const headerTitle = computed(() =>
  isEdit.value ? t("modelPricing.editTitle") : t("modelPricing.newTitle"),
);

/** A new model can open prefilled through `?name=&match_pattern=`, as Pricing gaps' Create price does. */
function prefilledNewModel() {
  const empty = createEmptyModel();
  if (route.query.id) return empty;
  const { name, match_pattern } = route.query;
  if (typeof name === "string") empty.name = name;
  if (typeof match_pattern === "string") empty.match_pattern = match_pattern;
  return empty;
}

const model = ref<any>(prefilledNewModel());

// Dynamic defaults (edit-prefill projects the working model) → a typed computed.
// `model.value` holds the API-shaped record (per-token price MAP); the form holds
// the per-million ROW shape, so convert. For edit mode the async load re-seeds
// the form via form.reset(modelToForm(...)) in onBeforeMount once data arrives.
const modelPricingDefaults = computed((): ModelPricingForm => modelToForm(model.value));

// This component reads the form-owned `tiers` array reactively to drive the
// v-for rows, so it creates the form here with useOForm and hands it to
// <OForm :form="form">. `save` is the awaited submit handler (auto Save
// spinner). Async edit-prefill re-seeds via form.reset() once data loads.
const form = useOForm<ModelPricingForm>({
  defaultValues: modelPricingDefaults.value,
  schema: modelPricingSchema,
  onSubmit: save,
});

// Reactive view of the form-owned `tiers` array — form.useStore tracks array
// mutations (a plain form.state.values read in a computed would not).
const formTiers = form.useStore((s): ModelPricingTier[] => s.values.tiers ?? []);
const ambiguousTierPairs = computed(() => findAmbiguousTiers(formTiers.value));
const unreachableTierPairs = computed(() => findUnreachableTiers(formTiers.value));

// ── Known models the pattern would price ─────────────────────────────────────
// An org rule wins every model its pattern matches, even partly, so a loose
// pattern such as `^gpt-4o` also prices `gpt-4o-mini` at this rule's price. The
// editor previews those models as the pattern is typed, and save asks the user
// to confirm before the rule takes over models other than the one it names.
interface CapturedModel {
  model_name: string;
  match_kind: "exact" | "approximate";
  /** The model the pattern itself names; every other one is caught on the side. */
  primary: boolean;
  replaces: { name: string; source: string } | null;
}

const CAPTURED_SHOWN = 24;
const patternValue = form.useStore((s): string => s.values.match_pattern ?? "");
const capturedPreview = ref<{ pattern: string; models: CapturedModel[] }>({
  pattern: "",
  models: [],
});
const visibleCapturedModels = computed(() => capturedPreview.value.models.slice(0, CAPTURED_SHOWN));
const hiddenCapturedCount = computed(() =>
  Math.max(0, capturedPreview.value.models.length - CAPTURED_SHOWN),
);
const otherCapturedModels = computed(() => capturedPreview.value.models.filter((m) => !m.primary));

function capturedTooltip(m: CapturedModel) {
  const parts = [
    m.replaces
      ? t("modelPricing.capturedReplaces", { name: m.replaces.name })
      : t("modelPricing.capturedUnpriced"),
  ];
  if (m.match_kind === "approximate") parts.unshift(t("modelPricing.capturedPartialMatch"));
  return raw(parts.join(" "));
}

function isPreviewablePattern(pattern: string) {
  if (!pattern.trim()) return false;
  try {
    new RegExp(stripInlineFlags(pattern));
    return true;
  } catch {
    return false;
  }
}

/** The known models `pattern` would price if saved; null when it cannot be previewed. */
async function fetchCapturedModels(pattern: string): Promise<CapturedModel[] | null> {
  if (!isPreviewablePattern(pattern)) return null;
  try {
    const res = await modelPricingService.test(orgIdentifier.value, {
      model_name: "",
      match_pattern: pattern,
      rule_id: model.value.id || undefined,
    });
    return res.data?.captured_models ?? [];
  } catch {
    return null;
  }
}

let previewTimer: ReturnType<typeof setTimeout> | undefined;
watch(patternValue, (pattern) => {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    const models = await fetchCapturedModels(pattern);
    if (pattern !== patternValue.value) return; // superseded by a newer pattern
    capturedPreview.value = models ? { pattern, models } : { pattern: "", models: [] };
  }, 400);
});
onBeforeUnmount(() => clearTimeout(previewTimer));

const otherModelsConfirm = ref<{ show: boolean; message?: I18nText }>({ show: false });
let resolveOtherModelsConfirm: ((ok: boolean) => void) | null = null;

function settleOtherModels(ok: boolean) {
  resolveOtherModelsConfirm?.(ok);
  resolveOtherModelsConfirm = null;
}

// Closing the dialog any other way (Esc, overlay) counts as cancel. The OK path
// settles synchronously first, so this later watcher finds nothing to settle.
watch(
  () => otherModelsConfirm.value.show,
  (show) => {
    if (!show) settleOtherModels(false);
  },
);

function confirmOtherModels(names: string[]): Promise<boolean> {
  const LISTED = 10;
  const listed = names.slice(0, LISTED).join(", ");
  const models =
    names.length > LISTED
      ? t("modelPricing.confirmOtherModelsMore", { models: listed, count: names.length - LISTED })
      : listed;
  otherModelsConfirm.value = {
    show: true,
    message: t("modelPricing.confirmOtherModelsMessage", { models }),
  };
  return new Promise((resolve) => {
    resolveOtherModelsConfirm = resolve;
  });
}

function createEmptyModel() {
  return {
    id: null,
    name: "",
    match_pattern: "",
    enabled: true,
    // English on purpose: this is persisted verbatim as `tier.name` in the saved
    // model, so a translated default would store different data per locale.
    tiers: [newTier(raw("Default"))],
  };
}

// API-shaped tier (per-token price map). Used to seed the working `model`.
function newTier(name: string, condition: any = null) {
  return {
    name,
    condition,
    prices: {} as Record<string, number>,
    utc_windows: [] as Array<{ start_minute: number; end_minute: number }>,
    rules: [] as Array<{ keys: string[]; op: string; values?: string[]; value?: number }>,
  };
}

// ── map ↔ rows converters (the field-array unlock) ───────────────────────────
// One blank FORM tier (per-million row shape) for "Add tier".
function newFormTier(name: string, condition: any = null) {
  return {
    name,
    condition,
    utc_windows: [] as ModelPricingTierWindow[],
    rules: [] as ModelPricingTierRule[],
    priority: 0,
    prices: [] as Array<{ key: string; value: number }>,
    draftKey: "",
    draftValue: 0,
  };
}

// ── UTC time-window converters ───────────────────────────────────────────────
// The API stores minutes past UTC midnight; OFormTime binds `HH:MM`. A window
// whose start is later than its end wraps past midnight (e.g. 22:00 → 02:00).

function minutesToHhmm(minutes: number): string {
  // 1440 (24:00) is a valid API bound but not a valid <input type="time"> value;
  // it means the same instant as 00:00, so normalise it.
  const m = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** `HH:MM` → minutes past UTC midnight, or null when unparseable. */
function hhmmToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (hours > 23 || mins > 59) return null;
  return hours * 60 + mins;
}

/** A tier's windows, tolerant of form state seeded before the field existed. */
function tierWindows(tier: any): ModelPricingTierWindow[] {
  return (tier?.utc_windows ?? []) as ModelPricingTierWindow[];
}

/** True when a window crosses UTC midnight — surfaced as a hint next to the row. */
function windowWraps(win: ModelPricingTierWindow): boolean {
  const start = hhmmToMinutes(win.start);
  const end = hhmmToMinutes(win.end);
  return start !== null && end !== null && start > end;
}

/** One window rendered in the user's configured timezone, or "" when there is
 *  nothing meaningful to show (unparseable bounds, or the timezone is UTC). */
function windowLocalHint(win: ModelPricingTierWindow): string {
  const start = hhmmToMinutes(win.start);
  const end = hhmmToMinutes(win.end);
  if (start === null || end === null) return "";
  return formatUtcWindowsInTz([{ start_minute: start, end_minute: end }], store.state.timezone);
}

/** The tier's windows as minutes, keeping only rows the 24h preview can draw. */
function parsedTierWindows(tier: any): UtcHoursWindow[] {
  return tierWindows(tier)
    .map((w) => ({
      start_minute: hhmmToMinutes(w?.start),
      end_minute: hhmmToMinutes(w?.end),
    }))
    .filter(
      (w): w is UtcHoursWindow =>
        w.start_minute !== null && w.end_minute !== null && w.start_minute !== w.end_minute,
    );
}

/** A tier's rules, tolerant of form state seeded before the field existed. */
function tierRules(tier: any): ModelPricingTierRule[] {
  return (tier?.rules ?? []) as ModelPricingTierRule[];
}

function ruleToForm(rule: any): ModelPricingTierRule {
  const op = rule?.op ?? "in";
  return {
    keys: (rule?.keys ?? []).join(", "),
    op,
    values: (rule?.values ?? []).join(", "),
    value: ruleValueToForm(op, rule?.value),
  };
}

// An unknown operator keeps its threshold verbatim; a threshold rule still being written stays blank, not 0.
function ruleValueToForm(op: string, value: unknown): number | string {
  const blank = value === undefined || value === null || value === "";
  if (blank && NUMERIC_RULE_OPS.includes(op)) return "";
  return KNOWN_RULE_OPS.includes(op) ? Number(value ?? 0) || 0 : ((value as number | string) ?? "");
}

/** Form rule → API rule; only the fields the operator reads are sent. */
function ruleToModel(rule: any) {
  const op = String(rule?.op ?? "in");
  const out: { keys: string[]; op: string; values?: string[]; value?: number } = {
    keys: splitList(rule?.keys),
    op,
  };
  const values = splitList(rule?.values);
  const value = String(rule?.value ?? "").trim();
  if (SET_RULE_OPS.includes(op)) out.values = values;
  else if (NUMERIC_RULE_OPS.includes(op)) {
    if (value !== "") out.value = Number(value);
  } else if (!KNOWN_RULE_OPS.includes(op)) {
    if (values.length) out.values = values;
    if (value !== "" && Number.isFinite(Number(value))) out.value = Number(value);
  }
  return out;
}

/** A tier's usage condition and rules in the API shape the filter builder edits. */
function tierFilter(tier: any): ModelPricingFilter {
  return { condition: tier?.condition ?? null, rules: tierRules(tier).map(ruleToModel) };
}

function setTierFilter(idx: number, next: unknown) {
  const filter = next as ModelPricingFilter;
  patchTier(idx, (tier) => ({
    ...tier,
    condition: filter.condition ?? null,
    rules: (filter.rules ?? []).map(ruleToForm),
  }));
}

// Usage keys come from the tier's prices; attribute keys are typed, the OpenAI pair being the common one.
function tierFilterFields(tier: any): FilterField[] {
  const keys = [
    ...new Set(
      [
        ...(tier?.prices ?? []).map((row: any) => String(row?.key ?? "").trim()),
        String(tier?.condition?.usage_key ?? "").trim(),
        "input",
        "output",
      ].filter(Boolean),
    ),
  ];
  return [
    ...keys.map((name): FilterField => ({
      name,
      type: "number",
      payload: TIER_USAGE_PAYLOAD,
      operators: TIER_USAGE_OPERATORS,
    })),
    ...keys.map((key): FilterField => ({
      name: `usage.${key}`,
      type: "number",
      operators: TIER_RULE_OPERATORS,
    })),
    { name: "openai.response.service_tier, openai.request.service_tier", type: "string" },
  ];
}

// The schema checks the condition and rules by path; with no input per path, the errors are listed under the builder.
const fieldMeta = form.useStore((s: any) => s.fieldMeta ?? {});
function tierFilterErrors(idx: number): string[] {
  const prefixes = [`tiers[${idx}].condition`, `tiers[${idx}].rules`];
  const messages = Object.entries(fieldMeta.value as Record<string, any>)
    .filter(([path]) => prefixes.some((prefix) => path.startsWith(prefix)))
    .map(([, meta]) => firstFieldError(meta?.errors))
    .filter((message): message is string => Boolean(message));
  return [...new Set(messages)];
}

/** True when the tier has no restriction at all, i.e. the backend treats it as the default. */
function isUnrestricted(tier: any): boolean {
  return !tier?.condition && !(tier?.utc_windows ?? []).length && !(tier?.rules ?? []).length;
}

// API model (per-token price MAP) → FORM value (per-million ROW array).
function modelToForm(m: any): ModelPricingForm {
  const apiTiers: any[] = [...(m?.tiers ?? [])];
  // The editor treats tier 0 as the default, so the unrestricted tier must sit there or its restrictions would be dropped.
  const defaultIdx = apiTiers.findIndex(isUnrestricted);
  if (defaultIdx > 0) apiTiers.unshift(...apiTiers.splice(defaultIdx, 1));
  const tiers = apiTiers.map((tier: any, i: number) => {
    const windows: ModelPricingTierWindow[] = (tier.utc_windows ?? []).map((w: any) => ({
      start: minutesToHhmm(w?.start_minute),
      end: minutesToHhmm(w?.end_minute),
    }));
    return {
      name: tier.name ?? "",
      condition: i === 0 || !tier.condition ? null : { ...tier.condition },
      utc_windows: i === 0 ? [] : windows,
      rules: i === 0 ? [] : (tier.rules ?? []).map(ruleToForm),
      priority: Number(tier.priority) || 0,
      prices: Object.entries(tier.prices ?? {}).map(([k, v]) => ({
        key: k,
        value: toPerMillion(Number(v)),
      })),
      draftKey: "",
      draftValue: 0,
    };
  });
  return {
    name: m?.name ?? "",
    match_pattern: m?.match_pattern ?? "",
    tiers,
  };
}

// FORM value (per-million ROW array) → API tiers (per-token price MAP). Drops
// blank keys and auto-commits each tier's non-empty draft row.
function formToModelTiers(tiers: any[]): any[] {
  return (tiers ?? []).map((tier: any, i: number) => {
    const prices: Record<string, number> = {};
    for (const row of tier.prices ?? []) {
      const k = String(row.key ?? "").trim();
      if (k) prices[k] = fromPerMillion(Number(row.value) || 0);
    }
    const dk = String(tier.draftKey ?? "").trim();
    if (dk) prices[dk] = fromPerMillion(Number(tier.draftValue) || 0);
    // Drop unparseable rows and degenerate windows (start === end), which the API
    // rejects as ambiguous — an always-active tier carries no window at all.
    const utcWindows =
      i === 0
        ? []
        : (tier.utc_windows ?? [])
            .map((w: any) => ({
              start_minute: hhmmToMinutes(w?.start),
              end_minute: hhmmToMinutes(w?.end),
            }))
            .filter(
              (w: any) =>
                w.start_minute !== null && w.end_minute !== null && w.start_minute !== w.end_minute,
            );
    return {
      name: tier.name,
      condition:
        i === 0
          ? null
          : tier.condition
            ? {
                usage_key: tier.condition.usage_key,
                operator: tier.condition.operator,
                value: Number(tier.condition.value) || 0,
              }
            : null,
      utc_windows: utcWindows,
      rules: i === 0 ? [] : (tier.rules ?? []).map(ruleToModel),
      prices,
      ...(Number(tier.priority) ? { priority: Math.trunc(Number(tier.priority)) } : {}),
    };
  });
}

// Replace the whole form-owned tiers array; `formTiers` (form.useStore)
// re-syncs reactively and the template re-renders.
function setTiers(next: any[]) {
  form.setFieldValue("tiers", next, { dontUpdateMeta: true });
}

const usageTemplates = [
  {
    name: "OpenAI",
    color: "#10a37f",
    keys: ["input", "output", "cache_read_input_tokens", "output_reasoning_tokens"],
  },
  {
    name: "Anthropic",
    color: "#d97706",
    keys: ["input", "output", "cache_read_input_tokens", "cache_creation_input_tokens"],
  },
];

// ── Field-array operations (whole-array setFieldValue; `formTiers`
//    (form.useStore) re-syncs reactively + re-renders) ──────────────────────
function addTier() {
  setTiers([
    ...formTiers.value,
    // Seeded with a usage condition (the long-standing default). It can be swapped
    // for — or combined with — a UTC time window from the tier body.
    // Untranslated on purpose: this is persisted verbatim as `tier.name`.
    newFormTier(raw("Conditional Tier"), {
      usage_key: "input",
      operator: "gt",
      value: 200000,
    }),
  ]);
}

function removeTier(idx: number) {
  setTiers(formTiers.value.filter((_: any, i: number) => i !== idx));
}

function patchTier(idx: number, patch: (_tier: any) => any) {
  setTiers(formTiers.value.map((tier: any, i: number) => (i === idx ? patch(tier) : tier)));
}

// Seeded with DeepSeek's first peak window (01:00-04:00 UTC) — the common case
// this exists for, and a concrete example of the HH:MM format.
function addWindow(idx: number) {
  patchTier(idx, (tier) => ({
    ...tier,
    utc_windows: [...(tier.utc_windows ?? []), { start: "01:00", end: "04:00" }],
  }));
}

function removeWindow(tierIdx: number, winIdx: number) {
  patchTier(tierIdx, (tier) => ({
    ...tier,
    utc_windows: (tier.utc_windows ?? []).filter((_: any, j: number) => j !== winIdx),
  }));
}

function removePrice(tierIdx: number, entryIdx: number) {
  setTiers(
    formTiers.value.map((tier: any, i: number) =>
      i !== tierIdx
        ? tier
        : {
            ...tier,
            prices: tier.prices.filter((_: any, j: number) => j !== entryIdx),
          },
    ),
  );
}

// Commit a tier's staging draft row into its committed price rows, then clear
// the draft. (Validation of the key happens schema-side / at submit.)
function addPrice(tierIdx: number) {
  setTiers(
    formTiers.value.map((tier: any, i: number) => {
      if (i !== tierIdx) return tier;
      const dk = String(tier.draftKey ?? "").trim();
      if (!dk) return tier;
      return {
        ...tier,
        prices: [...tier.prices, { key: dk, value: Number(tier.draftValue) || 0 }],
        draftKey: "",
        draftValue: 0,
      };
    }),
  );
}

function isTemplateActive(tierIdx: number, templateKeys: string[]): boolean {
  const tier = formTiers.value[tierIdx];
  if (!tier) return false;
  const priceKeys = (tier.prices ?? []).map((r: any) => r.key);
  if (priceKeys.length !== templateKeys.length) return false;
  return templateKeys.every((k) => priceKeys.includes(k));
}

function applyTemplate(tierIdx: number, keys: string[]) {
  setTiers(
    formTiers.value.map((tier: any, i: number) => {
      if (i !== tierIdx) return tier;
      const newPrices = keys.map((k) => {
        const found = (tier.prices ?? []).find((r: any) => r.key === k);
        return { key: k, value: found ? found.value : 0 };
      });
      return { ...tier, prices: newPrices };
    }),
  );
}

function clearTemplate(tierIdx: number, keys: string[]) {
  setTiers(
    formTiers.value.map((tier: any, i: number) =>
      i !== tierIdx
        ? tier
        : {
            ...tier,
            prices: (tier.prices ?? []).filter((r: any) => !keys.includes(r.key)),
          },
    ),
  );
}

function toPerMillion(perToken: number): number {
  return perToken ? +(perToken * 1_000_000).toPrecision(10) : 0;
}

function fromPerMillion(perMillion: number): number {
  return perMillion > 0 ? perMillion / 1_000_000 : 0;
}

function validateUsageKey(key: string): string | null {
  if (/^\d+$/.test(key)) return t("modelPricing.usageKeyPureInteger");
  if (/\s/.test(key)) return t("modelPricing.usageKeyContainsSpaces");
  return null;
}

// Pricing gaps' Create price sets `from=gaps&stream=`, so Back and Save return to that stream's gaps.
const backToGaps = computed(() => route.query.from === "gaps");

function goBack() {
  if (backToGaps.value) {
    router.push({
      name: "modelPricingGaps",
      query: {
        org_identifier: orgIdentifier.value,
        stream: route.query.stream as string,
        start_time: route.query.start_time,
        end_time: route.query.end_time,
      },
    });
    return;
  }
  router.push({
    name: "modelPricing",
    query: { org_identifier: orgIdentifier.value },
  });
}

function notifyWarn(message: string) {
  toast({ variant: "error", message: raw(message) });
}

/** Show error notification only for non-403 errors.
 *  403 errors are already handled by the global HTTP interceptor (persistent top banner). */
function notifyError(prefix: string, e: any) {
  if (e?.response?.status === 403) return;
  const msg = e?.response?.data?.message || e?.message || t("modelPricing.errUnknown");
  toast({
    variant: "error",
    message: t("toastMessages.settings.message", { prefix: prefix, message: msg }),
    timeout: 5000,
  });
}

// @submit handler. The schema validates name/match_pattern + per-row key
// validity + condition.usage_key before @submit fires. Two STRUCTURAL rules
// that don't map to a single field stay here as guards (toasts): a draft row
// with a value but no key, and "the default tier needs ≥1 non-zero price".
// `value` is the raw form value (per-million ROW shape); convert to the API
// (per-token MAP) shape for the payload.
async function save(value?: ModelPricingForm) {
  if (isLoadingModel.value) return;
  const tiers = (value?.tiers ?? formTiers.value) as any[];

  // Draft-row guards: a non-empty draft key must be a valid usage key; a draft
  // with a value but no key is an error.
  for (const tier of tiers) {
    const dk = String(tier.draftKey ?? "").trim();
    if (dk) {
      const keyError = validateUsageKey(dk);
      if (keyError) {
        notifyWarn(keyError);
        return;
      }
    } else if (Number(tier.draftValue) > 0) {
      notifyWarn(t("modelPricing.tierPriceMissingKey", { name: tier.name }));
      return;
    }
  }

  // A second unrestricted tier is unreachable: the backend uses the first one as the fallback.
  for (let i = 1; i < tiers.length; i++) {
    const tier = tiers[i];
    if (isUnrestricted(tier)) {
      notifyWarn(t("modelPricing.tierNeedsRestriction", { name: tier.name || `#${i + 1}` }));
      return;
    }
  }

  // Require at least one non-zero price in the default tier (committed + draft).
  const defaultTier = tiers[0];
  if (defaultTier) {
    const values = (defaultTier.prices ?? [])
      .filter((r: any) => String(r.key ?? "").trim())
      .map((r: any) => Number(r.value) || 0);
    if (String(defaultTier.draftKey ?? "").trim()) {
      values.push(Number(defaultTier.draftValue) || 0);
    }
    if (values.length === 0 || values.every((v: number) => v === 0)) {
      notifyWarn(t("modelPricing.addDefaultPrice"));
      return;
    }
  }

  // Build the API-shaped payload: keep the loaded record's metadata (id,
  // enabled, valid_from, sort_order, org_id, source) from `model`, take the
  // validated scalars + converted tiers from the form.
  const m: any = {
    ...model.value,
    name: value?.name ?? model.value.name,
    match_pattern: value?.match_pattern ?? model.value.match_pattern,
    tiers: formToModelTiers(tiers),
  };

  // Ask before the rule takes over models other than the one it names. A failed
  // preview does not block the save; the server still validates the pattern.
  const others = ((await fetchCapturedModels(m.match_pattern)) ?? []).filter((c) => !c.primary);
  if (others.length && !(await confirmOtherModels(others.map((c) => c.model_name)))) {
    return;
  }

  // Warn if another enabled org entry has the same pattern and higher priority
  // (same valid_from context — it will shadow this entry at runtime).
  const patternConflicts = existingModels.value.filter((other: any) => {
    if (other.id && other.id === m.id) return false; // skip self (edit mode)
    if (other.match_pattern !== m.match_pattern) return false;
    const otherVf = other.valid_from ?? 0;
    const thisVf = m.valid_from ?? 0;
    if (otherVf !== thisVf) return false; // different time windows — not a conflict
    // Check if 'other' would win over 'this'
    const otherSo = other.sort_order ?? 0;
    const thisSo = m.sort_order ?? 0;
    if (otherSo !== thisSo) return otherSo < thisSo;
    return other.name.localeCompare(m.name) < 0;
  });

  // Loading is form-driven: OForm awaits this handler, so the Save button's
  // spinner (isSubmitting) spans the POST — no manual flag needed.
  try {
    await saveModelPricing.mutateAsync({ id: m.id, data: m });
    if (patternConflicts.length > 0) {
      const winner = patternConflicts[0].name;
      toast({
        variant: "warning",
        message: t("modelPricing.saveShadowedWarning", { winner }),
        timeout: 8000,
      });
    } else {
      toast({
        variant: "success",
        message: t("modelPricing.modelPricingSaved"),
      });
    }
    if (leaveSave) {
      leaveSave.saved = true;
      return;
    }
    pricingDraft.markSaved();
    goBack();
  } catch (e: any) {
    notifyError(t("modelPricing.errSave"), e);
  }
}

const formValues = form.useStore((s): ModelPricingForm => s.values);
// Set while the leave dialog's Save runs, so a successful save does not leave the editor itself.
let leaveSave: { saved: boolean } | null = null;
// The model as loaded in edit mode, or null once a load found it gone.
const serverModel = ref<Record<string, unknown> | null>(null);

// Only what this editor writes: `enabled` is toggled from the list and timestamps move on every save.
type ComparableSource = Partial<
  Record<"name" | "match_pattern" | "tiers" | "sort_order" | "valid_from", unknown>
> | null;

const comparableModel = (m: ComparableSource) => ({
  name: m?.name ?? "",
  match_pattern: m?.match_pattern ?? "",
  tiers: m?.tiers ?? [],
  sort_order: m?.sort_order ?? 0,
  valid_from: m?.valid_from ?? null,
});

const pricingDraft = useEditorDraft<ModelPricingForm>({
  kind: "model_pricing",
  entityLabel: () => t("common.editorDraft.entities.model_pricing"),
  entityId: () => (isEdit.value ? String(route.query.id) : null),
  newVariant: () =>
    route.query.id && route.query.duplicate === "true" ? `duplicate:${route.query.id}` : null,
  snapshot: () => JSON.parse(JSON.stringify(formValues.value)) as ModelPricingForm,
  apply: (data) => form.reset(data),
  base: () => (route.query.id ? serverModel.value : null),
  save: async () => {
    const run = { saved: false };
    leaveSave = run;
    try {
      await form.handleSubmit();
    } finally {
      leaveSave = null;
    }
    return run.saved;
  },
});

const openModel = async () => {
  const id = route.query.id as string | undefined;
  const isDuplicate = route.query.duplicate === "true";

  // Load all existing org models for duplicate-pattern detection on save
  try {
    const listRes = await modelPricingService.list(orgIdentifier.value);
    existingModels.value = (listRes.data || []).filter(
      (m: any) =>
        (m.source === "org" || !m.source) &&
        m.org_id === orgIdentifier.value &&
        m.enabled !== false,
    );
  } catch {
    /* non-critical */
  }
  if (id) {
    try {
      const res = await modelPricingService.get(orgIdentifier.value, id);
      const found = res.data;
      if (found) {
        serverModel.value = comparableModel(found);
        model.value = JSON.parse(JSON.stringify(found));
        if (isDuplicate) {
          model.value.id = null;
          model.value.org_id = orgIdentifier.value;
          model.value.name = model.value.name + t("settings.modelPricingEditor.copySuffix");
          // Clear source so create endpoint assigns the correct one
          delete model.value.source;
        }
        // Data arrived after mount → re-seed the whole form (scalars + the
        // converted tier/price rows) once. formTiers (form.useStore) updates
        // reactively from the reset.
        form.reset(modelToForm(model.value));
      }
    } catch (e: any) {
      notifyError(t("modelPricing.errLoadModel"), e);
      // A model that is gone still opens, so its stale draft is dropped; any other failure keeps it.
      if (e?.response?.status !== 404) return;
    }
  }
  await pricingDraft.start();
};

onBeforeMount(() =>
  openModel().finally(() => {
    isLoadingModel.value = false;
  }),
);
</script>
