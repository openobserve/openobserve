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
  <OForm :id="FORM_ID" :form="form" class="h-full w-full">
    <OPageLayout
      bleed
      :title="isNew ? t('announcements.editor.addTitle') : t('announcements.editor.editTitle')"
      :subtitle="storedStatusLabel"
      :back="{
        label: t('announcements.settings.label'),
        onClick: goBack,
        dataTest: 'announcement-editor-back',
      }"
      :title-overflow="isMobile ? 'visible' : 'truncate'"
    >
      <template #actions>
        <OButton
          variant="outline"
          size="sm-action"
          data-test="announcement-editor-cancel"
          @click="goBack"
          >{{ t("common.cancel") }}</OButton
        >
        <OButton
          variant="primary"
          size="sm-action"
          type="submit"
          :form="FORM_ID"
          :loading="isPending"
          data-test="announcement-editor-save"
          >{{ saveLabel }}</OButton
        >
      </template>

      <OSplitter
        v-model="splitPct"
        class="h-full"
        unit="%"
        :horizontal="narrowPage"
        :limits="[35, 70]"
        separator-class="field-list-separator"
      >
        <template #before>
          <div class="flex h-full min-h-0 flex-col gap-4 overflow-y-auto px-6 py-5 max-md:px-4">
            <OBanner
              v-if="saveError"
              variant="error-soft"
              icon="error"
              inline-actions
              data-test="announcement-editor-error"
            >
              {{ saveError }}
              <template v-if="conflict" #actions>
                <OButton
                  variant="outline"
                  size="sm"
                  data-test="announcement-editor-reload"
                  @click="reload"
                  >{{ t("announcements.editor.reload") }}</OButton
                >
              </template>
            </OBanner>

            <OFormSection variant="plain" :title="t('announcements.editor.sections.message')">
              <div class="flex flex-col gap-4">
                <div class="flex flex-col gap-2" data-test="announcement-editor-message-field">
                  <div
                    class="flex flex-wrap items-center gap-1"
                    data-test="announcement-editor-toolbar"
                  >
                    <OButton
                      v-for="action in formatActions"
                      :key="action.format"
                      variant="ghost"
                      size="icon-sm"
                      :icon-left="action.icon"
                      :aria-label="action.label"
                      :title="action.label"
                      :data-test="`announcement-editor-toolbar-${action.format}`"
                      @click="applyFormat(action.format)"
                    />
                    <OPopover side="bottom" align="start" content-class="p-1.5">
                      <template #trigger>
                        <OButton
                          variant="ghost"
                          size="icon-sm"
                          icon-left="add-reaction"
                          :aria-label="t('announcements.editor.toolbar.emoji')"
                          :title="t('announcements.editor.toolbar.emoji')"
                          data-test="announcement-editor-toolbar-emoji"
                        />
                      </template>
                      <div
                        class="grid grid-cols-6 gap-0.5"
                        data-test="announcement-editor-emoji-grid"
                      >
                        <OButton
                          v-for="emoji in EMOJIS"
                          :key="emoji.name"
                          variant="ghost"
                          size="icon-sm"
                          :aria-label="t(`announcements.editor.emoji.${emoji.name}`)"
                          :title="t(`announcements.editor.emoji.${emoji.name}`)"
                          :data-test="`announcement-editor-emoji-${emoji.name}`"
                          @click="insertEmoji(emoji.char)"
                          >{{ raw(emoji.char) }}</OButton
                        >
                      </div>
                    </OPopover>
                  </div>
                  <div ref="messageFieldRef">
                    <OFormInput
                      name="message"
                      type="textarea"
                      :rows="3"
                      :label="t('announcements.form.message')"
                      :placeholder="t('announcements.form.messagePlaceholder')"
                      :help-text="t('announcements.editor.messageHelp')"
                      required
                      data-test="announcement-editor-message"
                    />
                  </div>
                  <span
                    :class="[
                      'self-end text-xs',
                      messageLength > MESSAGE_MAX_LENGTH
                        ? 'text-input-error-text'
                        : 'text-text-secondary',
                    ]"
                    data-test="announcement-editor-message-count"
                  >
                    {{
                      t("announcements.editor.characters", {
                        count: messageLength,
                        max: MESSAGE_MAX_LENGTH,
                      })
                    }}
                  </span>
                </div>

                <div class="flex flex-col gap-2" data-test="announcement-editor-links">
                  <span class="text-input-label-text text-compact leading-tight font-medium">
                    {{ t("announcements.form.links") }}
                  </span>
                  <div
                    v-for="(_, position) in values.links"
                    :key="position"
                    class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto] items-start gap-2 max-md:grid-cols-[minmax(0,1fr)_auto]"
                    :data-test="`announcement-editor-link-${position}`"
                  >
                    <OFormInput
                      :name="`links[${position}].text`"
                      :placeholder="t('announcements.form.ctaTextPlaceholder')"
                      :aria-label="t('announcements.form.ctaText')"
                      :data-test="`announcement-editor-link-${position}-text`"
                    />
                    <OFormInput
                      :name="`links[${position}].url`"
                      class="max-md:col-start-1"
                      :placeholder="t('announcements.form.ctaUrlPlaceholder')"
                      :aria-label="t('announcements.form.ctaUrl')"
                      :data-test="`announcement-editor-link-${position}-url`"
                    />
                    <OButton
                      variant="ghost-destructive"
                      size="icon-sm"
                      icon-left="delete"
                      class="max-md:col-start-2 max-md:row-start-1"
                      :aria-label="t('announcements.form.removeLink')"
                      :title="t('announcements.form.removeLink')"
                      :data-test="`announcement-editor-link-${position}-remove`"
                      @click="removeLink(position)"
                    />
                  </div>
                  <OButton
                    v-if="values.links.length < MAX_LINKS"
                    variant="dashed"
                    size="sm-action"
                    icon-left="add"
                    class="self-start"
                    data-test="announcement-editor-add-link"
                    @click="addLink"
                    >{{ t("announcements.form.addLink") }}</OButton
                  >
                </div>
              </div>
            </OFormSection>

            <OFormSection variant="plain" :title="t('announcements.editor.sections.style')">
              <div class="flex flex-col gap-4" data-test="announcement-editor-style">
                <div
                  class="flex flex-wrap gap-2"
                  role="radiogroup"
                  :aria-label="t('announcements.editor.sections.style')"
                  data-test="announcement-editor-variant"
                  @keydown="styleRadio.onKeydown"
                >
                  <OButton
                    v-for="(option, position) in styleOptions"
                    :key="option.value"
                    :ref="(el) => styleRadio.setOption(position, el)"
                    variant="outline"
                    size="sm"
                    role="radio"
                    :icon-left="option.icon"
                    :active="styleChoice === option.value"
                    :aria-checked="styleChoice === option.value"
                    :tabindex="styleRadio.tabStop(option.value)"
                    :data-test="`announcement-editor-style-${option.testId}`"
                    @click="chooseStyle(option.value)"
                    >{{ option.label }}</OButton
                  >
                </div>
                <span
                  class="text-text-secondary text-xs"
                  data-test="announcement-editor-style-help"
                >
                  {{ styleHelp }}
                </span>

                <div v-if="isLookOnly" class="flex flex-col gap-1">
                  <OSwitch
                    :model-value="values.variant === 'critical'"
                    :label="t('announcements.styles.critical')"
                    label-position="left"
                    off-tone="neutral"
                    state-text
                    class="w-full justify-between"
                    data-test="announcement-editor-style-critical"
                    @update:model-value="setCritical"
                  />
                  <span class="text-text-secondary text-xs">
                    {{ t("announcements.styles.criticalHelp") }}
                  </span>
                </div>

                <div
                  v-if="styleChoice === CUSTOM_STYLE"
                  class="border-border-default rounded-default flex flex-col gap-4 border p-4"
                  data-test="announcement-editor-custom-look"
                >
                  <OFormToggleGroup
                    name="textSize"
                    :label="t('announcements.form.textSize')"
                    data-test="announcement-editor-text-size"
                  >
                    <OToggleGroupItem
                      v-for="option in textSizeOptions"
                      :key="option.value"
                      :value="option.value"
                      size="sm"
                      :data-test="`announcement-editor-text-size-${option.value}`"
                    >
                      {{ option.label }}
                    </OToggleGroupItem>
                  </OFormToggleGroup>

                  <div class="flex flex-col gap-2">
                    <span class="text-input-label-text text-compact leading-tight font-medium">
                      {{ t("announcements.form.icon") }}
                    </span>
                    <div
                      class="flex flex-wrap items-center gap-1"
                      role="radiogroup"
                      :aria-label="t('announcements.form.icon')"
                      data-test="announcement-editor-icon"
                      @keydown="iconRadio.onKeydown"
                    >
                      <OButton
                        v-for="(icon, position) in BANNER_ICONS"
                        :key="icon"
                        :ref="(el) => iconRadio.setOption(position, el)"
                        variant="outline"
                        size="icon-sm"
                        role="radio"
                        :icon-left="icon"
                        :active="shownIcon === icon"
                        :aria-checked="shownIcon === icon"
                        :tabindex="iconRadio.tabStop(icon)"
                        :aria-label="iconLabel(icon)"
                        :title="iconLabel(icon)"
                        :data-test="`announcement-editor-icon-${icon}`"
                        @click="form.setFieldValue('icon', icon)"
                      />
                    </div>
                  </div>

                  <div class="flex flex-col gap-2">
                    <span class="text-input-label-text text-compact leading-tight font-medium">
                      {{ t("announcements.form.color") }}
                    </span>
                    <AnnouncementColorSwatches
                      :model-value="colorChoice"
                      data-test="announcement-editor-color"
                      @update:model-value="chooseColor"
                    />
                    <span class="text-text-secondary text-xs">
                      {{ t("announcements.form.colorHelp") }}
                    </span>
                  </div>

                  <div
                    v-if="colorChoice === CUSTOM_CHOICE"
                    class="grid grid-cols-2 gap-4 max-md:grid-cols-1"
                  >
                    <OFormColor
                      name="colorLight"
                      clearable
                      :label="t('announcements.form.colorLight')"
                      data-test="announcement-editor-color-light"
                    />
                    <OFormColor
                      name="colorDark"
                      clearable
                      :label="t('announcements.form.colorDark')"
                      data-test="announcement-editor-color-dark"
                    />
                  </div>

                  <OButton
                    variant="outline"
                    size="sm"
                    icon-left="bookmark-add"
                    class="self-start"
                    data-test="announcement-editor-save-style"
                    @click="openSaveStyle"
                    >{{ t("announcements.styles.saveAs") }}</OButton
                  >
                </div>

                <OButton
                  v-if="selectedStyle"
                  variant="ghost-destructive"
                  size="sm"
                  icon-left="delete"
                  class="self-start"
                  data-test="announcement-editor-delete-style"
                  @click="openDeleteStyle"
                  >{{ t("announcements.styles.delete", { name: selectedStyle.name }) }}</OButton
                >
              </div>
            </OFormSection>

            <OFormSection variant="plain" :title="t('announcements.editor.sections.whoWhen')">
              <div class="flex flex-col gap-5">
                <div class="flex flex-col gap-3">
                  <OOptionGroup
                    :model-value="audience"
                    type="radio"
                    orientation="horizontal"
                    :label="t('announcements.form.orgs')"
                    :options="audienceOptions"
                    data-test="announcement-editor-audience"
                    @update:model-value="chooseAudience"
                  />
                  <OFormSelect
                    v-if="audience === 'some'"
                    name="orgs"
                    multiple
                    :label="t('announcements.editor.orgsPick')"
                    :options="orgOptions"
                    data-test="announcement-editor-orgs"
                  />
                </div>

                <div class="flex flex-col gap-3" data-test="announcement-editor-schedule">
                  <OFormToggleGroup
                    name="start"
                    :label="t('announcements.form.starts')"
                    data-test="announcement-editor-start"
                  >
                    <OToggleGroupItem
                      v-for="option in startOptions"
                      :key="option.value"
                      :value="option.value"
                      size="sm"
                      :data-test="`announcement-editor-start-${option.value}`"
                    >
                      {{ option.label }}
                    </OToggleGroupItem>
                  </OFormToggleGroup>
                  <OFormInput
                    v-if="values.start === 'at'"
                    name="startsAt"
                    type="datetime-local"
                    width="md"
                    :aria-label="t('announcements.form.starts')"
                    data-test="announcement-editor-starts-at"
                  />

                  <OFormToggleGroup
                    name="end"
                    :label="t('announcements.form.ends')"
                    data-test="announcement-editor-end"
                  >
                    <OToggleGroupItem
                      v-for="option in endOptions"
                      :key="option.value"
                      :value="option.value"
                      size="sm"
                      :data-test="`announcement-editor-end-${option.value}`"
                    >
                      {{ option.label }}
                    </OToggleGroupItem>
                  </OFormToggleGroup>
                  <div v-if="values.end === 'after'" class="flex flex-wrap items-start gap-2">
                    <OButton
                      v-for="span in DURATION_PICKS"
                      :key="span.value"
                      variant="outline"
                      size="sm"
                      :active="values.duration === span.value"
                      :data-test="`announcement-editor-duration-${span.value}`"
                      @click="form.setFieldValue('duration', span.value)"
                      >{{ span.label }}</OButton
                    >
                    <OFormInput
                      name="duration"
                      width="xs"
                      :placeholder="t('announcements.form.durationPlaceholder')"
                      :aria-label="t('announcements.form.durationCustom')"
                      data-test="announcement-editor-duration"
                    />
                  </div>
                  <OFormInput
                    v-if="values.end === 'at'"
                    name="endsAt"
                    type="datetime-local"
                    width="md"
                    :aria-label="t('announcements.form.ends')"
                    data-test="announcement-editor-ends-at"
                  />
                  <span
                    class="text-text-secondary text-xs"
                    data-test="announcement-editor-schedule-summary"
                  >
                    {{ scheduleHint }}
                  </span>
                </div>

                <div class="flex flex-col gap-3">
                  <OFormSwitch
                    name="dismissible"
                    :label="t('announcements.form.dismissible')"
                    label-position="left"
                    off-tone="neutral"
                    state-text
                    class="w-full justify-between"
                    data-test="announcement-editor-dismissible"
                  />
                  <OSwitch
                    v-if="!isNew && values.dismissible"
                    v-model="resetDismissals"
                    :label="t('announcements.editor.resetDismissals')"
                    label-position="left"
                    off-tone="neutral"
                    state-text
                    class="w-full justify-between"
                    data-test="announcement-editor-reset-dismissals"
                  />
                </div>
              </div>
            </OFormSection>
          </div>
        </template>

        <template #after>
          <div class="bg-surface-subtle h-full min-h-0 overflow-y-auto p-5 max-md:p-4">
            <AnnouncementBannerPreviewPanel
              :banner="previewBanner"
              :hidden="hiddenByCritical"
              data-test="announcement-editor-preview"
            />
          </div>
        </template>
      </OSplitter>
    </OPageLayout>
  </OForm>

  <ODialog
    v-model:open="saveStyleOpen"
    size="sm"
    :title="t('announcements.styles.saveTitle')"
    :sub-title="t('announcements.styles.saveHint')"
    :primary-button-label="t('announcements.styles.saveConfirm')"
    :secondary-button-label="t('common.cancel')"
    :primary-button-disabled="!styleName.trim()"
    :primary-button-loading="isPending"
    data-test="announcement-editor-save-style-dialog"
    @click:secondary="saveStyleOpen = false"
    @click:primary="saveStyle"
  >
    <OInput
      v-model="styleName"
      :label="t('announcements.styles.name')"
      :placeholder="t('announcements.styles.namePlaceholder')"
      :error-message="styleError || undefined"
      data-test="announcement-editor-style-name"
    />
  </ODialog>

  <ODialog
    v-model:open="deleteStyleOpen"
    size="sm"
    :title="t('announcements.styles.deleteTitle')"
    :sub-title="t('announcements.styles.deleteHint')"
    :primary-button-label="t('common.delete')"
    primary-button-variant="destructive"
    :secondary-button-label="t('common.cancel')"
    :primary-button-loading="isPending"
    data-test="announcement-editor-delete-style-dialog"
    @click:secondary="deleteStyleOpen = false"
    @click:primary="deleteStyle"
  >
    <i18n-t
      keypath="announcements.styles.deleteMessage"
      tag="p"
      class="text-text-body text-sm"
      data-test="announcement-editor-delete-style-message"
    >
      <template #name
        ><span class="text-text-heading font-semibold break-all">{{
          deleteStyleName
        }}</span></template
      >
    </i18n-t>
  </ODialog>

  <EditorDraftDialogs :draft="bannerDraft" />
  <EditorDraftLeaveDialog
    v-if="!draftsKept"
    :open="unkeptLeave.open"
    :entity-label="bannerDraft.state.entityLabel"
    :saving="unkeptLeave.saving"
    :can-keep-draft="false"
    :signing-out="bannerDraft.state.signingOut"
    :can-save="bannerDraft.state.canSave"
    :forced="bannerDraft.state.signOutForced"
    @choose="chooseUnkeptLeave"
  />
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
  onBeforeRouteLeave,
  onBeforeRouteUpdate,
  useRouter,
  type RouteLocationNormalized,
} from "vue-router";
import { useStore } from "vuex";

import { BANNER_COLOR_PRESETS } from "@/constants/themes";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import EditorDraftLeaveDialog from "@/components/common/drafts/EditorDraftLeaveDialog.vue";
import { useEditorDraft, type EditorDraftLeaveChoice } from "@/composables/useEditorDraft";
import useBreakpoint from "@/composables/useBreakpoint";
import useNarrowPage from "@/composables/useNarrowPage";
import OButton from "@/lib/core/Button/OButton.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OFormColor from "@/lib/forms/Color/OFormColor.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import analytics from "@/services/product_analytics";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OOptionGroup from "@/lib/forms/OptionGroup/OOptionGroup.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import {
  BANNER_ICONS,
  CUSTOM_CHOICE,
  DEFAULT_CHOICE,
  DEFAULT_TEXT_SIZE,
  TEXT_SIZES,
  bannerIcon,
  colorChoiceFor,
} from "@/utils/announcementAppearance";
import {
  applyMessageFormat,
  insertAtCaret,
  type FormattedText,
  type MessageFormat,
} from "@/utils/announcementMarkdown";
import type { BannerVariantName } from "@/utils/announcementOrder";
import {
  MESSAGE_MAX_LENGTH,
  makeBannerSchema,
  messageChars,
  type BannerForm,
} from "./AnnouncementBannerEditor.schema";
import AnnouncementBannerPreviewPanel, {
  type PreviewBanner,
} from "./AnnouncementBannerPreviewPanel.vue";
import AnnouncementColorSwatches from "./AnnouncementColorSwatches.vue";
import {
  MAX_LINKS,
  VARIANTS,
  authoredFromDraft,
  authoredFromStyle,
  bannerStatus,
  hasCustomLook,
  isHiddenByCritical,
  bannerDraftKey,
  newBannerId,
  parseDurationMs,
  withoutStyle,
  type BannerDraft,
  type BannerStyle,
} from "./announcementDrafts";
import { formatStamp } from "./announcementSummaries";
import {
  AnnouncementConflictError,
  sameAuthored,
  useAnnouncementConfigUpdate,
} from "./useAnnouncementConfigUpdate";
import { useRovingRadio } from "./useRovingRadio";

const props = defineProps<{
  /** The banner being edited, already converted from the stored config. */
  draft: BannerDraft;
  /** Its position in the stored list, or null for a new banner. */
  index: number | null;
  /** Every other stored banner, to tell whether a critical one hides this promotion. */
  others: BannerDraft[];
  /** The banner exactly as stored when the editor opened, to detect a concurrent change on save. */
  original: Record<string, unknown> | null;
  /** The stored banner a duplicate was copied from, whose keys this editor does not edit carry over. */
  base?: Record<string, unknown> | null;
  /** Saved styles; refreshed in place when one is added or deleted. */
  styles: BannerStyle[];
}>();

const emit = defineEmits<{ (_e: "reload"): void }>();

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const { isMobile } = useBreakpoint();
const narrowPage = useNarrowPage();
const { update, isPending } = useAnnouncementConfigUpdate();

const FORM_ID = "announcement-banner-editor-form";
const CUSTOM_STYLE = "custom";
const STYLE_CHOICE_PREFIX = "style:";

const EMOJIS = [
  { name: "siren", char: "🚨" },
  { name: "fire", char: "🔥" },
  { name: "warning", char: "⚠️" },
  { name: "check", char: "✅" },
  { name: "cross", char: "❌" },
  { name: "chart", char: "📈" },
  { name: "bell", char: "🔔" },
  { name: "clock", char: "⏱️" },
  { name: "party", char: "🎉" },
  { name: "tools", char: "🛠️" },
  { name: "megaphone", char: "📣" },
  { name: "info", char: "ℹ️" },
] as const;

// Captured once: the parent's copies refresh when a style is saved, and the conflict check must not move with them.
const index = props.index;
let original = props.original;

const isNew = computed(() => index === null);
const splitPct = ref(narrowPage.value ? 65 : 55);
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const saveError = ref<I18nText | "">("");
const conflict = ref(false);
const resetDismissals = ref(false);

const VARIANT_HELP_KEYS = {
  info: "announcements.editor.variantHelp.info",
  warning: "announcements.editor.variantHelp.warning",
  critical: "announcements.editor.variantHelp.critical",
  promo: "announcements.editor.variantHelp.promo",
} as const;

const TEXT_SIZE_LABEL_KEYS = {
  small: "announcements.form.textSizeSmall",
  medium: "announcements.form.textSizeMedium",
  large: "announcements.form.textSizeLarge",
} as const;

const textSizeOptions = computed(() =>
  TEXT_SIZES.map((size) => ({ label: t(TEXT_SIZE_LABEL_KEYS[size]), value: size })),
);

const startOptions = computed(() => [
  { label: t("announcements.form.startNow"), value: "now" },
  { label: t("announcements.form.startAt"), value: "at" },
]);

const endOptions = computed(() => [
  { label: t("announcements.form.endNever"), value: "never" },
  { label: t("announcements.form.endAfter"), value: "after" },
  { label: t("announcements.form.endAt"), value: "at" },
]);

const DURATION_PICKS = computed(() => [
  { label: t("announcements.form.duration1h"), value: "1h" },
  { label: t("announcements.form.duration4h"), value: "4h" },
  { label: t("announcements.form.duration1d"), value: "1d" },
  { label: t("announcements.form.duration1w"), value: "1w" },
]);

/** Picking from the real org list beats typing identifiers that silently match nothing. */
const orgOptions = computed<SelectOption[]>(() =>
  (store.state.organizations ?? []).map((org: { identifier: string; name?: string }) => ({
    label:
      org.name && org.name !== org.identifier
        ? t("announcements.editor.orgOption", { name: org.name, id: org.identifier })
        : raw(org.identifier),
    value: org.identifier,
  })),
);

const audienceOptions = computed(() => [
  { label: t("announcements.form.orgsAll"), value: "all" },
  { label: t("announcements.editor.orgsSome"), value: "some" },
]);

// Which audience radio is lit is view state; the org list itself lives only in the form.
const audience = ref<"all" | "some">(props.draft.orgs.length ? "some" : "all");

const chooseAudience = (value: unknown) => {
  audience.value = value === "some" ? "some" : "all";
  if (audience.value === "all") form.setFieldValue("orgs", []);
};

const draftFromValues = (values: BannerForm): BannerDraft => ({
  id: values.id ?? "",
  message: values.message,
  variant: values.variant,
  start: values.start,
  startsAt: values.startsAt ?? "",
  end: values.end,
  duration: values.duration ?? "",
  endsAt: values.endsAt ?? "",
  dismissible: values.dismissible,
  links: values.links,
  orgs: values.orgs ?? [],
  textSize: values.textSize,
  colorLight: values.colorLight?.trim() ?? "",
  colorDark: values.colorDark?.trim() ?? "",
  icon: values.icon ?? "",
  styleId: values.styleId ?? "",
});

let leavingAfterSave = false;
// Set while the leave dialog's Save runs, so a successful save does not leave the editor itself.
let leaveSave: { saved: boolean } | null = null;

const form = useOForm<BannerForm>({
  defaultValues: { ...props.draft, links: props.draft.links.map((l) => ({ ...l })) } as BannerForm,
  // Passed as the schema itself, never a computed — a ref never resolves in TanStack's validator slot.
  schema: makeBannerSchema(t),
  validateOn: "leave",
  onSubmit: async (values) => {
    saveError.value = "";
    conflict.value = false;
    const draft = draftFromValues(values);
    if (isNew.value && !draft.id) draft.id = newBannerId();
    if (resetDismissals.value) draft.id = newBannerId();

    try {
      await update((latest) => {
        const banners = [...latest.banners];
        if (index === null) {
          banners.push(authoredFromDraft(draft, props.base ?? {}));
        } else if (sameAuthored(banners[index], original)) {
          banners[index] = authoredFromDraft(draft, banners[index]);
        } else {
          throw new AnnouncementConflictError();
        }
        return { ...latest, banners };
      });
      analytics.track(index === null ? "announcement_created" : "announcement_updated");
      toast({ variant: "success", message: savedMessage(draft) });
      if (leaveSave) {
        leaveSave.saved = true;
        return;
      }
      leavingAfterSave = true;
      bannerDraft.markSaved();
      goBack();
    } catch (error: any) {
      conflict.value = error instanceof AnnouncementConflictError;
      saveError.value = conflict.value
        ? t("announcements.editor.conflict")
        : raw(error?.response?.data?.message) || t("announcements.settings.saveFailed");
    }
  },
});

const values = form.useStore((state) => state.values);
const isDirty = form.useStore((state) => state.isDirty);

const messageLength = computed(() => messageChars(values.value.message ?? ""));

const STATUS_LABEL_KEYS = {
  live: "announcements.editor.statusLive",
  scheduled: "announcements.editor.statusScheduled",
  ended: "announcements.editor.statusEnded",
} as const;

const storedStatusLabel = computed(() =>
  isNew.value ? undefined : t(STATUS_LABEL_KEYS[bannerStatus(props.draft)]),
);

const pendingStatus = computed(() => bannerStatus(draftFromValues(values.value)));

const saveLabel = computed(() => {
  if (pendingStatus.value === "live") return t("announcements.editor.publishNow");
  if (pendingStatus.value === "scheduled") return t("announcements.editor.schedule");
  return t("common.save");
});

/** One line saying when the banner will actually be up, so the two choices read as a sentence. */
const scheduleHint = computed(() => {
  const v = values.value;
  const startMs = v.start === "at" && v.startsAt ? new Date(v.startsAt).getTime() : null;
  const from: string = startMs ? formatStamp(startMs) : t("announcements.form.hintPublish");

  let until: string = t("announcements.form.hintRemoved");
  const spanMs = v.end === "after" ? parseDurationMs(v.duration ?? "") : null;
  if (spanMs) until = formatStamp((startMs ?? Date.now()) + spanMs);
  if (v.end === "at" && v.endsAt) until = formatStamp(new Date(v.endsAt).getTime());

  return t("announcements.form.scheduleHint", { from, until, zone: timeZone });
});

const savedMessage = (draft: BannerDraft): I18nText => {
  const status = bannerStatus(draft);
  if (status === "scheduled") {
    return t("announcements.editor.savedScheduled", {
      time: formatStamp(new Date(draft.startsAt).getTime()),
    });
  }
  if (status === "ended") return t("announcements.editor.savedEnded");
  return draft.orgs.length
    ? t("announcements.editor.savedLiveSome", { count: draft.orgs.length }, draft.orgs.length)
    : t("announcements.editor.savedLiveAll");
};

// An outage notice should stay up by default; the author can still allow dismissing it.
watch(
  () => values.value.variant,
  (variant, previous) => {
    if (variant === "critical" && previous !== "critical") form.setFieldValue("dismissible", false);
  },
);

const previewBanner = computed<PreviewBanner>(() => ({
  message: values.value.message ?? "",
  variant: values.value.variant,
  textSize: values.value.textSize,
  colorLight: values.value.colorLight ?? "",
  colorDark: values.value.colorDark ?? "",
  icon: values.value.icon ?? "",
  links: values.value.links.map((link) => link.text.trim()).filter(Boolean),
  dismissible: values.value.dismissible,
}));

const hiddenByCritical = computed(() =>
  isHiddenByCritical(draftFromValues(values.value), props.others),
);

// ── Link buttons ──────────────────────────────────────────────────────────

const addLink = () => {
  if (values.value.links.length >= MAX_LINKS) return;
  form.setFieldValue("links", [...values.value.links, { text: "", url: "" }]);
};

const removeLink = (position: number) => {
  form.setFieldValue(
    "links",
    values.value.links.filter((_, i) => i !== position),
  );
};

// ── Style ─────────────────────────────────────────────────────────────────

const selectedStyle = computed(() => props.styles.find((s) => s.id === values.value.styleId));

const initialStyleChoice = () => {
  if (props.styles.some((s) => s.id === props.draft.styleId)) {
    return `${STYLE_CHOICE_PREFIX}${props.draft.styleId}`;
  }
  return hasCustomLook(props.draft) ? CUSTOM_STYLE : props.draft.variant;
};

// View state: a Custom look that happens to match the defaults must still read as Custom.
const styleChoice = ref<string>(initialStyleChoice());

const shownIcon = computed(() => values.value.icon || bannerIcon(values.value.variant));

const iconLabel = (icon: string) => t(`announcements.icons.${icon}` as I18nKey);

const iconRadio = useRovingRadio(
  () => BANNER_ICONS,
  () => shownIcon.value,
  (icon) => form.setFieldValue("icon", icon),
);

const styleOptions = computed<{ value: string; label: string; icon: IconName; testId: string }[]>(
  () => [
    ...VARIANTS.map((variant) => ({
      value: variant,
      label: t(`announcements.variants.${variant}`),
      icon: bannerIcon(variant),
      testId: variant,
    })),
    ...props.styles.map((style) => ({
      value: `${STYLE_CHOICE_PREFIX}${style.id}`,
      label: style.name,
      icon: bannerIcon("info", style.icon),
      testId: style.id,
    })),
    {
      value: CUSTOM_STYLE,
      label: t("announcements.styles.custom"),
      icon: "tune",
      testId: CUSTOM_STYLE,
    },
  ],
);

const isLookOnly = computed(() => styleChoice.value === CUSTOM_STYLE || !!selectedStyle.value);

const styleRadio = useRovingRadio(
  () => styleOptions.value.map((option) => option.value),
  () => styleChoice.value,
  (choice) => chooseStyle(choice),
);

const styleHelp = computed(() => {
  if (styleChoice.value === CUSTOM_STYLE) return t("announcements.styles.customHelp");
  if (selectedStyle.value) return t("announcements.styles.savedHelp");
  return t(VARIANT_HELP_KEYS[values.value.variant]);
});

// Which swatch is lit is view state; the colours themselves live only in the form.
const colorChoice = ref(colorChoiceFor(props.draft.colorLight, props.draft.colorDark));

type Look = Pick<BannerStyle, "icon" | "textSize" | "colorLight" | "colorDark">;

// Arrowing through the style radios selects each one passed, so a custom look is kept to restore on return.
let customLook: Look | null = null;

// The severity "Treat as critical" returns to when switched off.
let calmVariant: BannerVariantName =
  props.draft.variant === "critical" ? "info" : props.draft.variant;

const currentLook = (): Look => ({
  icon: values.value.icon ?? "",
  textSize: values.value.textSize,
  colorLight: values.value.colorLight ?? "",
  colorDark: values.value.colorDark ?? "",
});

const applyLook = (look: Look) => {
  form.setFieldValue("icon", look.icon);
  form.setFieldValue("textSize", look.textSize);
  form.setFieldValue("colorLight", look.colorLight);
  form.setFieldValue("colorDark", look.colorDark);
  colorChoice.value = colorChoiceFor(look.colorLight, look.colorDark);
};

// Custom and saved styles change only the look; severity still drives ordering, screen readers and promo hiding.
const chooseStyle = (choice: string) => {
  if (styleChoice.value === CUSTOM_STYLE && choice !== CUSTOM_STYLE) customLook = currentLook();
  styleChoice.value = choice;
  if (choice === CUSTOM_STYLE) {
    form.setFieldValue("styleId", "");
    if (customLook) applyLook(customLook);
    return;
  }

  const style = props.styles.find((s) => `${STYLE_CHOICE_PREFIX}${s.id}` === choice);
  if (style) {
    applyLook(style);
    form.setFieldValue("styleId", style.id);
    return;
  }
  form.setFieldValue("variant", choice as BannerVariantName);
  form.setFieldValue("styleId", "");
  applyLook({ icon: "", textSize: DEFAULT_TEXT_SIZE, colorLight: "", colorDark: "" });
};

const setCritical = (on: unknown) => {
  if (values.value.variant !== "critical") calmVariant = values.value.variant;
  form.setFieldValue("variant", on ? "critical" : calmVariant);
};

const chooseColor = (choice: string) => {
  colorChoice.value = choice;
  if (choice === CUSTOM_CHOICE) return;

  const preset = BANNER_COLOR_PRESETS.find((p) => p.key === choice);
  form.setFieldValue("colorLight", choice === DEFAULT_CHOICE ? "" : (preset?.light ?? ""));
  form.setFieldValue("colorDark", choice === DEFAULT_CHOICE ? "" : (preset?.dark ?? ""));
};

const saveStyleOpen = ref(false);
const deleteStyleOpen = ref(false);
// Set on open and never cleared: the deleted style leaves the list before the dialog finishes closing.
const deleteStyleName = ref("");
const styleName = ref("");
const styleError = ref<I18nText | "">("");

const openSaveStyle = () => {
  styleName.value = "";
  styleError.value = "";
  saveStyleOpen.value = true;
};

const saveStyle = async () => {
  const name = styleName.value.trim();
  const v = values.value;
  const style: BannerStyle = {
    id: newBannerId("style"),
    name,
    icon: v.icon ?? "",
    textSize: v.textSize,
    colorLight: v.colorLight?.trim() ?? "",
    colorDark: v.colorDark?.trim() ?? "",
  };

  try {
    await update((latest) => ({ ...latest, styles: [...latest.styles, authoredFromStyle(style)] }));
    analytics.track("announcement_style_saved");
    form.setFieldValue("styleId", style.id);
    styleChoice.value = `${STYLE_CHOICE_PREFIX}${style.id}`;
    saveStyleOpen.value = false;
    toast({ variant: "success", message: t("announcements.styles.saved", { name }) });
  } catch (error: any) {
    styleError.value =
      raw(error?.response?.data?.message) || t("announcements.settings.saveFailed");
  }
};

const openDeleteStyle = () => {
  deleteStyleName.value = selectedStyle.value?.name ?? "";
  deleteStyleOpen.value = true;
};

const deleteStyle = async () => {
  const style = selectedStyle.value;
  if (!style) return;
  try {
    await update((latest) => ({
      ...latest,
      styles: latest.styles.filter((s) => s.id !== style.id),
      banners: latest.banners.map((banner) => withoutStyle(banner, style.id)),
    }));
    analytics.track("announcement_style_deleted");
    if (original) original = withoutStyle(original, style.id);
    // The banner keeps the look it copied, now as its own custom look.
    form.setFieldValue("styleId", "");
    styleChoice.value = CUSTOM_STYLE;
    toast({ variant: "success", message: t("announcements.styles.deleted", { name: style.name }) });
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("announcements.settings.saveFailed"),
    });
  } finally {
    deleteStyleOpen.value = false;
  }
};

// ── Message toolbar ───────────────────────────────────────────────────────

const messageFieldRef = ref<HTMLElement | null>(null);

const formatActions = computed<{ format: MessageFormat; icon: IconName; label: I18nText }[]>(() => [
  { format: "bold", icon: "format-bold", label: t("announcements.editor.toolbar.bold") },
  { format: "italic", icon: "format-italic", label: t("announcements.editor.toolbar.italic") },
  { format: "code", icon: "code", label: t("announcements.editor.toolbar.code") },
  { format: "link", icon: "link", label: t("announcements.editor.toolbar.link") },
]);

const messageTextarea = () => messageFieldRef.value?.querySelector("textarea") ?? null;

const writeMessage = async (next: FormattedText) => {
  form.setFieldValue("message", next.value);
  await nextTick();
  const textarea = messageTextarea();
  textarea?.focus();
  textarea?.setSelectionRange(next.selectionStart, next.selectionEnd);
};

const selection = () => {
  const textarea = messageTextarea();
  const value = values.value.message ?? "";
  return {
    value,
    start: textarea?.selectionStart ?? value.length,
    end: textarea?.selectionEnd ?? value.length,
  };
};

const applyFormat = (format: MessageFormat) => {
  const { value, start, end } = selection();
  void writeMessage(
    applyMessageFormat(value, start, end, format, t("announcements.editor.toolbar.placeholder")),
  );
};

const insertEmoji = (emoji: string) => {
  const { value, start, end } = selection();
  void writeMessage(insertAtCaret(value, start, end, emoji));
};

// ── Leaving ───────────────────────────────────────────────────────────────

// A continued draft is restored by a form reset, which clears the form's own dirty flag.
const continuedDraft = ref(false);

const hasUnsavedChanges = () =>
  !leavingAfterSave &&
  (isDirty.value ||
    continuedDraft.value ||
    resetDismissals.value ||
    (audience.value === "some") !== !!props.draft.orgs.length);

interface BannerDraftData {
  values: BannerForm;
  resetDismissals: boolean;
  audience: "all" | "some";
  styleChoice: string;
  colorChoice: string;
}

const openedDraftKey = bannerDraftKey(props.original);
const sourceDraftKey = bannerDraftKey(props.base);
// A legacy banner without an id, or a copy of one, has no key that survives an edit, so its work is never kept as a draft.
const draftsKept = index === null ? !props.base || !!sourceDraftKey : !!openedDraftKey;

/** Runs the editor's save without leaving; resolves true on success. */
const saveInPlace = async (): Promise<boolean> => {
  const run = { saved: false };
  leaveSave = run;
  try {
    await form.handleSubmit();
  } finally {
    leaveSave = null;
  }
  return run.saved;
};

const leavesEditor = (to: RouteLocationNormalized, from: RouteLocationNormalized) =>
  to.path !== from.path ||
  to.query.index !== from.query.index ||
  to.query.duplicate !== from.query.duplicate;

const bannerDraft = useEditorDraft<BannerDraftData>({
  kind: "announcement_banner",
  entityLabel: () => t("common.editorDraft.entities.announcement_banner"),
  entityId: () => (index === null ? null : openedDraftKey),
  newVariant: () => (sourceDraftKey ? `duplicate:${sourceDraftKey}` : null),
  snapshot: () => ({
    values: JSON.parse(JSON.stringify(values.value)) as BannerForm,
    resetDismissals: resetDismissals.value,
    audience: audience.value,
    styleChoice: styleChoice.value,
    colorChoice: colorChoice.value,
  }),
  apply: (data) => {
    // A saved banner keeps its id, so the draft can never re-key it.
    form.reset({ ...data.values, id: index === null ? data.values.id : values.value.id });
    resetDismissals.value = data.resetDismissals;
    audience.value = data.audience;
    styleChoice.value = data.styleChoice;
    colorChoice.value = data.colorChoice;
    continuedDraft.value = true;
  },
  base: () => (index === null ? null : original),
  hasChanges: hasUnsavedChanges,
  save: saveInPlace,
  leaveOnRouteUpdate: leavesEditor,
});

// Without a draft the shared leave dialog still asks, offering only Save or Discard, or only Discard once the password changed.
const unkeptLeave = reactive({ open: false, saving: false });
let resolveUnkeptLeave: ((allowed: boolean) => void) | null = null;

const settleUnkeptLeave = (allowed: boolean) => {
  const resolve = resolveUnkeptLeave;
  resolveUnkeptLeave = null;
  resolve?.(allowed);
};

const askUnkeptLeave = (): boolean | Promise<boolean> => {
  if (draftsKept) return true;
  // A second leave while the dialog's Save runs must not stack another dialog.
  if (unkeptLeave.saving) return false;
  // A newer navigation has already cancelled the earlier one, so the open dialog now answers for it.
  settleUnkeptLeave(false);
  if (!hasUnsavedChanges()) {
    unkeptLeave.open = false;
    return true;
  }
  unkeptLeave.open = true;
  return new Promise<boolean>((resolve) => {
    resolveUnkeptLeave = resolve;
  });
};

const chooseUnkeptLeave = async (choice: EditorDraftLeaveChoice) => {
  const resolve = resolveUnkeptLeave;
  if (!resolve || unkeptLeave.saving) return;
  if (choice === "save" && !bannerDraft.state.canSave) return;
  let allowed = choice === "discard";
  if (choice === "save") {
    unkeptLeave.saving = true;
    allowed = await saveInPlace().catch(() => false);
    unkeptLeave.saving = false;
  }
  if (allowed) leavingAfterSave = true;
  unkeptLeave.open = false;
  if (resolveUnkeptLeave === resolve) resolveUnkeptLeave = null;
  resolve(allowed);
};

onBeforeRouteLeave(askUnkeptLeave);
onBeforeRouteUpdate((to, from) => (leavesEditor(to, from) ? askUnkeptLeave() : true));

// A reload or tab close skips the router, so the browser's own prompt has to cover it.
const warnOnUnload = (event: BeforeUnloadEvent) => {
  if (hasUnsavedChanges()) event.preventDefault();
};

onMounted(async () => {
  window.addEventListener("beforeunload", warnOnUnload);
  if (draftsKept) await bannerDraft.start();
});
onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", warnOnUnload);
  settleUnkeptLeave(false);
});

// Reload means taking the stored banner over the edits, so they are not kept as a draft either.
const reload = () => {
  leavingAfterSave = true;
  bannerDraft.discard();
  emit("reload");
};

const goBack = () => {
  void router.push({
    name: "announcementBanners",
    query: { org_identifier: store.state.selectedOrganization?.identifier },
  });
};

// Exposed so a test can drive the real submit and the toolbar without a browser selection.
defineExpose({ form, applyFormat, chooseStyle, addLink });
</script>
