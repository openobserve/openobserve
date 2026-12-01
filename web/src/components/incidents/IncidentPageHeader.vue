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
  <div ref="header" class="bg-surface-base tabular-nums" data-test="incident-page-header">
    <OPageHeader
      class="border-b-0!"
      :class="{ 'px-4!': !phone }"
      :compact-title-row="phone"
      heading-tag="h1"
      :title-overflow="phone ? 'truncate' : 'visible'"
    >
      <template #back>
        <FeatureLockExempt as="span" class="contents">
          <RouterLink v-slot="{ href, navigate }" :to="back" custom>
            <OButton
              as="a"
              :variant="phone ? 'ghost' : 'outline'"
              size="icon-sm"
              :class="phone ? 'size-11!' : undefined"
              :href="href"
              :aria-label="t('alerts.incidents.v2.back')"
              icon-left="arrow-back"
              @click="navigate"
            />
          </RouterLink>
        </FeatureLockExempt>
      </template>
      <template #title>
        <span v-if="phone" tabindex="-1" data-incident-heading>
          {{ incident ? incidentDisplayId(incident) : t("alerts.incidents.title") }}
        </span>
        <span
          v-else
          class="flex min-w-0 items-center gap-2"
          tabindex="-1"
          data-incident-heading
          data-respond-duplicates
        >
          <OInlineEdit
            v-if="incident"
            :model-value="incident.title ?? ''"
            :placeholder="t('alerts.incidents.v2.untitled')"
            :aria-label="t('alerts.incidents.v2.rename')"
            :edit-hint="t('alerts.incidents.v2.rename')"
            :disabled="saving"
            focusable-unavailable
            class="max-[47.5rem]:[&_button]:min-h-11"
            @commit="emit('rename', $event)"
          />
          <span v-else>{{ t("alerts.incidents.title") }}</span>
          <OTruncatedText
            v-if="incident"
            class="text-text-secondary text-compact pe-1 font-normal tracking-normal max-[47.5rem]:hidden"
          >
            <span :title="utc(declaredAt ?? incident.created_at)">{{ identity }}</span>
          </OTruncatedText>
          <span v-if="incident && respondLayout?.headerChip" class="ms-1.5 shrink-0">
            <DuplicateChip
              :org="incident.org_id"
              :incident-id="incident.id"
              :ids="respondLayout.headerChip.ids"
              :current="incident"
              @merge="emit('merge-duplicate', $event)"
              @dismissed="emit('duplicate-dismissed')"
            />
          </span>
        </span>
      </template>
      <template v-if="!phone" #subtitle>
        <div
          v-if="incident"
          class="text-compact flex min-w-0 items-center gap-2 max-[47.5rem]:flex-wrap"
          data-test="incident-meta"
        >
          <ODropdown align="start">
            <template #trigger>
              <OTag
                type="incidentPriority"
                :value="incident.severity"
                :label="raw(incident.severity)"
                size="md"
                class="min-h-6 px-2! py-0.5! max-[47.5rem]:min-h-11"
                clickable
                :disabled="saving"
                :aria-label="
                  t('alerts.incidents.v2.changeSeverity', { severity: incident.severity })
                "
              />
            </template>
            <ODropdownItem
              v-for="severity in severities"
              :key="severity"
              @select="emit('change-severity', severity)"
            >
              <OTag type="incidentPriority" :value="severity" :label="raw(severity)" />
            </ODropdownItem>
          </ODropdown>
          <OTag
            type="incidentPhase"
            :value="phase"
            :label="phaseLabel"
            size="md"
            class="px-2! py-0.5!"
            dot
            data-test="incident-phase"
          />
          <OTag
            variant="default-soft"
            :label="impactLabel"
            size="md"
            class="bg-surface-subtle! text-text-body! px-2! py-0.5! ring-0!"
            icon="timer"
            :title="impactEnd === undefined ? undefined : utc(impactEnd)"
          />
          <OTruncatedText v-if="service" class="text-text-body">
            {{ service }}
          </OTruncatedText>
          <slot name="respond-meta" />
        </div>
      </template>
      <template #actions>
        <slot v-if="!phone && !ownerBelow" name="owner" />
        <slot name="ownership" />
        <slot name="primary" />
        <span v-if="!archived && phoneAckInMenu" id="incident-phone-take-ownership" class="sr-only">
          {{ t("alerts.incidents.record.takeOwnershipInMenu") }}
        </span>
        <ODropdown v-if="incident" align="end">
          <template #trigger>
            <OButton
              :variant="phone ? 'ghost' : 'outline'"
              size="icon-sm"
              :class="{ 'size-11!': phone }"
              :aria-label="t('alerts.incidents.v2.more')"
              :icon-left="phone ? 'more-vert' : 'more-horiz'"
            />
          </template>
          <ODropdownItem v-if="!archived && phoneAckInMenu" @select="emit('take-ownership')">
            {{ t("alerts.incidents.owner.takeOwnership") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="!archived && canResolve"
            icon-left="task-alt"
            @select="emit('resolve')"
          >
            {{ t("alerts.incidents.resolve.submit") }}
          </ODropdownItem>
          <ODropdownItem v-if="!archived && canReopen" icon-left="undo" @select="emit('reopen')">
            {{ t("alerts.incidents.resolve.reopen") }}
          </ODropdownItem>
          <ODropdownItem v-if="!archived && canDraftUpdate" @select="emit('draft-update')">
            {{ t("alerts.incidents.stakeholderUpdate.draft") }}
          </ODropdownItem>
          <ODropdownItem v-if="canMerge" icon-left="merge" @select="emit('merge')">
            {{ t("alerts.incidents.moves.mergeMenu") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="canUnmerge"
            icon-left="undo"
            :disabled="unmerging"
            @select="emit('unmerge')"
          >
            {{ t("alerts.incidents.moves.unmerge") }}
          </ODropdownItem>
          <ODropdownItem v-if="canSplit" icon-left="fork-right" @select="emit('split')">
            {{ t("alerts.incidents.moves.splitMenu") }}
          </ODropdownItem>
          <ODropdownItem icon-left="link" @select="copy(windowLocation())">
            {{ t("alerts.incidents.v2.copyLink") }}
          </ODropdownItem>
          <ODropdownItem icon-left="share" :disabled="sharing" @select="shareIncident">
            {{ t("alerts.incidents.archive.share") }}
          </ODropdownItem>
          <ODropdownItem v-if="archived" icon-left="download" @select="exportIncident">
            {{ t("alerts.incidents.archive.export") }}
          </ODropdownItem>
          <ODropdownItem icon-left="content-copy" @select="copy(incident.id)">
            {{ t("alerts.incidents.v2.copyId") }}
          </ODropdownItem>
          <RouterLink v-if="onCall" v-slot="{ href, navigate }" :to="onCall" custom>
            <ODropdownItem as="a" :href="href" icon-left="group" @click="navigate">
              {{ t("alerts.incidents.v2.openOnCall") }}
            </ODropdownItem>
          </RouterLink>
          <ODropdownSeparator />
          <ODropdownItem @select="emit('show-all')">
            {{ t("alerts.incidents.v2.showAll") }}
          </ODropdownItem>
          <ODropdownItem v-if="canReset" @select="emit('reset-view')">
            {{ t("alerts.incidents.v2.resetView") }}
          </ODropdownItem>
        </ODropdown>
      </template>
    </OPageHeader>

    <div v-if="ownerBelow && $slots.owner" class="mx-4 mb-1 flex">
      <slot name="owner" />
    </div>

    <div
      v-if="phone && incident"
      class="border-border-subtle flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t px-3 py-1"
      data-test="incident-phone-meta"
    >
      <div class="flex max-w-full min-w-0 items-center gap-2">
        <OTag type="incidentPriority" :value="incident.severity" class="shrink-0" />
        <OTag type="incidentPhase" :value="phase" class="min-w-0" data-test="incident-phase">
          <span class="min-w-0 leading-tight wrap-anywhere whitespace-normal">{{
            phaseLabel
          }}</span>
        </OTag>
      </div>
      <div
        v-if="staleInFreshness"
        class="text-badge-warning-soft-text ms-auto flex flex-wrap items-center gap-1 text-xs"
        data-test="incident-freshness"
      >
        <span>{{ staleText }}</span>
        <OButton variant="link" size="xs" data-respond-retry @click="emit('retry')">
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
      <time
        v-else-if="!staleInStatus && updatedAt !== undefined"
        class="text-text-secondary ms-auto max-w-full shrink-0 text-end text-xs leading-tight"
        :datetime="new Date(updatedAt).toISOString()"
        :title="utc(updatedAt * 1_000)"
        data-test="incident-freshness"
      >
        {{ t("alerts.incidents.v2.updated", { time: updatedClock(updatedAt) }) }}
      </time>
      <slot name="respond-meta" />
    </div>

    <div
      v-if="!phone || archived || statusText || ownershipNotice || $slots['status-line']"
      class="mt-0.5"
      :class="[phone && archived ? 'mx-3 mb-2' : 'mx-4', { 'min-h-7.5': !phone && !ownerBelow }]"
      data-test="incident-status-line"
      data-respond-status
    >
      <div
        v-if="archivedAt !== undefined"
        class="text-compact rounded-default bg-surface-subtle text-text-body ring-border-subtle flex items-center gap-2 px-2.5 py-1 ring-1 ring-inset"
        :class="phone ? 'min-h-11' : 'min-h-7.5'"
        data-test="incident-archived-status"
      >
        <OIcon name="archive-outline" size="sm" class="shrink-0" />
        <i18n-t keypath="alerts.incidents.archive.status" tag="span">
          <template #label>
            <strong>{{ t("alerts.incidents.archive.view") }}</strong>
          </template>
          <template #time>
            <time :datetime="new Date(archivedAt / 1_000).toISOString()" :title="utc(archivedAt)">
              {{ respondTime(archivedAt, timezone, "d LLL HH:mm") }}
            </time>
          </template>
          <template #name>{{ archivedActor }}</template>
        </i18n-t>
      </div>
      <div
        v-else-if="statusText"
        class="text-compact rounded-default flex flex-wrap items-center gap-x-2 px-2.5 ring-1 ring-inset"
        :class="[statusClasses, phone ? 'min-h-10' : 'max-incident-wide:min-h-12 min-h-7.5']"
      >
        <OIcon v-if="statusIcon" :name="statusIcon" size="sm" />
        <RouterLink v-if="downtime" v-slot="{ href, navigate }" :to="downtime" custom>
          <OButton as="a" variant="link" size="sm" :href="href" @click="navigate">
            {{ statusText }}
          </OButton>
        </RouterLink>
        <template v-else-if="dataIncomplete">
          <span>{{ t("alerts.incidents.recovery.dataIncomplete") }}</span>
          <span v-if="recoveryRunNowHref" aria-hidden="true">{{ raw("·") }}</span>
          <OButton
            v-if="recoveryRunNowHref"
            as="a"
            :href="recoveryRunNowHref"
            variant="link"
            size="xs"
            class="text-inherit!"
          >
            {{ t("alerts.incidents.recovery.runNow") }}
          </OButton>
          <span v-if="canEditRecovery" aria-hidden="true">{{ raw("·") }}</span>
          <OButton
            v-if="canEditRecovery"
            variant="link"
            size="xs"
            class="text-inherit!"
            @click="emit('edit-recovery')"
          >
            {{ t("alerts.incidents.recovery.editAction") }}
          </OButton>
        </template>
        <span v-else>{{ statusText }}</span>
        <OButton
          v-if="staleInStatus"
          data-respond-retry
          variant="link"
          size="sm"
          class="text-inherit! max-[47.5rem]:min-h-11"
          @click="emit('retry')"
        >
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
      <slot v-else-if="!ownershipNotice" name="status-line" />
      <div
        v-if="!archived && ownershipNotice"
        class="bg-badge-warning-soft-bg text-badge-warning-soft-text ring-border-subtle text-compact rounded-default flex flex-wrap items-center gap-x-2 px-2.5 py-1 ring-1 ring-inset"
        :class="[
          phone ? 'min-h-10' : 'max-incident-wide:min-h-12 min-h-7.5',
          { 'mt-1': statusText },
        ]"
        data-test="incident-ownership-notice"
      >
        <span>{{ ownershipNotice }}</span>
        <span v-if="offerTakeOver" aria-hidden="true">{{ raw("·") }}</span>
        <OButton
          v-if="offerTakeOver"
          id="incident-take-over-status"
          variant="link"
          size="sm"
          :class="{ 'min-h-11': phone }"
          @click="emit('take-over')"
        >
          {{ t("alerts.incidents.owner.takeOverQuestion") }}
        </OButton>
      </div>
    </div>
    <span class="sr-only" role="status" aria-atomic="true">
      <span v-if="!archived && ownershipNotice">{{ ownershipNotice }}</span>
      <span v-else :key="politeAnnouncement.revision">{{ politeAnnouncement.text }}</span>
    </span>
    <span class="sr-only" aria-live="assertive" aria-atomic="true">
      <span v-if="urgentAnnouncement" :key="urgentAnnouncement.identity">
        {{ urgentAnnouncement.text }}
      </span>
    </span>

    <div
      class="border-border-default mt-1 flex h-9.5 items-center gap-2 border-b ps-3.25 pe-4 max-[47.5rem]:h-12"
    >
      <OTabs
        :model-value="view ?? 'respond'"
        class="self-stretch"
        :aria-label="t('alerts.incidents.v2.views')"
        @update:model-value="selectView"
      >
        <OTab
          id="incident-respond-tab"
          name="respond"
          :label="t('alerts.incidents.v2.respond.tab')"
          aria-controls="incident-respond"
          class="h-8.5! px-2.5! font-medium! max-[47.5rem]:h-11!"
        />
        <OTab
          id="incident-investigate-tab"
          name="investigate"
          :label="t('alerts.incidents.investigate.tab')"
          aria-controls="incident-investigate"
          class="h-8.5! px-2.5! font-medium! max-[47.5rem]:h-11!"
        />
        <OTab
          v-if="showReview"
          id="incident-review-tab"
          name="review"
          aria-controls="incident-review"
          class="h-8.5! px-2.5! font-medium! max-[47.5rem]:h-11!"
        >
          <span class="flex items-center gap-1.5">
            {{ t("alerts.incidents.review.tab") }}
            <OTag v-if="reviewState" type="incidentReviewState" :value="reviewState" size="xs" />
          </span>
        </OTab>
      </OTabs>
      <div
        v-if="view !== 'review'"
        class="flex min-w-0 items-center gap-1"
        data-test="incident-findings"
      >
        <template v-if="pendingCount">
          <span class="text-text-secondary text-xs">{{ findingsText }}</span>
          <OButton variant="link" size="xs" @click="emit('show-findings', $event.detail === 0)">
            {{ t("alerts.incidents.v2.respond.show") }}
          </OButton>
        </template>
        <span v-else-if="rankChangedText" class="text-text-secondary text-xs">{{
          rankChangedText
        }}</span>
      </div>
      <div
        v-if="staleInFreshness && !phone"
        class="text-badge-warning-soft-text ms-auto flex items-center gap-1 text-xs"
        data-test="incident-freshness"
      >
        <OIcon name="warning" size="xs" />
        <span>{{ staleText }}</span>
        <OButton
          data-respond-retry
          variant="link"
          size="xs"
          class="text-inherit!"
          @click="emit('retry')"
        >
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
      <time
        v-else-if="!phone && !staleInStatus && updatedAt !== undefined"
        class="text-text-secondary ms-auto text-right text-xs"
        data-test="incident-freshness"
        :datetime="new Date(updatedAt).toISOString()"
        :title="utc(updatedAt * 1_000)"
      >
        {{ t("alerts.incidents.v2.updated", { time: updatedClock(updatedAt) }) }}
      </time>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useMediaQuery } from "@vueuse/core";
import type { RouteLocationRaw } from "vue-router";
import { DateTime } from "luxon";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import type { Incident } from "@/services/incidents";
import shortURL from "@/services/short_url";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { copyPendingText, copyToClipboard } from "@/utils/clipboard";
import { downloadFile } from "@/utils/dom";
import { downtimeLink } from "@/utils/downtimes/link";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import { incidentPhase } from "@/utils/incidents/incidentPhase";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { formatRespondMessage, respondMessage } from "@/utils/incidents/respondRules";
import type {
  RespondLayout,
  RespondMessage,
  RespondStatusLine,
} from "@/utils/incidents/respondRules.types";
import type { MoveIncident } from "@/utils/incidents/incidentMoves";
import DuplicateChip from "./header/DuplicateChip.vue";
import type { IncidentView } from "./incidentPageState";
import type { ReviewState } from "@/ts/interfaces/incidentReview";
import { formatIncidentElapsed } from "./useIncidentPoll";

const props = defineProps<{
  incident?: Incident;
  view?: IncidentView;
  showReview?: boolean;
  reviewState?: ReviewState;
  now: number;
  timezone: string;
  back: RouteLocationRaw;
  updatedAt?: number;
  staleAge?: string;
  respondLayout?: RespondLayout;
  pendingCount?: number;
  pendingIdentity?: string;
  changedRankAt?: number;
  onCall?: RouteLocationRaw;
  declaredAt?: number;
  declaredBy?: string;
  declaredSource?: string;
  archivedByName?: string;
  saving?: boolean;
  canReset?: boolean;
  phone?: boolean;
  ownershipNotice?: I18nText;
  offerTakeOver?: boolean;
  phoneAckInMenu?: boolean;
  canResolve?: boolean;
  canDraftUpdate?: boolean;
  canReopen?: boolean;
  canEditRecovery?: boolean;
  canMerge?: boolean;
  canUnmerge?: boolean;
  canSplit?: boolean;
  unmerging?: boolean;
  recoveryRunNowHref?: string;
}>();

const emit = defineEmits<{
  rename: [title: string];
  "change-severity": [severity: Incident["severity"]];
  "duplicate-dismissed": [];
  retry: [];
  respond: [];
  investigate: [];
  review: [];
  "show-all": [];
  "show-findings": [keyboard: boolean];
  "reset-view": [];
  "take-over": [];
  "take-ownership": [];
  resolve: [];
  "draft-update": [];
  reopen: [];
  "edit-recovery": [];
  merge: [];
  "merge-duplicate": [other: MoveIncident];
  unmerge: [];
  split: [];
}>();

const { t } = useI18nTyped();
function selectView(view: unknown) {
  if (view === "investigate") emit("investigate");
  if (view === "respond") emit("respond");
  if (view === "review" && props.showReview) emit("review");
}
const tabletWidth = useMediaQuery("(max-width: 68.75rem)");
const ownerBelow = computed(() => !props.phone && tabletWidth.value);
const header = ref<HTMLElement | null>(null);
const severities = ["P1", "P2", "P3", "P4"] as const;

const archivedAt = computed(() => props.incident?.archived_at);
const archived = computed(() => archivedAt.value !== undefined);
const archivedActor = computed(
  () =>
    props.archivedByName ??
    props.incident?.archived_by ??
    t("alerts.incidents.v2.respond.timeline.unknownActor"),
);
const phase = computed(() =>
  incidentPhase(props.incident, archived.value ? undefined : props.respondLayout?.statusLine?.kind),
);
const phaseLabel = computed(() => t(`alerts.incidents.v2.phase.${phase.value}`));
const clock = (us: number) =>
  DateTime.fromMillis(us / 1_000, { zone: props.timezone }).toFormat("HH:mm");
const updatedClock = (ms: number) => {
  const time = DateTime.fromMillis(ms, { zone: props.timezone });
  const zone = incidentZoneLabel(time, t);
  return [time.toFormat("HH:mm"), zone].filter(Boolean).join(" ");
};
const utc = (us: number) =>
  DateTime.fromMillis(us / 1_000, { zone: "UTC" }).toFormat("yyyy-MM-dd HH:mm:ss 'UTC'");
const service = computed(() => {
  const dimensions = props.incident?.group_values;
  return [
    props.incident?.group_values_display?.service || dimensions?.service,
    dimensions?.env || dimensions?.environment,
  ]
    .filter(Boolean)
    .join(" · ");
});
const identity = computed(() => {
  const incident = props.incident;
  if (!incident) return "";
  const id = incidentDisplayId(incident);
  const time = clock(props.declaredAt ?? incident.created_at);
  if (!props.declaredBy) return t("alerts.incidents.v2.openedAt", { id, time });
  const named = { id, time, actor: props.declaredBy, source: props.declaredSource };
  return props.declaredSource
    ? t("alerts.incidents.v2.declaredFrom", named)
    : t("alerts.incidents.v2.declared", named);
});
const impactEnd = computed(() => {
  const incident = props.incident;
  if (!incident || incident.phase === "open" || status.value?.kind === "relapse") return;
  return incident.impact_end_at ?? incident.mitigated_at ?? incident.resolved_at;
});
const impactLabel = computed(() => {
  const incident = props.incident;
  if (!incident) return;
  const start = incident.impact_start_at ?? incident.first_alert_at;
  const end = impactEnd.value;
  const age = formatIncidentElapsed(((end ?? props.now * 1_000) - start) / 1_000, t);
  if (phase.value === "resolved") {
    return incident.customer_impact === "none"
      ? t("alerts.incidents.record.noCustomerImpact")
      : t("alerts.incidents.v2.lasted", { age });
  }
  if (end !== undefined) return t("alerts.incidents.v2.impactEnded", { age, time: clock(end) });
  return t("alerts.incidents.v2.impact", { age });
});
const formatMessage = (message: RespondMessage) => formatRespondMessage(t, message, props.timezone);
const status = computed(() => (archived.value ? undefined : props.respondLayout?.statusLine));
const dataIncomplete = computed(
  () => status.value?.message.key === "alerts.incidents.v2.respond.status.noData",
);
const verified = computed(
  () =>
    status.value?.message.key === "alerts.incidents.v2.respond.status.verified" ||
    status.value?.message.key === "alerts.incidents.v2.respond.status.autoResolveHeld",
);
const urgentStatus = computed(() => {
  const notice = status.value;
  return notice?.kind === "relapse" || notice?.kind === "notRecovering" ? notice : undefined;
});
const staleInStatus = computed(
  () =>
    !archived.value &&
    (status.value?.kind === "stale" || (!props.respondLayout && Boolean(props.staleAge))),
);
const staleText = computed(() =>
  props.staleAge ? t("alerts.incidents.v2.respond.status.stale", { age: props.staleAge }) : "",
);
const statusText = computed(() => {
  if (urgentStatus.value) return formatMessage(urgentStatus.value.message);
  if (props.ownershipNotice) return "";
  if (staleInStatus.value) return staleText.value;
  if (dataIncomplete.value) {
    return [
      t("alerts.incidents.recovery.dataIncomplete"),
      props.recoveryRunNowHref && t("alerts.incidents.recovery.runNow"),
      props.canEditRecovery && t("alerts.incidents.recovery.editAction"),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return status.value ? formatMessage(status.value.message) : "";
});
const statusTone = computed(() => status.value?.tone ?? "warning");
const statusIcon = computed<IconName | undefined>(() => {
  if (statusTone.value !== "neutral") return "warning";
  return status.value?.kind === "recovery" ? "task-alt" : undefined;
});
const downtime = computed(() => {
  const id = status.value?.downtimeId;
  return id && props.incident ? downtimeLink({ id }, props.incident.org_id) : undefined;
});
const statusClasses = computed(() =>
  verified.value
    ? "bg-badge-success-soft-bg text-badge-success-soft-text ring-border-subtle"
    : {
        danger: "bg-badge-error-soft-bg text-badge-error-soft-text ring-badge-error-ol-border/30",
        warning:
          "bg-badge-warning-soft-bg text-badge-warning-soft-text ring-badge-warning-ol-border/30",
        neutral: "bg-surface-subtle text-text-body ring-border-subtle",
      }[statusTone.value],
);
const staleInFreshness = computed(() =>
  Boolean(props.respondLayout?.staleInFreshnessSlot && staleText.value),
);
const retryLocation = computed(() =>
  staleInFreshness.value
    ? "freshness"
    : staleInStatus.value && statusText.value
      ? "status"
      : undefined,
);
watch(retryLocation, (location, previous, onCleanup) => {
  if (!location || !previous) return;
  const oldRetry = header.value?.querySelector("[data-respond-retry]");
  if (!oldRetry || document.activeElement !== oldRetry) return;
  let movedAgain = false;
  onCleanup(() => {
    movedAgain = true;
  });
  void nextTick(() => {
    const active = document.activeElement;
    if (!movedAgain && (!active || active === document.body || active === oldRetry)) {
      header.value
        ?.querySelector<HTMLElement>("[data-respond-retry]")
        ?.focus({ preventScroll: true });
    }
  });
});

function announcementIdentity(notice: RespondStatusLine | undefined) {
  return notice
    ? JSON.stringify([
        notice.kind,
        notice.message.key,
        Object.entries(notice.message.times ?? {}).sort(),
      ])
    : "";
}

const recoveryStatus = computed(() => {
  if (archived.value) return undefined;
  return (
    props.respondLayout?.recoveryNotice ??
    (status.value?.kind === "recovery" ? status.value : undefined)
  );
});
const otherStatus = computed(() => {
  const notice = status.value;
  return notice?.kind === "downtime" || notice?.kind === "analysisOff" ? notice : undefined;
});
const urgentIdentity = computed(() => announcementIdentity(urgentStatus.value));
const urgentAnnouncement = ref<{ identity: string; text: string }>();
watch(
  urgentIdentity,
  (identity) => {
    const message = urgentStatus.value?.message;
    urgentAnnouncement.value = message ? { identity, text: formatMessage(message) } : undefined;
  },
  { immediate: true, flush: "post" },
);

const newChangesText = computed(() => {
  const reason = props.respondLayout?.panels.changed.reason;
  return reason?.key === "alerts.incidents.v2.respond.why.newChanges" ? formatMessage(reason) : "";
});
const rankChangedText = computed(() =>
  props.changedRankAt === undefined
    ? ""
    : formatMessage(respondMessage("next.rankChanged", { times: { time: props.changedRankAt } })),
);
const findingsText = computed(() =>
  t("alerts.incidents.v2.respond.findings", props.pendingCount ?? 0),
);
const politeAnnouncement = ref({ revision: 0, text: "" });
watch(
  [
    phase,
    () => Boolean(props.staleAge),
    urgentIdentity,
    () => announcementIdentity(recoveryStatus.value),
    () => announcementIdentity(otherStatus.value),
    newChangesText,
    () => props.pendingIdentity,
    rankChangedText,
  ],
  (
    [nextPhase, stale, urgent, recovery, other, newChanges, findings, rankChanged],
    [
      previousPhase,
      wasStale,
      ,
      previousRecovery,
      previousOther,
      previousChanges,
      previousFindings,
      previousRankChanged,
    ],
  ) => {
    const messages: string[] = [];
    if (nextPhase !== previousPhase && !urgent) {
      messages.push(t("alerts.incidents.v2.phaseAnnouncement", { phase: phaseLabel.value }));
    }
    if (stale && !wasStale) {
      messages.push(t("alerts.incidents.v2.staleAnnouncement", { status: staleText.value }));
    }
    if (recovery && recovery !== previousRecovery && recoveryStatus.value) {
      messages.push(formatMessage(recoveryStatus.value.message));
    }
    if (other && other !== previousOther && otherStatus.value) {
      messages.push(formatMessage(otherStatus.value.message));
    }
    if (newChanges && newChanges !== previousChanges) messages.push(newChanges);
    if (rankChanged && rankChanged !== previousRankChanged) messages.push(rankChanged);
    if (findings && findings !== previousFindings && props.pendingCount) {
      messages.push(
        t("alerts.incidents.v2.respond.findingsAnnouncement", {
          findings: findingsText.value,
        }),
      );
    }
    politeAnnouncement.value = {
      revision: politeAnnouncement.value.revision + Number(messages.length > 0),
      text: messages.join(" "),
    };
  },
  { flush: "post" },
);
function focusHeading() {
  header.value
    ?.querySelector<HTMLElement>("[data-incident-heading]")
    ?.focus({ preventScroll: true });
}

defineExpose({ focusHeading });

const windowLocation = () => window.location.href;
const sharing = ref(false);
function copy(value: string) {
  return copyToClipboard(value, t, {
    successMessage: t("common.copySuccess"),
    errorMessage: t("alerts.incidents.v2.copyFailed"),
  });
}

async function shareIncident() {
  const incident = props.incident;
  if (!incident || sharing.value) return;
  sharing.value = true;
  const failed = t("alerts.incidents.v2.shareFailed");
  try {
    const shortLink = shortURL.create(incident.org_id, windowLocation()).then(({ data }) => {
      const url: unknown = data?.short_url;
      if (typeof url !== "string" || !url) throw new Error("Missing short URL");
      return url;
    });
    if (await copyPendingText(shortLink)) {
      toast({ variant: "success", message: t("alerts.incidents.v2.shareCopied") });
    } else {
      toast({ variant: "error", message: failed });
    }
  } catch {
    toast({ variant: "error", message: failed });
  } finally {
    sharing.value = false;
  }
}

function exportIncident() {
  const incident = props.incident;
  if (!incident) return;
  const exported = downloadFile(
    `${incidentDisplayId(incident)}.json`,
    JSON.stringify(incident, null, 2),
    "application/json",
  );
  if (!exported) toast({ variant: "error", message: t("alerts.incidents.archive.exportFailed") });
}
</script>
