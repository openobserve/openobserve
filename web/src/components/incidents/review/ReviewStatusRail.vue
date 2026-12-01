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
  <section
    :aria-labelledby="headingId"
    class="border-border-subtle bg-surface-panel rounded-surface grid gap-3 border p-3"
  >
    <header class="flex flex-wrap items-center gap-2">
      <h2
        :id="headingId"
        ref="heading"
        tabindex="-1"
        class="text-text-heading text-sm font-semibold"
      >
        {{ t("alerts.incidents.review.tab") }}
      </h2>
      <span role="status" aria-live="polite">
        <OTag
          type="incidentReviewState"
          :value="review.state"
          :label="t(`alerts.incidents.review.state.${review.state}`)"
          size="sm"
        />
      </span>
      <span
        v-if="review.state === 'in_review' && submittedAt != null"
        class="text-text-secondary ms-auto text-xs"
      >
        {{
          t("alerts.incidents.review.rail.submitted", {
            date: formatReviewDate(submittedAt, timezone, t),
          })
        }}
      </span>
      <OTag
        v-else-if="review.state === 'draft' || review.required"
        type="incidentPriority"
        :value="severity"
        :label="
          t(
            review.required
              ? 'alerts.incidents.review.rail.required'
              : 'alerts.incidents.review.rail.optional',
            { severity },
          )
        "
        size="sm"
        class="ms-auto"
      />
      <slot name="actions" :can-skip="canSkip" :open-skip="openSkip" />
    </header>

    <p
      v-if="review.published_body && review.state === 'in_review'"
      class="text-badge-warning-soft-text text-xs font-medium"
      role="status"
    >
      {{ t("alerts.incidents.review.rail.revision") }}
    </p>
    <dl class="flex flex-col gap-2 text-sm">
      <div v-if="review.state === 'draft'" class="flex items-start justify-between gap-2">
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.due") }}</dt>
        <dd class="text-right" :class="review.overdue ? 'text-badge-error-soft-text' : ''">
          {{ dueText }}
        </dd>
      </div>
      <div v-if="review.state === 'draft'" class="flex items-start justify-between gap-2">
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.owner") }}</dt>
        <dd class="flex items-center gap-1 text-right wrap-anywhere">
          <template v-if="ownerIdentity">
            <OAvatar
              :value="ownerIdentity"
              :name="personName(ownerIdentity)"
              :tooltip="false"
              size="sm"
            />
            {{ personName(ownerIdentity) }}
          </template>
          <template v-else>{{ t("alerts.incidents.review.unknown") }}</template>
        </dd>
      </div>
      <div class="flex items-start justify-between gap-2">
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.rail.approver") }}</dt>
        <dd class="flex flex-wrap items-center justify-end gap-1 text-right wrap-anywhere">
          <OAvatar
            v-for="person in approverIdentities"
            :key="person"
            :value="person"
            :name="personName(person)"
            :tooltip="false"
            size="sm"
          />
          {{ approverText }}
        </dd>
      </div>
      <div
        v-if="causeReviewer && review.state !== 'draft'"
        class="flex items-start justify-between gap-2"
      >
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.rail.causeReviewer") }}</dt>
        <dd class="text-right wrap-anywhere">{{ causeReviewer }}</dd>
      </div>
      <div v-if="review.state !== 'draft'" class="flex items-start justify-between gap-2">
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.due") }}</dt>
        <dd class="text-right" :class="review.overdue ? 'text-badge-error-soft-text' : ''">
          {{ dueText }}
        </dd>
      </div>
      <div v-if="review.state === 'draft'" class="flex items-start justify-between gap-2">
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.rail.aiSectionsLeft") }}</dt>
        <dd>
          {{
            sectionCount
              ? t("alerts.incidents.review.rail.sectionsLeft", {
                  count: review.ai_sections.length,
                  total: sectionCount,
                })
              : review.ai_sections.length
          }}
        </dd>
      </div>
      <div v-if="review.skip_reason" class="flex items-start justify-between gap-2">
        <dt class="text-text-secondary">{{ t("alerts.incidents.review.rail.skipReason") }}</dt>
        <dd class="text-right wrap-anywhere">{{ review.skip_reason }}</dd>
      </div>
    </dl>

    <template v-if="review.state === 'in_review'">
      <div class="grid gap-1">
        <h3 class="text-text-heading text-xs font-semibold">
          {{ t("alerts.incidents.review.rail.approvingPublishesTo") }}
        </h3>
        <ul v-if="review.recipients.length">
          <li
            v-for="recipient in review.recipients"
            :key="recipient"
            class="border-border-subtle flex items-center gap-2 border-t py-1 text-sm wrap-anywhere"
          >
            <OIcon name="chat" size="sm" class="text-text-secondary shrink-0" />
            {{ recipient }}
          </li>
        </ul>
        <p v-else class="text-text-secondary text-xs">
          {{ t("alerts.incidents.review.rail.noRecipients") }}
        </p>
      </div>

      <template v-if="canPublish">
        <OButton
          ref="approveButton"
          data-test="review-approve"
          variant="primary"
          size="sm"
          icon-left="check"
          class="h-auto! min-h-8 w-full py-1.5! text-center whitespace-normal!"
          :loading="busy && !confirmation"
          :disabled="Boolean(emptySection)"
          :focusable-unavailable="Boolean(emptySection)"
          :description-id="emptySection ? publishReasonId : undefined"
          :aria-expanded="review.ai_sections.length ? Boolean(confirmation) : undefined"
          :aria-controls="confirmation ? confirmId : undefined"
          @click="beginApproval"
        >
          {{ approveLabel }}
        </OButton>
        <p v-if="emptySection" :id="publishReasonId" class="text-badge-warning-soft-text text-xs">
          {{
            t("alerts.incidents.review.rail.emptySection", { section: sectionName(emptySection) })
          }}
        </p>
        <div
          v-if="confirmation"
          :id="confirmId"
          ref="confirmPanel"
          data-test="review-publish-confirm"
          role="alertdialog"
          :aria-labelledby="confirmTitleId"
          :aria-describedby="confirmDescriptionId"
          class="border-badge-purple-ol-border rounded-default grid gap-2 border p-2.5"
          @keydown.esc.stop.prevent="closeConfirmation(true)"
        >
          <h4 :id="confirmTitleId" class="text-text-heading text-sm font-semibold">
            {{ unreviewedLabel }}
          </h4>
          <ul class="grid gap-1">
            <li
              v-for="section in confirmation.ack_unreviewed"
              :key="section"
              class="flex items-center justify-between gap-2"
            >
              <OButton variant="link" size="xs" @click="reviewSection(section)">
                {{ sectionName(section) }}
              </OButton>
              <span class="text-text-secondary text-xs">
                {{ t("alerts.incidents.review.aiDraft") }}
              </span>
            </li>
          </ul>
          <p :id="confirmDescriptionId" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.review.rail.publishAsDrafted") }}
          </p>
          <div class="flex flex-wrap gap-2">
            <OButton
              ref="reviewFirstButton"
              variant="outline"
              size="sm"
              class="flex-1"
              :disabled="busy"
              @click="reviewFirst"
            >
              {{ t("alerts.incidents.review.rail.reviewFirst") }}
            </OButton>
            <OButton
              data-test="review-publish-anyway"
              variant="outline"
              size="sm"
              class="flex-1"
              :loading="busy"
              @click="confirmApproval"
            >
              {{ t("alerts.incidents.review.rail.publishAnyway") }}
            </OButton>
          </div>
          <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">{{ error }}</p>
          <slot name="preview" />
        </div>
      </template>
      <p class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.rail.accessNote") }}
      </p>
    </template>

    <template v-if="!readonly && review.state === 'draft'">
      <div class="flex flex-wrap gap-2">
        <OButton variant="outline" size="sm" class="flex-1" :disabled="busy" @click="openSubmit">
          {{ t("alerts.incidents.review.rail.submit") }}
        </OButton>
        <OButton v-if="canSkip" variant="outline" size="sm" :disabled="busy" @click="openSkip">
          {{ t("alerts.incidents.review.rail.skip") }}
        </OButton>
      </div>
      <p class="text-text-secondary flex items-start gap-1 text-xs">
        <OIcon name="info" size="xs" class="shrink-0" />
        {{ t("alerts.incidents.review.rail.approvalPublishes") }}
      </p>
    </template>

    <div aria-live="polite">
      <ul v-if="currentDeliveries.length" class="grid gap-2">
        <li
          v-for="delivery in currentDeliveries"
          :key="delivery.key"
          class="border-border-subtle flex items-start justify-between gap-2 border-t pt-2 text-xs"
        >
          <div class="min-w-0 wrap-anywhere">
            <p :class="canRetry(delivery) ? 'text-badge-error-soft-text' : 'text-text-heading'">
              {{
                t(`alerts.incidents.review.rail.delivery.${delivery.state}`, {
                  recipient: delivery.destination_id,
                })
              }}
            </p>
            <time
              v-if="delivery.sent_at != null"
              class="text-text-secondary"
              :datetime="new Date(delivery.sent_at / 1_000).toISOString()"
            >
              {{ formatReviewDate(delivery.sent_at, timezone, t, "d LLL HH:mm") }}
            </time>
            <p v-if="delivery.last_error" class="text-text-secondary">{{ delivery.last_error }}</p>
          </div>
          <OButton
            v-if="!readonly && canRetry(delivery)"
            data-test="review-retry-delivery"
            variant="link"
            size="xs"
            :disabled="busy"
            :aria-label="
              t('alerts.incidents.review.rail.retryRecipient', {
                recipient: delivery.destination_id,
              })
            "
            @click="emit('retry', delivery.key)"
          >
            {{ t("alerts.incidents.review.retry") }}
          </OButton>
        </li>
      </ul>
    </div>

    <p
      v-if="error && !submitOpen && !skipOpen && !confirmation"
      role="alert"
      class="text-badge-error-soft-text text-xs"
    >
      {{ error }}
    </p>

    <ODialog
      v-if="!readonly && review.state === 'draft'"
      v-model:open="submitOpen"
      size="sm"
      :title="t('alerts.incidents.review.rail.submit')"
      :primary-button-label="t('alerts.incidents.review.rail.submit')"
      :secondary-button-label="t('alerts.incidents.review.cancel')"
      :primary-button-loading="busy"
      :persistent="busy"
      @click:primary="emit('submit', [...recipientDraft])"
      @click:secondary="submitOpen = false"
    >
      <div class="grid gap-2">
        <OTagInput
          v-model="recipientDraft"
          :label="t('alerts.incidents.review.rail.recipients')"
          :aria-label="t('alerts.incidents.review.rail.recipients')"
          :disabled="busy"
        />
        <p class="text-text-secondary text-xs">
          {{ t("alerts.incidents.review.rail.recipientHelp") }}
        </p>
        <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">{{ error }}</p>
      </div>
    </ODialog>

    <ODialog
      v-if="canSkip"
      v-model:open="skipOpen"
      size="sm"
      :title="t('alerts.incidents.review.rail.skipReview')"
      :primary-button-label="t('alerts.incidents.review.rail.skipReview')"
      :secondary-button-label="t('alerts.incidents.review.cancel')"
      :primary-button-disabled="!skipReason.trim()"
      :primary-button-loading="busy"
      :persistent="busy"
      @click:primary="emit('skip', skipReason.trim())"
      @click:secondary="skipOpen = false"
    >
      <OTextarea
        v-model="skipReason"
        :label="t('alerts.incidents.review.rail.skipReason')"
        :disabled="busy"
        :rows="3"
        required
        autofocus
      />
      <p v-if="error" role="alert" class="text-badge-error-soft-text mt-2 text-xs">{{ error }}</p>
    </ODialog>
  </section>
</template>

<script setup lang="ts">
import { useTimestamp } from "@vueuse/core";
import { computed, nextTick, ref, useId, watch } from "vue";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OTagInput from "@/lib/forms/TagInput/OTagInput.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { Incident } from "@/services/incidents";
import type { ApproveReview, Review, ReviewDelivery } from "@/ts/interfaces/incidentReview";
import { useI18nTyped } from "@/types/i18n";
import { businessDaysBetween, formatReviewDate } from "./reviewDates";

const props = withDefaults(
  defineProps<{
    review: Review;
    severity: Incident["severity"];
    timezone: string;
    readonly: boolean;
    busy?: boolean;
    error?: string;
    canApprove?: boolean;
    owner?: string;
    causeReviewer?: string;
    submittedAt?: number;
    sectionCount?: number;
    nameOf?: (identity: string) => string;
  }>(),
  { canApprove: true },
);
const emit = defineEmits<{
  submit: [recipients: string[]];
  approve: [approval: ApproveReview];
  skip: [reason: string];
  retry: [key: string];
  section: [section: string];
}>();
defineSlots<{
  preview?: () => unknown;
  actions?: (props: { canSkip: boolean; openSkip: () => void }) => unknown;
}>();

const { t, locale } = useI18nTyped();
const now = useTimestamp({ interval: 60_000 });
const headingId = useId();
const publishReasonId = useId();
const confirmId = useId();
const confirmTitleId = useId();
const confirmDescriptionId = useId();

const heading = ref<HTMLHeadingElement>();
const confirmPanel = ref<HTMLElement>();
const approveButton = ref<InstanceType<typeof OButton>>();
const reviewFirstButton = ref<InstanceType<typeof OButton>>();
const confirmation = ref<ApproveReview>();
const submitOpen = ref(false);
const skipOpen = ref(false);
const recipientDraft = ref<string[]>([]);
const skipReason = ref("");

const personName = (identity: string) => props.nameOf?.(identity) || identity;
const sectionName = (section: string) => t(`alerts.incidents.review.sections.${section}`);
const ownerIdentity = computed(() => props.owner || props.review.author_email);
const approverIdentities = computed(() =>
  props.review.approved_by ? [props.review.approved_by] : props.review.approvers,
);
const approverText = computed(() => {
  const approvers = approverIdentities.value.map(personName);
  return approvers.length
    ? new Intl.ListFormat(locale.value, { type: "disjunction" }).format(approvers)
    : t("alerts.incidents.review.rail.orgAdmin");
});
const dueText = computed(() => {
  const dueAt = props.review.due_at;
  if (dueAt == null) return t("alerts.incidents.review.unknown");
  const date = formatReviewDate(dueAt, props.timezone, t);
  if (!["draft", "in_review"].includes(props.review.state)) return date;

  const days = businessDaysBetween(now.value * 1_000, dueAt, props.timezone);
  if (props.review.overdue) {
    const count = Math.abs(days);
    return count
      ? t("alerts.incidents.review.rail.daysOverdue", { date, count }, count)
      : t("alerts.incidents.review.rail.overdue", { date });
  }
  return days > 0 && props.review.state === "draft"
    ? t("alerts.incidents.review.rail.daysUntil", { date, count: days }, days)
    : date;
});

const canPublish = computed(
  () => props.review.state === "in_review" && !props.readonly && props.canApprove,
);
const canSkip = computed(
  () =>
    (props.review.state === "draft" || props.review.state === "in_review") &&
    !props.review.published_body &&
    !props.readonly &&
    props.canApprove,
);
const emptySection = computed(() => {
  const { leadership_summary, sections } = props.review;
  if (!leadership_summary.trim()) return "leadership_summary";
  if (!sections.impact.trim()) return "impact";
  if (!sections.trigger.trim()) return "trigger";
  return undefined;
});
const unreviewedLabel = computed(() =>
  t(
    "alerts.incidents.review.rail.unreviewed",
    { count: props.review.ai_sections.length },
    props.review.ai_sections.length,
  ),
);
const approveLabel = computed(() =>
  props.review.ai_sections.length
    ? t("alerts.incidents.review.rail.approveUnreviewed", { unreviewed: unreviewedLabel.value })
    : t("alerts.incidents.review.rail.approve"),
);

const currentDeliveries = computed(() => {
  const version = props.review.published_body?.version ?? props.review.approved_version;
  return props.review.deliveries.filter(
    (delivery) => delivery.approved_version === version && delivery.state !== "superseded",
  );
});
const canRetry = (delivery: ReviewDelivery) =>
  delivery.state === "failed" || delivery.state === "possible_duplicate";

function focusButton(button?: InstanceType<typeof OButton>) {
  const element: unknown = button?.$el;
  if (element instanceof HTMLElement) element.focus();
}

async function beginApproval() {
  if (!canPublish.value || emptySection.value || props.busy) return;
  const { version, ai_sections } = props.review;
  if (!ai_sections.length) {
    emit("approve", { version });
    return;
  }
  if (confirmation.value) {
    closeConfirmation(true);
    return;
  }
  confirmation.value = { version, ack_unreviewed: [...ai_sections] };
  await nextTick();
  focusButton(reviewFirstButton.value);
}

function closeConfirmation(restoreFocus = false) {
  confirmation.value = undefined;
  if (restoreFocus) focusButton(approveButton.value);
}

function confirmApproval() {
  if (!confirmation.value || !canPublish.value || emptySection.value || props.busy) return;
  emit("approve", confirmation.value);
}

function reviewSection(section: string) {
  if (props.busy) return;
  closeConfirmation();
  emit("section", section);
}

function reviewFirst() {
  const section = confirmation.value?.ack_unreviewed?.[0];
  if (section) reviewSection(section);
}

function openSubmit() {
  recipientDraft.value = [];
  submitOpen.value = true;
}

function openSkip() {
  skipReason.value = "";
  skipOpen.value = true;
}

watch([canPublish, () => props.review.version, () => props.review.ai_sections.join(",")], () => {
  if (confirmation.value) {
    closeConfirmation(canPublish.value && confirmPanel.value?.contains(document.activeElement));
  }
});

watch(
  () => props.review.state,
  async (state, previous) => {
    if (state !== "published" || previous !== "in_review") return;
    const active = document.activeElement;
    if (active !== approveButton.value?.$el && !confirmPanel.value?.contains(active)) return;
    await nextTick();
    heading.value?.focus();
  },
);

watch([() => props.readonly, () => props.review.state], ([readonly, state]) => {
  if (readonly || state !== "draft") submitOpen.value = false;
});

watch(canSkip, (allowed) => {
  if (!allowed) skipOpen.value = false;
});
</script>
