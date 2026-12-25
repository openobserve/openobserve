<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOForm } from "@/lib/forms/Form/useOForm";
import {
  FEED_KINDS,
  FEED_SEVERITIES,
  FEED_TLPS,
  type Feed,
  type FeedKind,
} from "@/services/securityIntelFeeds";
import { saveIntelFeedMutation } from "@/services/securityIntelFeeds.queries";
import { detectionSaveFailure } from "@/utils/security/detectionFolder";
import {
  FEED_KIND_DEFAULTS,
  FEED_KIND_LABELS,
  FEED_TLP_LABELS,
  MAX_CADENCE_MINUTES,
  MIN_CADENCE_MINUTES,
  feedDefaults,
  feedPayload,
  makeFeedSchema,
  type FeedFormValues,
} from "./SecurityIntelFeedDialog.schema";

const props = defineProps<{
  open: boolean;
  orgId: string;
  /** The feed being edited; absent creates one. */
  feed?: Feed | null;
  /** Other feeds' names; the server refuses a duplicate. */
  existingNames: readonly string[];
}>();
const emit = defineEmits<{ "update:open": [open: boolean]; saved: [feed: Feed] }>();

const { t } = useI18nTyped();
const FORM_ID = "security-intel-feed-form";
const save = useMutation(computed(() => saveIntelFeedMutation(props.orgId)));
const saveError = ref<I18nText | null>(null);
const schema = makeFeedSchema(t, () =>
  props.existingNames.filter((n) => n.toLowerCase() !== props.feed?.name.toLowerCase()),
);
const form = useOForm<FeedFormValues>({
  defaultValues: feedDefaults(props.feed),
  schema,
  onSubmit,
});
const kind = form.useStore((s: { values: FeedFormValues }) => s.values.kind);

const kindOptions = FEED_KINDS.map((k) => ({ label: FEED_KIND_LABELS[k], value: k }));
const severityOptions = computed(() =>
  FEED_SEVERITIES.map((s) => ({ label: t(`siem.severity.${s}`), value: s })),
);
const tlpOptions = FEED_TLPS.map((v) => ({ label: FEED_TLP_LABELS[v], value: v }));

// The select's own handler may run first, so the form's kind can already be the new one.
let lastKind: FeedKind = form.state.values.kind;

/** Swaps in the new source's header and URL unless the user already typed their own. */
function onKindChange(next: FeedKind) {
  const before = FEED_KIND_DEFAULTS[lastKind];
  const after = FEED_KIND_DEFAULTS[next];
  lastKind = next;
  const header = form.state.values.credentialHeader.trim();
  if (!header || header === before.header) form.setFieldValue("credentialHeader", after.header);
  const url = form.state.values.url.trim();
  if (!url || url === before.url) form.setFieldValue("url", after.url);
}

async function onSubmit(value: FeedFormValues) {
  saveError.value = null;
  try {
    const saved = await save.mutateAsync({ id: props.feed?.id, body: feedPayload(value) });
    toast({
      variant: "success",
      message: t("siem.intel.feeds.saved", { name: saved?.name ?? value.name.trim() }),
    });
    emit("saved", saved);
    emit("update:open", false);
  } catch (e) {
    const { reason, forbidden } = detectionSaveFailure(e);
    saveError.value = reason
      ? raw(reason)
      : forbidden
        ? t("siem.intel.feeds.forbidden")
        : t("siem.intel.feeds.saveFailed");
  }
}
</script>

<template>
  <ODialog
    :open="open"
    size="md"
    :title="feed ? t('siem.intel.feeds.form.editTitle') : t('siem.intel.feeds.form.addTitle')"
    :sub-title="t('siem.intel.feeds.form.subtitle')"
    :form-id="FORM_ID"
    :primary-button-label="feed ? t('siem.intel.feeds.form.save') : t('siem.intel.feeds.add')"
    primary-button-data-test="security-intel-feed-form-submit"
    :secondary-button-label="t('siem.intel.form.cancel')"
    data-test="security-intel-feed-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OBanner
      v-if="saveError"
      variant="error-soft"
      icon="error-outline"
      dense
      class="mb-4"
      data-test="security-intel-feed-form-error"
      >{{ saveError }}</OBanner
    >
    <OForm :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <div class="grid grid-cols-2 gap-4 max-md:grid-cols-1">
        <OFormInput
          name="name"
          :label="t('siem.intel.feeds.form.name')"
          required
          data-test="security-intel-feed-form-name"
        />
        <OFormSelect
          name="kind"
          :label="t('siem.intel.feeds.form.kind')"
          :options="kindOptions"
          :searchable="false"
          data-test="security-intel-feed-form-kind"
          @update:model-value="(v: FeedKind) => onKindChange(v)"
        />
      </div>
      <OFormInput
        name="url"
        :label="t('siem.intel.feeds.form.url')"
        :help-text="t('siem.intel.feeds.form.urlHelp')"
        required
        data-test="security-intel-feed-form-url"
      />
      <OFormInput
        v-if="kind === 'taxii21'"
        name="collection"
        :label="t('siem.intel.feeds.form.collection')"
        :help-text="t('siem.intel.feeds.form.collectionHelp')"
        data-test="security-intel-feed-form-collection"
      />
      <div class="grid grid-cols-2 gap-4 max-md:grid-cols-1">
        <OFormInput
          name="credentialHeader"
          :label="t('siem.intel.feeds.form.header')"
          :help-text="kind === 'cisa_kev' ? t('siem.intel.feeds.form.headerNone') : undefined"
          data-test="security-intel-feed-form-header"
        />
        <OFormInput
          name="credentialValue"
          :label="t('siem.intel.feeds.form.value')"
          :help-text="
            t('siem.intel.feeds.form.valueHelp', {
              example: raw(FEED_KIND_DEFAULTS[kind].example),
            })
          "
          data-test="security-intel-feed-form-value"
        />
      </div>
      <div class="grid grid-cols-2 gap-4 max-md:grid-cols-1">
        <OFormInput
          name="cadence"
          type="number"
          :min="MIN_CADENCE_MINUTES"
          :max="MAX_CADENCE_MINUTES"
          :label="t('siem.intel.feeds.form.cadence')"
          :help-text="t('siem.intel.feeds.form.cadenceHelp', { min: MIN_CADENCE_MINUTES })"
          data-test="security-intel-feed-form-cadence"
        />
        <OFormInput
          name="jitter"
          type="number"
          :min="0"
          :label="t('siem.intel.feeds.form.jitter')"
          :help-text="t('siem.intel.feeds.form.jitterHelp')"
          data-test="security-intel-feed-form-jitter"
        />
        <OFormInput
          name="confidence"
          type="number"
          :min="0"
          :max="100"
          :label="t('siem.intel.feeds.form.confidence')"
          :help-text="t('siem.intel.feeds.form.defaultsHelp')"
          data-test="security-intel-feed-form-confidence"
        />
        <OFormSelect
          name="severity"
          :label="t('siem.intel.feeds.form.severity')"
          :options="severityOptions"
          :searchable="false"
          data-test="security-intel-feed-form-severity"
        />
        <OFormSelect
          name="tlp"
          :label="t('siem.intel.feeds.form.tlp')"
          :options="tlpOptions"
          :searchable="false"
          data-test="security-intel-feed-form-tlp"
        />
      </div>
      <OFormSwitch
        name="enabled"
        :label="t('siem.intel.feeds.form.enabled')"
        data-test="security-intel-feed-form-enabled"
      />
    </OForm>
  </ODialog>
</template>
