<template>
  <ODrawer
    v-if="chipLabel || open"
    :open="open"
    :title="title"
    :form-id="primaryAction && mode !== 'relink' ? formId : undefined"
    :primary-button-label="primaryAction"
    :primary-button-icon-left="mode === 'publish' ? 'public' : undefined"
    primary-button-data-test="incident-status-page-submit"
    :primary-button-loading="write.isPending.value"
    :persistent="write.isPending.value"
    :show-close="!write.isPending.value"
    :secondary-button-label="t(primaryAction ? 'common.cancel' : 'common.close')"
    :neutral-button-label="resolveAction"
    data-test="incident-status-page-drawer"
    @update:open="setOpen"
    @click:secondary="setOpen(false)"
    @click:neutral="startResolve"
    @click:primary="relink"
  >
    <template #trigger>
      <OTag
        :label="chipLabel"
        :variant="state?.page_removed || !post ? 'warning-soft' : 'default-soft'"
        icon="public"
        size="md"
        data-test="incident-status-page-chip"
        clickable
      />
    </template>

    <template #header>
      <div class="flex items-center gap-2">
        <OIcon name="public" size="sm" class="text-text-secondary" />
        <span class="text-base font-semibold">{{ title }}</span>
      </div>
    </template>

    <template v-if="mode === 'publish' && author" #footer-left>
      <span class="text-text-secondary text-xs">
        {{ t("alerts.incidents.statusPage.postsAs", { name: author }) }}
      </span>
    </template>

    <div class="flex flex-col gap-4">
      <div v-if="pageName" class="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span class="text-text-secondary">{{ t("alerts.incidents.statusPage.page") }}</span>
        <strong class="text-text-heading">{{ pageName }}</strong>
        <span v-if="pageDetails" class="text-text-secondary text-xs">{{ pageDetails }}</span>
      </div>

      <OForm
        v-if="mode === 'publish' && preview"
        :id="formId"
        :schema="publishSchema"
        :default-values="statusPagePublishDefaults(preview)"
        class="flex flex-col gap-4"
        @submit="publish"
      >
        <OFormSelect
          name="component_ids"
          :label="t('alerts.incidents.statusPage.components')"
          :options="componentOptions"
          :help-text="servicesHint"
          :loading="pageQuery.isFetching.value"
          :max-visible-chips="componentOptions.length"
          :disabled="write.isPending.value"
          data-test="incident-status-page-components"
          size="sm"
          multiple
        />
        <p v-if="pageQuery.isError.value" class="text-text-secondary text-xs" role="status">
          {{ t("alerts.incidents.statusPage.componentsUnavailable") }}
        </p>
        <div class="flex flex-col gap-1">
          <OFormToggleGroup
            name="impact"
            :label="t('alerts.incidents.statusPage.impactLabel')"
            :disabled="write.isPending.value"
            data-test="incident-status-page-impact"
            label-position="top"
            mobile-dropdown
          >
            <OToggleGroupItem
              v-for="impact in statusPageImpacts"
              :key="impact"
              :value="impact"
              :data-test="`incident-status-page-impact-${impact}`"
              size="sm"
            >
              {{ t(`alerts.incidents.statusPage.impact.${impact}`) }}
            </OToggleGroupItem>
          </OFormToggleGroup>
          <p class="text-text-secondary text-xs">
            {{
              t("alerts.incidents.statusPage.impactHint", {
                severity: incident.severity,
                impact: t(
                  `alerts.incidents.statusPage.impact.${preview.impact ?? "none"}`,
                ).toLocaleLowerCase(locale),
              })
            }}
          </p>
        </div>
        <OFormInput
          name="title"
          :label="t('alerts.incidents.statusPage.title')"
          :disabled="write.isPending.value"
          data-test="incident-status-page-title"
          size="sm"
        />
        <OFormTextarea
          name="body"
          :label="t('alerts.incidents.statusPage.message')"
          :help-text="t('alerts.incidents.statusPage.messageHint')"
          :disabled="write.isPending.value"
          data-test="incident-status-page-message"
          size="sm"
          :rows="4"
        />
        <div
          class="border-border-subtle bg-surface-panel rounded-default text-text-body flex flex-col gap-2 border p-3 text-sm"
        >
          <div class="flex items-start gap-2">
            <OIcon name="show-chart" size="sm" class="text-text-secondary shrink-0" />
            <i18n-t
              tag="span"
              scope="global"
              keypath="alerts.incidents.statusPage.verificationDetail"
            >
              <template #rule>
                <strong class="text-text-heading">
                  {{ t("alerts.incidents.statusPage.verificationRule") }}
                </strong>
              </template>
            </i18n-t>
          </div>
          <div class="flex items-start gap-2">
            <OIcon name="replay" size="sm" class="text-text-secondary shrink-0" />
            {{ t("alerts.incidents.statusPage.reopenRule") }}
          </div>
          <div class="flex items-start gap-2">
            <OIcon name="send" size="sm" class="text-text-secondary shrink-0" />
            {{ t("alerts.incidents.statusPage.mirrorRule") }}
          </div>
        </div>
      </OForm>

      <div
        v-else-if="mode === 'publish'"
        class="text-text-secondary flex items-center gap-2 text-sm"
        role="status"
      >
        <template v-if="previewQuery.isPending.value">
          <OSpinner size="sm" />
          {{ t("common.loading") }}
        </template>
        <template v-else>
          {{ t("alerts.incidents.statusPage.loadFailed") }}
          <OButton
            size="xs"
            variant="link"
            data-test="incident-status-page-preview-retry"
            @click="previewQuery.refetch()"
          >
            {{ t("common.retry") }}
          </OButton>
        </template>
      </div>

      <template v-else>
        <p v-if="chipLabel" class="text-text-secondary text-sm">{{ chipLabel }}</p>
        <h3 v-if="notice?.title" class="text-text-heading text-sm font-semibold">
          {{ notice.title }}
        </h3>
        <p v-if="notice?.body" class="text-text-body text-sm wrap-anywhere whitespace-pre-wrap">
          {{ notice.body }}
        </p>
        <div v-if="noticeComponents.length" class="flex flex-wrap gap-1">
          <OTag
            v-for="component in noticeComponents"
            :key="component.id"
            :label="component.label"
          />
        </div>
        <p v-if="mode === 'relink' && !readOnly" class="text-text-secondary text-sm">
          {{ t("alerts.incidents.statusPage.relinkHint") }}
        </p>
        <OForm
          v-if="messageMode"
          :id="formId"
          :key="messageMode"
          :schema="messageSchema"
          :default-values="statusPageMessageDefaults"
          @submit="submitMessage"
        >
          <OFormTextarea
            name="text"
            :label="
              t(
                messageMode === 'resolve'
                  ? 'alerts.incidents.statusPage.resolveReason'
                  : 'alerts.incidents.statusPage.message',
              )
            "
            :disabled="write.isPending.value"
            :data-test="`incident-status-page-${messageMode}-message`"
            size="sm"
            :rows="4"
          />
        </OForm>
      </template>
      <p v-if="error" class="text-badge-error-soft-text text-compact" role="alert">{{ error }}</p>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed, ref, useId, watch } from "vue";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { incidentRequestError, type Incident } from "@/services/incidents";
import type { StatusPageAction } from "@/services/incidentStatusPage";
import {
  canUpdateStatusPage,
  incidentStatusPageDetailsQuery,
  incidentStatusPagePreviewQuery,
  incidentStatusPageQuery,
  writeIncidentStatusPageMutation,
} from "@/services/incidentStatusPage.queries";
import analytics from "@/services/product_analytics";
import type { StatusPageImpact } from "@/ts/interfaces/incidentFieldsSurface";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  statusPageImpacts,
  statusPageMessageDefaults,
  statusPageMessageSchema,
  statusPagePublishDefaults,
  statusPagePublishSchema,
  type StatusPageMessageValues,
  type StatusPagePublishValues,
} from "./IncidentStatusPage.schema";

const props = defineProps<{ incident: Incident; affectedServices?: readonly string[] }>();

const { t, locale } = useI18nTyped();
const store = useStore();
const formId = useId();
const open = ref(false);
const resolving = ref(false);
const error = ref("");
const org = computed(() => props.incident.org_id);
const id = computed(() => props.incident.id);
const status = useQuery(() => ({
  ...incidentStatusPageQuery(org.value, id.value),
  enabled: !!org.value && !!id.value && !props.incident.security_case,
}));
const state = computed(() =>
  status.isSuccess.value && !props.incident.security_case ? status.data.value : undefined,
);
const post = computed(() => state.value?.post);
const notice = computed(() => state.value?.notice);
const readOnly = computed(() => props.incident.archived_at != null);
const mode = computed(() => {
  if (post.value && (state.value?.page_removed || post.value.state === "detached")) return "relink";
  if (!post.value && state.value?.configured && !readOnly.value) return "publish";
  if (!readOnly.value && canUpdateStatusPage(state.value))
    return resolving.value ? "resolve" : "updates";
  return "view";
});
const messageMode = computed(() =>
  mode.value === "updates" || mode.value === "resolve" ? mode.value : undefined,
);
const previewQuery = useQuery(() => ({
  ...incidentStatusPagePreviewQuery(org.value, id.value),
  enabled: open.value && mode.value === "publish",
}));
const preview = computed(() => {
  const draft = previewQuery.data.value;
  return mode.value === "publish" && previewQuery.isSuccess.value && draft?.page_id
    ? draft
    : undefined;
});
const pageId = computed(() => post.value?.page_id ?? preview.value?.page_id ?? "");
const pageQuery = useQuery(() => ({
  ...incidentStatusPageDetailsQuery(org.value, pageId.value),
  enabled: open.value && !!pageId.value && !state.value?.page_removed,
}));
const write = useMutation(() => writeIncidentStatusPageMutation(org.value, id.value));
const publishSchema = computed(() => statusPagePublishSchema(t));
const messageSchema = computed(() => statusPageMessageSchema(t, messageMode.value ?? "updates"));

const chipLabel = computed(() => {
  if (state.value?.page_removed && post.value) return t("alerts.incidents.statusPage.removed");
  if (!state.value?.configured) return undefined;
  if (!post.value) return readOnly.value ? undefined : t("alerts.incidents.statusPage.unpublished");
  const postState = post.value.state;
  if (postState === "detached") return t("alerts.incidents.statusPage.detached");
  if (postState === "verifying" || postState === "resolved") {
    return t("alerts.incidents.statusPage.onPageWithState", {
      state: t(`alerts.incidents.statusPage.${postState}`),
    });
  }
  const impact = notice.value?.impact;
  const impacts: StatusPageImpact[] = ["none", ...statusPageImpacts];
  const label = typeof impact === "number" ? impacts[impact] : impact;
  return label
    ? t("alerts.incidents.statusPage.onPageWithState", {
        state: t(`alerts.incidents.statusPage.impact.${label}`),
      })
    : t("alerts.incidents.statusPage.active");
});
const title = computed(() =>
  t(
    mode.value === "publish"
      ? "alerts.incidents.statusPage.publishTitle"
      : "alerts.incidents.statusPage.noticeTitle",
  ),
);
const primaryAction = computed(() => {
  switch (mode.value) {
    case "publish":
      return preview.value ? t("alerts.incidents.statusPage.publish") : undefined;
    case "updates":
      return t("alerts.incidents.statusPage.postUpdate");
    case "resolve":
      return t("alerts.incidents.statusPage.resolveNotice");
    case "relink":
      return readOnly.value ? undefined : t("alerts.incidents.statusPage.relink");
    default:
      return undefined;
  }
});
const resolveAction = computed(() =>
  mode.value === "updates" ? t("alerts.incidents.statusPage.resolveNotice") : undefined,
);
const page = computed(() => pageQuery.data.value);
const pageName = computed(() => page.value?.name || post.value?.page_name);
const pageDetails = computed(() => {
  const visibilities = ["draft", "public", "password"] as const;
  const visibility = page.value && visibilities[page.value.visibility];
  const brand = page.value?.brand_name;
  const details = [
    brand !== pageName.value ? brand : undefined,
    visibility ? t(`alerts.incidents.statusPage.${visibility}`) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return details ? t("alerts.incidents.statusPage.pageDetails", { details }) : undefined;
});
const componentOptions = computed(() => {
  const options = new Map<string, string>();
  for (const component of preview.value?.components ?? [])
    options.set(component.id, component.name);
  for (const component of page.value?.components ?? []) {
    if (component.id) options.set(component.id, component.name);
  }
  return Array.from(options, ([value, label]) => ({ value, label: raw(label) }));
});
const noticeComponents = computed(() =>
  componentOptions.value.flatMap(({ value, label }) =>
    notice.value?.component_ids?.includes(value) ? [{ id: value, label }] : [],
  ),
);
const servicesHint = computed(() => {
  const services = props.affectedServices ?? [];
  return services.length
    ? t("alerts.incidents.statusPage.componentsHint", {
        services: new Intl.ListFormat(locale.value).format(services),
      })
    : t("alerts.incidents.statusPage.componentsFallback");
});
const author = computed(() => {
  const user = store.state.userInfo;
  const name = [user?.given_name, user?.family_name].filter(Boolean).join(" ") || user?.email;
  return name && user?.email === props.incident.comms_owner
    ? t("alerts.incidents.statusPage.commsName", { name })
    : name;
});

watch([org, id, () => props.incident.security_case], () => setOpen(false));

function setOpen(value: boolean) {
  if (value === open.value) return;
  open.value = value;
  resolving.value = false;
  error.value = "";
  if (value) analytics.track("incident_status_page_drawer_opened", { mode: mode.value });
}

function startResolve() {
  resolving.value = true;
  error.value = "";
}

async function perform(action: StatusPageAction) {
  if (readOnly.value || write.isPending.value) return;
  error.value = "";
  try {
    await write.mutateAsync(action);
    setOpen(false);
  } catch (failure) {
    error.value = incidentRequestError(failure) ?? t("alerts.incidents.statusPage.saveFailed");
  }
}

async function publish(values: StatusPagePublishValues) {
  const page_id = preview.value?.page_id;
  if (mode.value !== "publish" || !page_id) return;
  await perform({
    kind: "publish",
    body: { ...values, page_id, title: values.title.trim(), body: values.body.trim() },
  });
}

async function submitMessage(values: StatusPageMessageValues) {
  const text = values.text.trim();
  if (messageMode.value === "resolve") await perform({ kind: "resolve", body: { reason: text } });
  if (messageMode.value === "updates") await perform({ kind: "updates", body: { body: text } });
}

async function relink() {
  if (mode.value === "relink") await perform({ kind: "relink", body: { confirm: true } });
}
</script>
