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
  <ODrawer
    data-test="event-detail-drawer"
    bleed
    :open="open"
    size="xl"
    @update:open="emit('update:open', $event)"
  >
    <template #header>
      <div class="w-full px-1 py-2.5">
        <div class="flex w-full flex-nowrap items-center">
          <div class="flex w-full flex-col">
            <!-- Event Header -->
            <div class="mb-2.5 flex items-center justify-between">
              <div class="flex w-full items-center">
                <div
                  class="rounded-default text-3xs me-1.5 px-1.5 py-0.5 font-semibold uppercase"
                  :class="getEventTypeClass(event.type)"
                >
                  {{ event.type }}
                </div>

                <template v-if="event.frustration_types && event.frustration_types.length > 0">
                  <FrustrationEventBadge
                    :frustration-types="event.frustration_types"
                    class="me-1 inline"
                  />
                </template>
                <OTruncatedText as="div" class="semi-bold flex-1 text-sm leading-tight">
                  {{ event.name }}
                </OTruncatedText>
              </div>
            </div>
            <div
              data-test="event-session-meta-data"
              class="event-metadata flex flex-wrap items-center gap-x-3 gap-y-1"
            >
              <div class="flex min-w-0 items-center text-xs">
                <OIcon name="language" size="sm" class="pe-1" />
                <OTruncatedText>{{ sessionDetails.ip }}</OTruncatedText>
              </div>
              <div class="flex items-center text-xs">
                <OIcon name="code" size="sm" class="pe-1" />
                {{ rawEvent.service || t("common.unknownUser") }}
              </div>
              <div class="flex items-center text-xs">
                {{ t("common.versionAbbreviation") }}
                {{ rawEvent.version || t("common.unknownUser") }}
              </div>
              <div class="flex min-w-0 items-center text-xs">
                <OIcon name="person" size="sm" class="pe-1" />
                <OTruncatedText>{{
                  sessionDetails.user_label || t("common.unknownUser")
                }}</OTruncatedText>
              </div>
              <div class="flex min-w-0 items-center text-xs">
                <OIcon name="settings" size="sm" class="pe-1" />
                <OTruncatedText>{{ browserOs }}</OTruncatedText>
              </div>
              <div class="flex min-w-0 items-center text-xs">
                <OIcon name="location-on" size="sm" class="pe-1" />
                <OTruncatedText
                  >{{ sessionDetails.city }}, {{ sessionDetails.country }}</OTruncatedText
                >
              </div>
              <div class="flex min-w-0 items-center text-xs">
                <OIcon name="schedule" size="sm" class="pe-1" />
                <OTruncatedText>{{ sessionDetails.date }}</OTruncatedText>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>

    <!-- Tabs Navigation -->
    <div class="px-page-edge flex pt-2">
      <div class="w-full">
        <OTabs v-model="activeTab" align="left" dense>
          <OTab
            data-test="event-detail-overview-tab"
            name="overview"
            :label="t('common.overview')"
          />
          <OTab data-test="event-detail-network-tab" name="network" :label="t('common.network')" />
          <OTab
            data-test="event-detail-attributes-tab"
            name="attributes"
            :label="t('common.attributes')"
          />
        </OTabs>
      </div>
    </div>

    <!-- Tab Content -->
    <OTabPanels
      v-model="activeTab"
      animated
      keep-alive
      grow
      scroll="y"
      data-test="tab-content-container"
    >
      <!-- Overview Tab -->
      <OTabPanel name="overview" padding="sm" data-test="overview-tab">
        <template v-if="event && Object.keys(event).length">
          <!-- Error Details -->
          <div v-if="event.type === 'error'" class="mb-3" data-test="error-details">
            <div class="mb-1 text-sm font-bold">{{ t("common.errorDetails") }}</div>
            <div>
              <div
                v-if="rawEvent?.error_type"
                class="border-card-glass-border flex border-b border-solid px-1.5 py-1 text-xs"
              >
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.errorTypeLabel") }}
                </div>
                <div class="flex-1 break-words">
                  {{ rawEvent.error_type }}
                </div>
              </div>
              <div
                v-if="rawEvent?.error_message"
                class="border-card-glass-border flex border-b border-solid px-1.5 py-1 text-xs"
              >
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.messageLabel") }}
                </div>
                <div class="flex-1 break-words">
                  {{ rawEvent.error_message }}
                </div>
              </div>
              <div
                v-if="rawEvent?.error_handling"
                class="border-card-glass-border flex border-b border-solid px-1.5 py-1 text-xs"
              >
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.handlingLabel") }}
                </div>
                <div class="flex-1 break-words">
                  <span
                    class="rounded-default text-3xs px-1 py-0.5"
                    :class="
                      rawEvent.error_handling === 'unhandled'
                        ? 'text-status-error-text border-status-negative border border-solid'
                        : 'text-text-secondary'
                    "
                  >
                    {{ rawEvent.error_handling }}
                  </span>
                </div>
              </div>
              <div v-if="rawEvent?.error_id" class="flex px-1.5 py-1 text-xs">
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.errorIdLabel") }}
                </div>
                <div class="flex-1 break-words">
                  <code class="text-3xs bg-surface-accent rounded-default px-1 py-0.5 font-mono">
                    {{ formatId(rawEvent.error_id) }}
                  </code>
                </div>
              </div>
            </div>
          </div>

          <!-- View Details -->
          <div v-if="event.type === 'view'" class="mb-3" data-test="view-details">
            <div class="mb-1 text-sm font-bold">{{ t("common.viewDetails") }}</div>
            <div>
              <div
                v-if="rawEvent?.view_loading_type"
                class="border-card-glass-border flex border-b border-solid px-1.5 py-1 text-xs"
              >
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.loadingTypeLabel") }}
                </div>
                <div class="flex-1 break-words capitalize">
                  {{ rawEvent.view_loading_type.replace("_", " ") }}
                </div>
              </div>
              <div
                v-if="rawEvent?.view_url"
                class="border-card-glass-border flex border-b border-solid px-1.5 py-1 text-xs"
              >
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.urlLabel") }}
                </div>
                <OTruncatedText as="div" class="flex-1">
                  {{ rawEvent.view_url }}
                </OTruncatedText>
              </div>
              <div v-if="rawEvent?.view_id" class="flex px-1.5 py-1 text-xs">
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ t("common.viewIdLabel") }}
                </div>
                <div class="flex-1 break-words">
                  <code class="text-3xs bg-surface-accent rounded-default px-1 py-0.5 font-mono">
                    {{ formatId(rawEvent.view_id) }}
                  </code>
                </div>
              </div>
            </div>
          </div>

          <!-- Action Details -->
          <EventDetailsSection
            v-if="event.type === 'action'"
            :title="t('common.actionDetails')"
            :fields="actionFields"
            data-test="action-details"
            class="mb-3"
          />

          <!-- Failed request details -->
          <div
            v-if="event.type === 'failed_request'"
            class="mb-3"
            data-test="failed-request-details"
          >
            <div class="mb-1 text-sm font-bold">
              {{ t("rum.playerEvents.failedRequestDetails") }}
            </div>
            <div>
              <div
                v-for="(field, index) in failedRequestFields"
                :key="field.key"
                class="flex px-1.5 py-1 text-xs"
                :class="
                  index < failedRequestFields.length - 1 || failedRequestTraceId
                    ? 'border-card-glass-border border-b border-solid'
                    : ''
                "
                :data-test="`failed-request-${field.key}`"
              >
                <div class="text-text-secondary w-25 shrink-0 font-medium">
                  {{ field.label }}
                </div>
                <div class="flex-1 break-all">
                  <div v-for="line in field.lines" :key="line">{{ line }}</div>
                  <div
                    v-if="field.hint"
                    class="text-text-secondary mt-0.5"
                    :data-test="`failed-request-${field.key}-hint`"
                  >
                    {{ field.hint }}
                  </div>
                </div>
              </div>
              <div v-if="failedRequestTraceId" class="flex px-1.5 py-1 text-xs">
                <OButton
                  variant="outline"
                  size="xs"
                  :title="t('common.viewTraceDetails')"
                  data-test="failed-request-view-trace-btn"
                  :loading="isResolvingTraceNav"
                  @click="navigateToSpecificTrace(failedRequestTraceId)"
                >
                  <OIcon name="account-tree" size="xs" />
                  <span>{{ t("common.viewTrace") }}</span>
                </OButton>
              </div>
            </div>
          </div>

          <!-- Related Events for Actions -->
          <div v-if="event.type === 'action'" class="mb-3">
            <template v-if="isLoadingRelatedResources">
              <div class="mt-2 p-2 text-center">
                <OSpinner size="xs" />
                <div class="text-text-secondary mt-1 text-xs">
                  {{ t("common.loadingRelatedEvents") }}
                </div>
              </div>
            </template>
            <template v-else-if="relatedResources.length > 0">
              <div class="mb-1 text-sm font-bold">
                {{ t("common.relatedEvents") }} ({{ relatedResources.length }})
              </div>
              <div>
                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse area; the button stretched over the row takes the keys -->
                <div
                  v-for="item in relatedResources"
                  :key="item[`${item.type}_id`] || item.id"
                  class="bg-surface-accent rounded-default hover:bg-interactive-hover-bg relative mb-1 cursor-pointer p-1.5 transition-colors"
                  data-test="related-resource-item"
                  @click="viewResourceDetails(item)"
                >
                  <!-- Stretched over the row for the keyboard only; its click bubbles to the row's own handler. -->
                  <button
                    type="button"
                    class="rounded-default focus-visible:ring-accent pointer-events-none absolute inset-0 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                    :aria-labelledby="`related-event-${item[`${item.type}_id`] || item.id}`"
                    data-test="related-resource-item-key"
                  />
                  <!-- Event Type Badge -->
                  <div
                    :id="`related-event-${item[`${item.type}_id`] || item.id}`"
                    class="mb-0.5 flex items-center"
                  >
                    <div
                      class="rounded-default text-3xs me-1.5 px-1 py-0.5 font-semibold uppercase"
                      :class="getEventTypeClass(item.type)"
                    >
                      {{ item.type }}
                    </div>

                    <!-- Resource -->
                    <template v-if="item.type === 'resource'">
                      <span class="text-3xs text-button-primary me-1 font-bold">
                        {{ item.resource_method || "GET" }}
                      </span>
                      <OTruncatedText class="text-xs">
                        {{ item.resource_url }}
                      </OTruncatedText>
                    </template>

                    <!-- Error -->
                    <template v-else-if="item.type === 'error'">
                      <OTruncatedText class="text-xs">
                        {{ item.error_message || item.error_type }}
                      </OTruncatedText>
                    </template>

                    <!-- View -->
                    <template v-else-if="item.type === 'view'">
                      <OTruncatedText class="text-xs">
                        {{ item.view_url }}
                      </OTruncatedText>
                    </template>

                    <!-- Action -->
                    <template v-else-if="item.type === 'action'">
                      <OTruncatedText class="text-xs">
                        {{ item.action_type }} {{ t("common.on") }} {{ item.action_target_name }}
                      </OTruncatedText>
                    </template>

                    <!-- Other -->
                    <template v-else>
                      <OTruncatedText class="text-xs">
                        {{ item.type }} {{ t("common.event") }}
                      </OTruncatedText>
                    </template>
                  </div>

                  <!-- Event Details Row -->
                  <div class="text-text-secondary text-3xs flex items-center">
                    <OIcon name="schedule" size="xs" class="me-1" />
                    <span class="me-2">{{ formatTimestamp(item.date) }}</span>

                    <!-- Resource-specific details -->
                    <template v-if="item.type === 'resource'">
                      <OIcon name="access-time" size="xs" class="me-0.5" />
                      <span class="me-2">{{
                        formatDuration(item.resource_duration / 1000000)
                      }}</span>
                      <OIcon
                        :name="getStatusIcon(item.resource_status_code)"
                        :class="['me-0.5', getStatusColorClass(item.resource_status_code)]"
                        size="xs"
                      />
                      <span>{{ item.resource_status_code }}</span>
                    </template>

                    <!-- Clickable Trace Button -->
                    <OTooltip
                      v-if="rumField(item, 'trace_id') && tracesLock.locked.value"
                      :content="tracesLock.lockedReason.value"
                    >
                      <span class="ms-2 inline-flex">
                        <OButton
                          variant="outline"
                          size="xs"
                          data-test="view-trace-btn"
                          class="h-5! px-1.5"
                          disabled
                        >
                          <OIcon
                            name="lock"
                            class="text-icon-locked"
                            size="xs"
                            data-test="view-trace-btn-lock"
                          />
                          <span>{{ t("common.viewTrace") }}</span>
                        </OButton>
                      </span>
                    </OTooltip>
                    <OButton
                      v-else-if="rumField(item, 'trace_id')"
                      variant="outline"
                      size="xs"
                      :title="t('common.viewTraceDetails')"
                      data-test="view-trace-btn"
                      class="ms-2 h-5! px-1.5"
                      :loading="isResolvingTraceNav"
                      @click.stop="navigateToSpecificTrace(rumField(item, 'trace_id'))"
                    >
                      <OIcon name="account-tree" size="xs" />
                      <span v-if="rumField(item, 'trace_id')">{{ t("common.viewTrace") }}</span>
                    </OButton>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </template>
      </OTabPanel>

      <!-- Network Tab -->
      <OTabPanel name="network" padding="sm" data-test="network-tab">
        <template v-if="networkResources.length > 0">
          <div class="mb-2 text-sm font-bold">
            {{ t("common.networkRequests") }} ({{ networkResources.length }})
          </div>
          <div>
            <div
              v-for="resource in networkResources"
              :key="resource.resource_id"
              class="bg-surface-accent rounded-default mb-2 p-2"
              :class="isClickedRequest(resource) ? 'border-button-primary border border-solid' : ''"
              :data-highlighted="isClickedRequest(resource) ? 'true' : undefined"
              data-test="network-resource-item"
            >
              <div class="mb-1 flex items-center">
                <span
                  class="rounded-default text-3xs bg-badge-blue-soft-bg text-badge-blue-soft-text me-2 px-1.5 py-0.5 font-bold"
                >
                  {{ resource.resource_method || "GET" }}
                </span>
                <span class="text-xs break-all">
                  {{ resource.resource_url }}
                </span>
              </div>
              <div class="text-3xs text-text-secondary flex items-center gap-x-3">
                <div class="flex items-center">
                  <OIcon name="access-time" size="xs" class="me-1" />
                  {{ formatDuration(resource.resource_duration / 1000000) }}
                </div>
                <div class="flex items-center">
                  <OIcon
                    :name="getStatusIcon(resource.resource_status_code)"
                    :class="['me-1', getStatusColorClass(resource.resource_status_code)]"
                    size="xs"
                  />
                  {{ resource.resource_status_code }}
                </div>
                <div class="flex items-center">
                  <OIcon name="schedule" size="xs" class="me-1" />
                  {{ formatTimestamp(resource.date) }}
                </div>
              </div>
            </div>
          </div>
        </template>
        <div
          v-else
          class="text-text-muted py-8 text-center text-sm"
          data-test="network-empty-state"
        >
          {{ t("common.noNetworkRequestsFound") }}
        </div>
      </OTabPanel>

      <!-- Console Tab -->
      <OTabPanel name="console" padding="sm" data-test="console-tab">
        <div class="text-text-muted py-8 text-center text-sm">
          {{ t("common.consoleLogsComingSoon") }}
        </div>
      </OTabPanel>

      <!-- Performance Tab -->
      <OTabPanel name="performance" padding="sm" data-test="performance-tab">
        <div class="text-text-muted py-8 text-center text-sm">
          {{ t("common.performanceMetricsComingSoon") }}
        </div>
      </OTabPanel>

      <!-- Attributes Tab -->
      <OTabPanel name="attributes" padding="sm" data-test="attributes-tab">
        <div class="flex justify-start">
          <OButton
            icon-left="content-copy"
            variant="outline"
            size="xs"
            data-test="attributes-copy-btn"
            @click="copyAttributesToClipboard"
          >
            {{ t("common.copyToClipboard") }}
          </OButton>
        </div>
        <div
          class="rounded-default text-3xs overflow-x-auto p-2 font-mono"
          data-test="raw-event-json"
        >
          <div>
            {
            <div v-for="(key, index) in Object.keys(rawEvent)" :key="key" class="ms-4">
              <span>
                <LogsHighLighting
                  :data="{ [key]: rawEvent[key] }"
                  :show-braces="false"
                  :query-string="''"
                /><span v-if="index < Object.keys(rawEvent).length - 1">,</span>
              </span>
            </div>
            }
          </div>
        </div>
      </OTabPanel>
    </OTabPanels>
  </ODrawer>
</template>

<script setup lang="ts">
import { rumField, normalizeTraceId } from "@/utils/rum/fields";
import { browserOsLabel } from "@/utils/rum/browserOs";
import useCorrelatedTracesStream from "@/composables/rum/useCorrelatedTracesStream";
import { traceQueryWindow } from "@/utils/rum/traceWindow";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabPanels from "@/lib/navigation/Tabs/OTabPanels.vue";
import OTabPanel from "@/lib/navigation/Tabs/OTabPanel.vue";
import { ref, watch, computed, onUnmounted } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { copyToClipboard } from "@/utils/clipboard";
import { raw, useI18nTyped } from "@/types/i18n";
import searchService from "@/services/search";
import FrustrationEventBadge from "./FrustrationEventBadge.vue";
import LogsHighLighting from "@/components/logs/LogsHighLighting.vue";
import EventDetailsSection from "./common/EventDetailsSection.vue";
import { useEventFormatters } from "@/composables/useEventFormatters";
import { formatDuration } from "@/utils/zincutils";
import { sqlEquals, sqlLike } from "@/utils/query/sqlFilterBuilder";
import OButton from "@/lib/core/Button/OButton.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import analytics from "@/services/product_analytics";

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  event: {
    type: Object,
    default: () => ({}),
  },
  rawEvent: {
    type: Object,
    default: () => ({}),
  },
  sessionId: {
    type: String,
    default: "",
  },
  sessionDetails: {
    type: Object,
    default: () => ({
      user_label: null,
      date: "",
      browser: "",
      os: "",
      ip: "",
      city: "",
      country: "",
    }),
  },
});

const browserOs = computed(() =>
  browserOsLabel(props.sessionDetails.browser, props.sessionDetails.os, t("common.unknown")),
);

const emit = defineEmits(["update:open", "resource-selected"]);

const store = useStore();
const router = useRouter();
const { t } = useI18nTyped();
const { resolveTraceLocation, cancel: cancelCorrelatedTracesStream } = useCorrelatedTracesStream(t);

onUnmounted(() => cancelCorrelatedTracesStream());
const relatedResources = ref<any[]>([]);
const isLoadingRelatedResources = ref(false);
const selectedResourceWithTrace = ref<any>(null);
const activeTab = ref("overview");

const { formatTimestamp, formatId, getStatusIcon, getStatusColorClass, getEventTypeClass } =
  useEventFormatters();

const copyAttributesToClipboard = () => {
  copyToClipboard(JSON.stringify(props.rawEvent, null, 2), t, {
    successMessage: t("common.copyToClipboardSuccess"),
    errorMessage: t("common.copyContentError"),
    timeout: 1500,
  });
};

const networkResources = computed(() => {
  return relatedResources.value.filter((item) => item.type === "resource");
});

const actionFields = computed(() => [
  {
    key: "action_type",
    label: t("common.actionType"),
    value: props.rawEvent?.action_type || raw("N/A"),
    valueClass: "capitalize",
  },
  {
    key: "action_target_name",
    label: t("common.actionTarget"),
    value: props.rawEvent?.action_target_name || raw("N/A"),
  },
  {
    key: "action_id",
    label: t("common.actionId"),
    value: props.rawEvent?.action_id,
    slot: true,
  },
]);

// A failed request lists the requests around it: those of its action, else those of its view, both
// limited to its session and to a minute either side of when the server received it (the search filters arrival
// time, and the device's own date can be minutes off).
const FAILED_REQUEST_WINDOW_US = 60_000_000;

const isFailedRequest = computed(() => props.event?.type === "failed_request");

// A resource's action_id is a JSON list of action ids ("[]" when it has none); a plain id is taken as is.
const requestActionIds = (actionId: unknown): string[] => {
  if (typeof actionId !== "string" || !actionId) return [];
  try {
    const parsed = JSON.parse(actionId);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [actionId];
  } catch {
    return [actionId];
  }
};

const canFetchRelated = (type: unknown): boolean => {
  if (type === "action") return !!props.rawEvent?.action_id;
  if (type === "failed_request")
    return requestActionIds(props.rawEvent?.action_id).length > 0 || !!props.rawEvent?.view_id;
  return false;
};

const relatedResourcesRequest = () => {
  const raw = props.rawEvent;
  const timestampColumn = store.state.zoConfig.timestamp_column;
  const orderBy = `order by ${timestampColumn} desc`;
  if (!isFailedRequest.value) {
    const dateUs = raw.date * 1000;
    return {
      sql: `select * from "_rumdata" where (${sqlLike("action_id", raw.action_id)} or ${sqlEquals("action_id", raw.action_id)}) ${orderBy}`,
      start_time: dateUs, // 5 mins/360 seconds before action
      end_time: dateUs + 360000000, // 5 mins/360 seconds after action
    };
  }
  const arrivalUs = Number(raw[timestampColumn]) || raw.date * 1000;
  const window = {
    start_time: arrivalUs - FAILED_REQUEST_WINDOW_US,
    end_time: arrivalUs + FAILED_REQUEST_WINDOW_US,
  };
  const actionIds = requestActionIds(raw.action_id);
  if (actionIds.length) {
    // The other requests of the action hold it in their own action_id list, the action event as a plain id.
    const ofActions = actionIds
      .map((id) => `${sqlLike("action_id", id)} or ${sqlEquals("action_id", id)}`)
      .join(" or ");
    return {
      sql: `select * from "_rumdata" where (${ofActions}) and ${sqlEquals("session_id", props.sessionId)} ${orderBy}`,
      ...window,
    };
  }
  return {
    sql: `select * from "_rumdata" where ${sqlEquals("view_id", raw.view_id)} and ${sqlEquals("session_id", props.sessionId)} and type='resource' and resource_type in ('fetch','xhr') ${orderBy}`,
    ...window,
  };
};

// The clicked request is matched by id, else by url and date.
const isClickedRequest = (resource: any): boolean => {
  const raw = props.rawEvent;
  if (!isFailedRequest.value || resource?.type !== "resource") return false;
  if (resource.resource_id && raw?.resource_id) return resource.resource_id === raw.resource_id;
  return (
    !!raw?.resource_url && resource.resource_url === raw.resource_url && resource.date === raw.date
  );
};

// Every fetch takes a number, and only the latest one may write; a slower earlier answer is dropped.
let relatedRequestSeq = 0;

const clearRelatedResources = () => {
  relatedRequestSeq++;
  relatedResources.value = [];
  selectedResourceWithTrace.value = null;
  isLoadingRelatedResources.value = false;
};

/**
 * Fetch resources related to an action by action_id
 * Resources triggered by an action will have the same action_id
 * A failed request without an action lists the resources of its view instead
 */
const fetchRelatedResources = async () => {
  if (!canFetchRelated(props.event?.type) || !props.sessionId) {
    // Nothing to fetch, so nothing of the previous event may stay.
    clearRelatedResources();
    return;
  }

  const seq = ++relatedRequestSeq;
  isLoadingRelatedResources.value = true;
  relatedResources.value = [];
  selectedResourceWithTrace.value = null;

  try {
    const req = {
      query: {
        ...relatedResourcesRequest(),
        from: 0,
        size: 50,
      },
    };

    const res = await searchService.search(
      {
        org_identifier: store.state.selectedOrganization.identifier,
        query: req,
        page_type: "logs",
      },
      "RUM",
    );
    if (seq !== relatedRequestSeq) return;

    relatedResources.value = res.data.hits || [];
    if (
      isFailedRequest.value &&
      props.rawEvent?.type === "resource" &&
      !relatedResources.value.some(isClickedRequest)
    ) {
      relatedResources.value = [props.rawEvent, ...relatedResources.value];
    }

    // Auto-select first resource with trace_id for trace correlation, the clicked request first for a failed one
    const resourceWithTrace =
      relatedResources.value.find((r: any) => isClickedRequest(r) && rumField(r, "trace_id")) ??
      relatedResources.value.find((r: any) => rumField(r, "trace_id"));
    if (resourceWithTrace) {
      selectedResourceWithTrace.value = resourceWithTrace;
    }
  } catch {
    // Failed to fetch related resources
  } finally {
    if (seq === relatedRequestSeq) isLoadingRelatedResources.value = false;
  }
};

watch(
  () => props.event,
  (val) => {
    if (canFetchRelated(val?.type)) {
      fetchRelatedResources();
    } else {
      clearRelatedResources();
    }
  },
  { immediate: true },
);

const failedRequestTraceId = computed(() => rumField(props.rawEvent, "trace_id") || "");

const TIMING_PHASES = [
  { name: "dns", label: "rum.playerEvents.timingDns" },
  { name: "connect", label: "rum.playerEvents.timingConnect" },
  { name: "ssl", label: "rum.playerEvents.timingSsl" },
  { name: "first_byte", label: "rum.playerEvents.timingFirstByte" },
  { name: "download", label: "rum.playerEvents.timingDownload" },
] as const;

// A phase is either flattened to <name>_duration or kept as an object (or its JSON text) with a duration.
const phaseNs = (name: string): number | null => {
  const row = props.rawEvent ?? {};
  let value: any = row[`resource_${name}_duration`] ?? row[`resource_${name}`];
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value && typeof value === "object") value = value.duration;
  if (value === null || value === undefined || value === "") return null;
  const ns = Number(value);
  return Number.isFinite(ns) ? ns : null;
};

const formatBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
};

const failedRequestFields = computed(() => {
  const raw = props.rawEvent ?? {};
  const fields: { key: string; label: string; lines: string[]; hint?: string }[] = [];
  const add = (
    key: string,
    label: string,
    lines: (string | undefined | null | false)[],
    hint?: string,
  ) => {
    const shown = lines.filter((line): line is string => !!line);
    if (shown.length) fields.push({ key, label, lines: shown, hint });
  };

  const code = raw.resource_status_code;
  const aborted = raw.context_aborted === true || raw.context_aborted === "true";
  const browserStatus =
    code === undefined || code === null || code === ""
      ? ""
      : Number(code) === 0
        ? t("rum.playerEvents.noResponseStatus")
        : String(code);
  add("browser-status", t("rum.playerEvents.browserStatus"), [
    browserStatus &&
      (aborted ? `${browserStatus}, ${t("rum.playerEvents.abortedByApp")}` : browserStatus),
  ]);

  const lookup = props.event?.server_lookup;
  const service = props.event?.server_service;
  const serverStatus =
    lookup === "found" && props.event?.server_status
      ? service
        ? `${props.event.server_status} (${service})`
        : String(props.event.server_status)
      : lookup === "no_server_span"
        ? t("rum.playerEvents.noServerSpanFound")
        : lookup === "no_trace"
          ? t("rum.playerEvents.unknownNoTrace")
          : t("rum.playerEvents.unknown");
  add(
    "server-status",
    t("rum.playerEvents.serverStatus"),
    [serverStatus],
    lookup === "no_server_span" ? t("rum.playerEvents.noServerSpanHint") : undefined,
  );

  add("method", t("rum.playerEvents.method"), [
    raw.resource_method && String(raw.resource_method).toUpperCase(),
  ]);
  add("url", t("rum.playerEvents.url"), [raw.resource_url]);

  const duration = Number(raw.resource_duration);
  add("duration", t("rum.playerEvents.duration"), [
    raw.resource_duration !== undefined &&
      raw.resource_duration !== null &&
      raw.resource_duration !== "" &&
      Number.isFinite(duration) &&
      formatDuration(duration / 1000000),
  ]);

  add(
    "timing",
    t("rum.playerEvents.timing"),
    TIMING_PHASES.map(({ name, label }) => {
      const ns = phaseNs(name);
      return ns === null ? "" : `${t(label)}: ${formatDuration(ns / 1000000)}`;
    }),
  );

  const size = Number(raw.resource_size);
  add("size", t("rum.playerEvents.size"), [
    raw.resource_size !== undefined &&
      raw.resource_size !== null &&
      raw.resource_size !== "" &&
      Number.isFinite(size) &&
      formatBytes(size),
  ]);

  const actionIds = requestActionIds(raw.action_id);
  add("initiated-by", t("rum.playerEvents.initiatedBy"), [
    actionIds.length > 0 &&
      (raw.action_type && raw.action_target_name
        ? t("rum.actionOnTarget", { action: raw.action_type, target: raw.action_target_name })
        : actionIds.join(", ")),
    raw.view_url && `${t("rum.playerEvents.view")}: ${raw.view_url}`,
  ]);
  return fields;
});

const viewResourceDetails = (resource: any) => {
  // Update selected resource for trace correlation
  if (rumField(resource, "trace_id")) {
    selectedResourceWithTrace.value = resource;
  }

  // Emit event to parent if they want to handle it differently
  emit("resource-selected", resource);
};

/**
 * Navigate to trace details page with a specific trace_id
 * Used when clicking on individual trace icons
 * Opens in a new tab
 */
const isResolvingTraceNav = ref(false);
const tracesLock = useLicenseLock("traces");
const navigateToSpecificTrace = async (traceId: string) => {
  // Canonicalize: SDK 0.4.x stored ids zero-stripped, but the traces stream
  // (and therefore the trace-details page) uses the padded 32-char form.
  const canonicalTraceId = normalizeTraceId(traceId) || traceId;
  if (!canonicalTraceId) return;

  // Find the resource with this trace_id to get timing information
  const resource = relatedResources.value.find(
    (r: any) =>
      (normalizeTraceId(rumField(r, "trace_id")) || rumField(r, "trace_id")) === canonicalTraceId,
  );

  // Use resource timing if available, otherwise use event timing
  const startTime = resource?.date
    ? resource.date * 1000 - 10000000 // 10 seconds before
    : props.rawEvent?.date * 1000 - 10000000;
  const endTime = resource?.date
    ? resource.date * 1000 + 10000000 // 10 seconds after
    : props.rawEvent?.date * 1000 + 10000000;

  // Popup-safe: window.open after an await loses the user-gesture context and
  // popup blockers kill the tab — open synchronously, then point the window at
  // whichever traces stream actually contains the trace (discovered + cached;
  // falls back to the default correlation stream).
  const win = window.open("", "_blank");
  isResolvingTraceNav.value = true;
  try {
    const location = await resolveTraceLocation(canonicalTraceId, startTime, endTime);
    // The ±10s guess above only frames the lookup; the indexed range is what
    // the trace actually spans, so a slow call is no longer cut off.
    const traceWindow = traceQueryWindow(location.range, startTime, endTime);
    const route = router.resolve({
      name: "traceDetails",
      query: {
        stream: location.stream,
        trace_id: canonicalTraceId,
        from: traceWindow.startTime,
        to: traceWindow.endTime,
        org_identifier: store.state.selectedOrganization.identifier,
      },
    });
    if (win) win.location.href = route.href;
    else window.open(route.href, "_blank");
    analytics.track("rum_event_trace_opened");
  } finally {
    isResolvingTraceNav.value = false;
  }
};
</script>
