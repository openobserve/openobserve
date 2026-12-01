<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div>
    <ODropdown align="end">
      <template #trigger>
        <OButton
          variant="ghost"
          size="icon-sm"
          icon-left="more-horiz"
          :aria-label="t('alerts.incidents.review.export.label')"
          :disabled="busy"
        />
      </template>
      <ODropdownItem icon-left="link" @select="copy(reviewHref)">
        {{
          t(
            published
              ? "alerts.incidents.review.export.reshare"
              : "alerts.incidents.review.export.copyLink",
          )
        }}
      </ODropdownItem>
      <ODropdownItem v-if="statement" @select="copy(statement)">
        {{ t("alerts.incidents.review.export.copyStatement") }}
      </ODropdownItem>
      <ODropdownSub v-for="variant in variants" :key="variant" :text-value="label(variant)">
        <template #trigger>{{ label(variant) }}</template>
        <ODropdownItem
          v-for="format in formats"
          :key="format"
          icon-left="file-download"
          @select="download(variant, format)"
        >
          {{ label(format) }}
        </ODropdownItem>
      </ODropdownSub>
    </ODropdown>
    <p v-if="error" role="alert" class="text-badge-error-soft-text mt-1 text-xs">{{ error }}</p>
    <p class="sr-only" role="status">{{ copyStatus }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { isAxiosError } from "axios";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import incidents from "@/services/incidents";
import type { ReviewFormat, ReviewVariant } from "@/ts/interfaces/incidentReview";
import { useI18nTyped } from "@/types/i18n";
import { downloadFile } from "@/utils/dom";

const props = defineProps<{
  org: string;
  incidentId: string;
  reviewHref: string;
  published: boolean;
  statement?: string | null;
  canSkip?: boolean;
}>();
const emit = defineEmits<{ skip: [] }>();
const { t } = useI18nTyped();
const variants: ReviewVariant[] = ["leadership", "engineering"];
const formats: ReviewFormat[] = ["md", "html", "pdf"];
const label = (value: ReviewVariant | ReviewFormat) => t(`alerts.incidents.review.export.${value}`);
const busy = ref(false);
const error = ref("");
const copyStatus = ref("");

async function copy(text: string) {
  error.value = "";
  copyStatus.value = "";
  try {
    await navigator.clipboard.writeText(text);
    copyStatus.value = t("alerts.incidents.review.export.copied");
  } catch {
    error.value = t("alerts.incidents.review.export.copyFailed");
  }
}

async function download(variant: ReviewVariant, format: ReviewFormat) {
  busy.value = true;
  error.value = "";
  try {
    const { data } = await incidents.exportReview(props.org, props.incidentId, variant, format);
    if (!downloadFile(`incident-review.${format}`, data)) {
      error.value = t("alerts.incidents.review.export.failed");
    }
  } catch (failure) {
    error.value =
      format === "pdf" && isAxiosError(failure) && failure.response?.status === 503
        ? t("alerts.incidents.review.export.pdfUnavailable")
        : t("alerts.incidents.review.export.failed");
  } finally {
    busy.value = false;
  }
}
</script>
