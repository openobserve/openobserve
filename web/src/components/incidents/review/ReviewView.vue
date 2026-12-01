<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div id="incident-review" role="tabpanel" aria-labelledby="incident-review-tab">
    <div v-if="reviewQuery.isPending.value" class="text-text-secondary p-4 text-sm" role="status">
      {{ t("alerts.incidents.review.loading") }}
    </div>
    <div v-else-if="!review" class="flex flex-wrap items-center gap-2 p-4">
      <p role="status">
        {{
          t(
            reviewQuery.isError.value
              ? "alerts.incidents.review.loadError"
              : "alerts.incidents.review.noReview",
          )
        }}
      </p>
      <OButton v-if="reviewQuery.isError.value" variant="outline" size="sm" @click="reloadReview">
        {{ t("alerts.incidents.review.retry") }}
      </OButton>
      <OButton
        v-else-if="!archived && incident.phase === 'resolved'"
        variant="outline"
        size="sm"
        :loading="busy"
        @click="draftReview"
      >
        {{ t("alerts.incidents.review.draftReview") }}
      </OButton>
      <p v-if="error" role="alert" class="text-badge-error-soft-text">{{ error }}</p>
      <ReviewActionItems
        class="basis-full"
        :items="items"
        :org="org"
        :incident-id="incident.id"
        :timezone="timezone"
        :readonly="archived"
        :loading="actionItemsQuery.isPending.value"
        :error="actionItemsQuery.isError.value"
        @retry="reloadItems"
      />
    </div>
    <div
      v-else-if="documentReview"
      class="mx-auto grid min-w-0 grid-cols-1 items-start lg:grid-cols-[13.75rem_minmax(0,1fr)] xl:grid-cols-[13.75rem_minmax(0,1fr)_20rem]"
    >
      <nav
        :aria-label="t('alerts.incidents.review.sectionsLabel')"
        class="border-border-subtle flex min-w-0 flex-col gap-0.5 p-3 lg:sticky lg:top-0 lg:border-e"
      >
        <p class="text-text-secondary px-2 pb-1 text-xs">
          {{ t("alerts.incidents.review.outline") }}
        </p>
        <OButton
          v-for="section in visibleSections"
          :key="section"
          as="a"
          :href="sectionHref(section)"
          :variant="activeSection === section ? 'section-chip' : 'ghost'"
          size="xs"
          class="w-full justify-start!"
          :aria-current="activeSection === section ? 'location' : undefined"
          @click="followSection($event, section)"
        >
          <span
            :class="['size-1.5 shrink-0 rounded-full', outlineTone(section)]"
            aria-hidden="true"
          />
          <span class="min-w-0 grow text-start whitespace-normal">{{ sectionLabel(section) }}</span>
          <span class="text-text-secondary shrink-0 text-xs">{{ outlineLabel(section) }}</span>
          <span
            v-if="section === 'action_items' && items.length"
            class="text-text-secondary text-xs"
          >
            {{ items.length }}
          </span>
        </OButton>
      </nav>

      <article
        :aria-label="t('alerts.incidents.review.tab')"
        class="max-w-[72ch] min-w-0 space-y-5 p-4"
      >
        <header class="space-y-1">
          <p class="text-text-secondary text-xs">
            {{
              t("alerts.incidents.review.created", { time: time(review.created_at, "d LLL HH:mm") })
            }}
            <template v-if="resolver">
              {{
                t("alerts.incidents.review.createdOnResolve", {
                  name: resolver,
                  incident: displayId,
                })
              }}
            </template>
            ·
            {{
              t("alerts.incidents.review.lastEdit", {
                time: time(review.updated_at, "d LLL HH:mm"),
              })
            }}
          </p>
          <h2 class="text-text-heading text-xl font-semibold">{{ documentReview.title }}</h2>
          <p v-if="incident.comms_owner" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.review.commsOwner", { name: nameOf(incident.comms_owner) }) }}
          </p>
          <div v-if="revision" class="flex flex-wrap items-center gap-2">
            <OBadge variant="warning-soft" size="sm">{{
              t("alerts.incidents.review.revision")
            }}</OBadge>
            <OButton variant="link" size="xs" @click="showPublished = !showPublished">
              {{
                t(
                  showPublished
                    ? "alerts.incidents.review.showRevision"
                    : "alerts.incidents.review.showPublished",
                )
              }}
            </OButton>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <p v-if="drafting" class="text-text-secondary text-sm" role="status">
              {{ t("alerts.incidents.review.drafting") }}
            </p>
            <p
              v-else-if="review.draft.state === 'failed'"
              class="text-badge-warning-soft-text text-sm"
              role="status"
            >
              {{ t("alerts.incidents.review.draftFailed") }}
            </p>
            <OButton
              v-if="!readonly && !drafting"
              variant="ghost"
              size="xs"
              :disabled="busy"
              @click="draftReview"
            >
              {{
                t(
                  review.draft.state === "failed"
                    ? "alerts.incidents.review.retry"
                    : "alerts.incidents.review.redraft",
                )
              }}
            </OButton>
          </div>
          <p
            v-if="error && !errorInRail && !merge"
            class="text-badge-error-soft-text text-sm"
            role="alert"
          >
            {{ error }}
          </p>
        </header>

        <template v-for="section in documentSections" :key="section">
          <div
            :id="anchor(section)"
            :aria-label="sectionLabel(section)"
            tabindex="-1"
            class="scroll-mt-4"
            :class="
              section === 'leadership_summary'
                ? 'rounded-surface border-border-subtle bg-surface-panel border p-3'
                : undefined
            "
          >
            <ReviewTimeline
              v-if="section === 'timeline'"
              :review="documentReview"
              :heading-id="anchor(section) + '-heading'"
              :readonly="readonly"
              :busy="busy"
              :timezone="timezone"
              :time="time"
              @save="save"
            />
            <section
              v-else-if="section === 'recurrence'"
              :aria-labelledby="anchor(section) + '-heading'"
            >
              <h3 :id="anchor(section) + '-heading'" class="text-text-heading font-semibold">
                {{ sectionLabel(section) }}
              </h3>
              <ul v-if="related.length" class="mt-1 list-disc space-y-1 ps-5">
                <li v-for="link in related" :key="link.id">
                  <RouterLink
                    class="text-text-link hover:text-text-link-hover"
                    :to="incidentLocation(link.related_incident_id)"
                  >
                    {{ link.related_incident_id }}
                  </RouterLink>
                </li>
              </ul>
              <p
                v-else-if="links.isPending.value"
                class="text-text-secondary mt-1 text-sm"
                role="status"
              >
                {{ t("common.loading") }}
              </p>
              <div v-else-if="links.isError.value" class="mt-1 flex items-center gap-2">
                <p class="text-text-secondary text-sm" role="status">
                  {{ t("alerts.incidents.review.recurrenceLoadError") }}
                </p>
                <OButton variant="link" size="xs" @click="reloadLinks">
                  {{ t("alerts.incidents.review.retry") }}
                </OButton>
              </div>
              <p v-else class="text-text-secondary mt-1 text-sm">
                {{ t("alerts.incidents.review.empty") }}
              </p>
            </section>
            <ReviewSection
              v-else
              :review="documentReview"
              :section="section"
              :readonly="readonly"
              :busy="busy"
              :cause-reviewer="causeReviewer"
              :cause-reviewed="publication?.cause.trust === 'reviewed'"
              :save-token="savedSections[section] ?? 0"
              @save="save"
            >
              <template v-if="section === 'impact' && !publication" #facts>
                <ReviewImpactFacts
                  :incident="incident"
                  :brief="brief"
                  :declared-at="declaredAt"
                  :owned-at="ownedAt"
                  :time="time"
                  :timezone="timezone"
                />
              </template>
            </ReviewSection>
          </div>
        </template>
      </article>

      <aside
        :aria-label="t('alerts.incidents.review.statusAndItems')"
        class="border-border-subtle flex min-w-0 flex-col gap-3 p-3 lg:col-start-2 xl:col-start-3 xl:border-s"
      >
        <ReviewStatusRail
          :review="review"
          :severity="incident.severity"
          :timezone="timezone"
          :readonly="archived || !!snapshot"
          :busy="busy"
          :can-approve="canApprove"
          :error="errorInRail ? error : undefined"
          :cause-reviewer="liveCauseReviewer"
          :owner="incident.assigned_to"
          :name-of="nameOf"
          :submitted-at="submittedAt"
          :section-count="visibleSections.length"
          @submit="submit"
          @approve="approve"
          @skip="skip"
          @retry="retryDelivery"
          @section="openSection"
        >
          <template #actions="{ canSkip, openSkip }">
            <ReviewExportMenu
              :org="org"
              :incident-id="incident.id"
              :review-href="reviewHref"
              :published="!!review.published_body"
              :statement="review.published_body?.customer_statement"
              :can-skip="canSkip && review.state === 'in_review'"
              @skip="openSkip"
            />
          </template>
          <template #preview>
            <article
              :aria-label="t('alerts.incidents.review.preview.title')"
              class="rounded-surface border-border-subtle bg-surface-panel space-y-2 border p-3 text-sm"
            >
              <p class="text-text-secondary text-xs font-medium">
                {{ t("alerts.incidents.review.preview.title") }}
              </p>
              <div class="flex flex-wrap items-center gap-2">
                <OTag type="incidentPriority" :value="incident.severity" size="sm" />
                <h4 class="text-text-heading font-semibold">
                  {{ t("alerts.incidents.review.preview.published", { title: review.title }) }}
                </h4>
              </div>
              <p class="text-text-secondary text-xs">
                {{ displayId }} · {{ time(incident.created_at, "d LLL HH:mm") }}
              </p>
              <p class="wrap-break-word whitespace-pre-wrap">{{ review.leadership_summary }}</p>
              <dl class="space-y-2">
                <div>
                  <dt class="text-text-secondary text-xs font-medium">
                    {{ t("alerts.incidents.review.preview.impact") }}
                  </dt>
                  <dd class="wrap-break-word whitespace-pre-wrap">{{ previewImpact }}</dd>
                </div>
                <div>
                  <dt class="text-text-secondary text-xs font-medium">
                    {{ t("alerts.incidents.review.preview.cause") }}
                  </dt>
                  <dd class="wrap-break-word whitespace-pre-wrap">
                    {{ previewCause }}
                  </dd>
                  <dd class="text-text-secondary text-xs">{{ causeTrust }}</dd>
                </div>
                <div v-if="acceptedItems.length">
                  <dt class="text-text-secondary text-xs font-medium">
                    {{ t("alerts.incidents.review.preview.items") }}
                  </dt>
                  <dd>
                    <ul class="mt-1 space-y-1">
                      <li
                        v-for="item in acceptedItems"
                        :key="item.id"
                        class="flex flex-wrap items-baseline gap-x-1"
                      >
                        <OBadge variant="default-soft" size="sm">
                          {{ t(`alerts.incidents.review.actions.kinds.${item.kind}`) }}
                        </OBadge>
                        {{ item.title }}
                        <span class="text-text-secondary text-xs">
                          {{
                            item.owner_email
                              ? nameOf(item.owner_email)
                              : (item.owner_team_id ?? t("alerts.incidents.review.unknown"))
                          }}
                          ·
                          {{
                            item.due_at === null
                              ? t("alerts.incidents.review.unknown")
                              : time(item.due_at, "d LLL")
                          }}
                        </span>
                      </li>
                    </ul>
                  </dd>
                </div>
              </dl>
              <OButton
                as="a"
                :href="reviewHref"
                variant="outline"
                size="sm"
                target="_blank"
                rel="noopener"
              >
                {{ t("alerts.incidents.review.preview.open") }}
              </OButton>
              <p class="text-text-secondary text-xs">
                {{ t("alerts.incidents.review.preview.account") }}
              </p>
            </article>
          </template>
        </ReviewStatusRail>

        <div
          :id="anchor('action_items')"
          :aria-label="sectionLabel('action_items')"
          tabindex="-1"
          class="scroll-mt-4"
        >
          <ReviewActionItems
            :items="items"
            :org="org"
            :incident-id="incident.id"
            :timezone="timezone"
            :readonly="archived"
            :loading="actionItemsQuery.isPending.value"
            :error="actionItemsQuery.isError.value"
            @retry="reloadItems"
          />
        </div>
      </aside>
    </div>

    <ReviewMergeView
      v-if="merge && !readonly"
      :key="merge.latest.version"
      :edit="merge.edit"
      :latest="merge.latest"
      :busy="busy"
      :error="error"
      :time="time"
      @save="saveMerged"
      @discard="discardMerge"
      @close="merge = undefined"
    />
  </div>
</template>

<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, nextTick, ref, shallowRef, useId, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { isAxiosError } from "axios";
import { DateTime } from "luxon";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { Incident, IncidentBrief, IncidentEvent } from "@/services/incidents";
import { incidentRequestError } from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import {
  approveReviewMutation,
  INCIDENT_EVENTS_POLL_MS,
  incidentActionItemsQuery,
  incidentLinksQuery,
  incidentReviewQuery,
  putReviewMutation,
  redraftReviewMutation,
  retryDeliveryMutation,
  skipReviewMutation,
  submitReviewMutation,
} from "@/services/incidents.queries";
import type { ApproveReview, Review } from "@/ts/interfaces/incidentReview";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import ReviewActionItems from "./ReviewActionItems.vue";
import ReviewExportMenu from "./ReviewExportMenu.vue";
import ReviewImpactFacts from "./ReviewImpactFacts.vue";
import ReviewMergeView from "./ReviewMergeView.vue";
import ReviewSection from "./ReviewSection.vue";
import ReviewStatusRail from "./ReviewStatusRail.vue";
import ReviewTimeline from "./ReviewTimeline.vue";
import { formatReviewDate } from "./reviewDates";
import {
  putReviewEdit,
  reviewSections,
  sectionText,
  timelineHasHiddenContext,
  type ReviewEdit,
  type ReviewSectionKey,
} from "./reviewSections";

const props = defineProps<{
  org: string;
  incident: Incident;
  timezone: string;
  viewer?: string;
  admin: boolean;
  section?: string | null;
  brief?: IncidentBrief;
  events?: IncidentEvent[];
  nameOf: (identity: string) => string;
}>();
const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const client = useQueryClient();
const localId = useId();
const queryOptions = () => incidentReviewQuery(props.org, props.incident.id);
const reviewQuery = useQuery(() => ({
  ...queryOptions(),
  refetchInterval: ({ state }) =>
    isDrafting(state.data) ||
    state.data?.deliveries.some(({ state }) => state === "pending" || state === "sending")
      ? INCIDENT_EVENTS_POLL_MS
      : false,
}));
const review = computed(() => reviewQuery.data.value);
const actionItemsQuery = useQuery(() => ({
  ...incidentActionItemsQuery(props.org, props.incident.id),
  refetchInterval: ({ state }) =>
    state.data?.some(
      ({ tracker_state }) => tracker_state === "pending" || tracker_state === "creating",
    )
      ? INCIDENT_EVENTS_POLL_MS
      : false,
}));
const items = computed(() => actionItemsQuery.data.value ?? []);
const acceptedItems = computed(() =>
  items.value.filter(({ state }) => state !== "proposed").slice(0, 50),
);
const links = useQuery(() => ({
  ...incidentLinksQuery(props.org, props.incident.id),
  enabled: !!review.value,
}));
const related = computed(() =>
  (links.data.value ?? []).filter(
    ({ kind, state }) =>
      (kind === "similar" || kind === "recurrence") &&
      (state === "confirmed" || state === "suggested"),
  ),
);
const put = useMutation(() => putReviewMutation(props.org, props.incident.id));
const redraft = useMutation(() => redraftReviewMutation(props.org, props.incident.id));
const submitMutation = useMutation(() => submitReviewMutation(props.org, props.incident.id));
const approveMutation = useMutation(() => approveReviewMutation(props.org, props.incident.id));
const skipMutation = useMutation(() => skipReviewMutation(props.org, props.incident.id));
const retryMutation = useMutation(() => retryDeliveryMutation(props.org, props.incident.id));

const archived = computed(() => props.incident.archived_at != null);
const busy = ref(false);
const error = ref<I18nText>();
const errorInRail = ref(false);
const merge = shallowRef<{ edit: ReviewEdit; latest: Review }>();
const savedSections = ref<Partial<Record<ReviewSectionKey, number>>>({});
const showPublished = ref(false);
const revision = computed(
  () => !!review.value?.published_body && review.value.state !== "published",
);
const snapshot = computed(() =>
  showPublished.value && revision.value ? review.value?.published_body : undefined,
);
const publication = computed(
  () =>
    snapshot.value ??
    (review.value?.state === "published" ? review.value.published_body : undefined),
);
const documentReview = computed<Review | undefined>(() => {
  const value = review.value;
  if (!value) return;
  const body = publication.value;
  if (!body) return value;
  return {
    ...value,
    ...body,
    version: value.version,
    ai_sections: snapshot.value ? [] : value.ai_sections,
    warnings: snapshot.value ? [] : value.warnings,
  };
});
const readonly = computed(
  () => archived.value || !!snapshot.value || review.value?.state === "skipped",
);
const canApprove = computed(
  () =>
    props.admin ||
    review.value?.approvers.some(
      (approver) => approver.toLowerCase() === props.viewer?.toLowerCase(),
    ) === true,
);
const liveCauseReviewer = computed(() => {
  const {
    cause_reviewed_by: reviewer,
    cause_reviewed_at: at,
    cause_line: sentence,
  } = props.incident;
  const trigger = review.value?.sections.trigger;
  if (!reviewer || at == null || !sentence || !trigger) return undefined;
  const stamp = DateTime.fromMillis(at / 1_000, { zone: "UTC" }).toFormat(
    "yyyy-MM-dd HH:mm:ss 'UTC'",
  );
  if (trigger === sentence || trigger === `${sentence}\n\nReviewed by ${reviewer} · ${stamp}`) {
    return props.nameOf(reviewer);
  }
  return undefined;
});
const causeReviewer = computed(() => (publication.value ? undefined : liveCauseReviewer.value));
const causeTrust = computed(() =>
  liveCauseReviewer.value
    ? t("alerts.incidents.review.reviewedBy", { name: liveCauseReviewer.value })
    : t("alerts.incidents.review.unconfirmed"),
);
const previewImpact = computed(() =>
  review.value?.sections.impact
    .split("\n")
    .filter((line) => !line.startsWith("open to record:") && !line.startsWith("open to verified:"))
    .map((line) => line.split(" · pass window ", 1)[0])
    .join("\n"),
);
const previewCause = computed(() => {
  const line =
    review.value?.sections.trigger
      .split("\n")
      .map((text) => text.trim())
      .find(Boolean) ?? "";
  return line.match(/^.*?[.!?](?=\s|$)/u)?.[0] ?? line;
});
const declaredAt = computed(() => props.events?.find(({ type }) => type === "Declared")?.timestamp);
const ownedAt = computed(
  () => props.events?.find(({ type }) => type === "Acknowledged")?.timestamp,
);
const displayId = computed(() => incidentDisplayId(props.incident));
const resolver = computed(() => {
  const created = review.value?.created_at;
  const resolved =
    created === undefined
      ? undefined
      : props.events?.findLast(
          ({ type, timestamp }) => type === "Resolved" && timestamp <= created,
        );
  return resolved?.data?.user_id ? props.nameOf(resolved.data.user_id) : undefined;
});
const submittedAt = computed(
  () =>
    props.events?.findLast(
      ({ type, data }) =>
        type === "ReviewStateChanged" &&
        data?.review_id === review.value?.id &&
        data?.from === "draft" &&
        data?.to === "in_review",
    )?.timestamp,
);
const drafting = computed(() => isDrafting(review.value));
const visibleSections = computed(() =>
  reviewSections.filter(
    (section) => section !== "addendum" || !!documentReview.value?.sections.addendum,
  ),
);
const documentSections = computed(() =>
  visibleSections.value.filter((section) => section !== "action_items"),
);
const activeSection = computed(
  () => visibleSections.value.find((section) => section === props.section) ?? "leadership_summary",
);
const reviewHref = computed(
  () =>
    new URL(
      router.resolve({
        ...incidentLocation(props.incident.id),
        query: { org_identifier: props.org, view: "review" },
      }).href,
      window.location.href,
    ).href,
);

watch(
  [() => props.section, () => !!review.value],
  async ([section, loaded]) => {
    if (!section || !loaded) return;
    await nextTick();
    const element = document.getElementById(anchor(activeSection.value));
    element?.scrollIntoView?.({ block: "nearest" });
    element?.focus({ preventScroll: true });
  },
  { immediate: true },
);

watch(readonly, (locked) => {
  if (locked) merge.value = undefined;
});

function isDrafting(value?: Review | null) {
  return value?.draft.state === "requested" || value?.draft.state === "drafting";
}

function time(at: number, format = "HH:mm") {
  return formatReviewDate(at, props.timezone, t, format);
}

function sectionLabel(section: ReviewSectionKey) {
  return t(`alerts.incidents.review.sections.${section}`);
}

function anchor(section: ReviewSectionKey) {
  return `${localId}-review-${section}`;
}

function outlineState(section: ReviewSectionKey) {
  const value = documentReview.value;
  if (!value) return "empty";
  if (
    value.ai_sections.includes(section) ||
    (section === "went_well" && value.ai_sections.includes("hard"))
  )
    return "aiDraft";
  switch (section) {
    case "timeline":
      return value.timeline.length ? "edited" : "empty";
    case "action_items":
      return items.value.length ? "edited" : "empty";
    case "recurrence":
      return related.value.length ? "edited" : "empty";
    case "went_well":
      return value.sections.went_well.trim() || value.sections.hard.trim() ? "edited" : "empty";
    default:
      return sectionText(value, section).trim() ? "edited" : "empty";
  }
}

function outlineLabel(section: ReviewSectionKey) {
  return t(`alerts.incidents.review.${outlineState(section)}`);
}

function outlineTone(section: ReviewSectionKey) {
  return {
    aiDraft: "bg-ai-accent",
    edited: "bg-accent",
    empty: "bg-border-default",
  }[outlineState(section)];
}

function sectionHref(section: ReviewSectionKey) {
  return router.resolve({ query: { ...route.query, view: "review", section } }).href;
}

function followSection(event: MouseEvent, section: ReviewSectionKey) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  void openSection(section);
}

async function openSection(section: string) {
  const target = section === "hard" ? "went_well" : section;
  if (target !== props.section) {
    await router.replace({
      hash: route.hash,
      query: { ...route.query, view: "review", section: target },
    });
  } else {
    const element = document.getElementById(anchor(activeSection.value));
    element?.scrollIntoView?.({ block: "nearest" });
    element?.focus({ preventScroll: true });
  }
}

function incidentLocation(id: string) {
  return { name: "incidentDetail", params: { id }, query: { org_identifier: props.org } };
}

function reloadReview() {
  void reviewQuery.refetch();
}

function reloadItems() {
  void actionItemsQuery.refetch();
}

function reloadLinks() {
  void links.refetch();
}

function setError(failure: unknown) {
  const message = incidentRequestError(failure);
  error.value = message ? raw(message) : t("alerts.incidents.review.error");
}

function remember(next: Review) {
  client.setQueryData<Review | null>(
    incidentKeys.review(next.org_id, next.incident_id),
    (current) =>
      current && (current.version > next.version || current.updated_at > next.updated_at)
        ? current
        : next,
  );
}

async function runWrite(write: () => Promise<Review>, location: "rail" | "document" = "rail") {
  if (busy.value || archived.value) return;
  busy.value = true;
  error.value = undefined;
  errorInRail.value = location === "rail";
  try {
    remember(await write());
  } catch (failure) {
    setError(failure);
  } finally {
    busy.value = false;
  }
}

async function save(edit: ReviewEdit, base: Review) {
  if (busy.value || readonly.value) return;
  busy.value = true;
  error.value = undefined;
  errorInRail.value = false;
  try {
    remember(await put.mutateAsync(putReviewEdit(base, edit)));
    markSaved(edit.section);
  } catch (failure) {
    const conflict =
      isAxiosError<{ current_version?: number }>(failure) && failure.response?.status === 409
        ? failure.response.data?.current_version
        : undefined;
    if (typeof conflict === "number") {
      const latest = await reviewQuery.refetch();
      if (
        !latest.isError &&
        latest.data &&
        latest.data.version >= conflict &&
        latest.data.version > base.version
      ) {
        if (edit.section === "timeline" && timelineHasHiddenContext(latest.data.timeline)) {
          error.value = t("alerts.incidents.review.restrictedTimeline");
          return;
        }
        merge.value = { edit, latest: latest.data };
        return;
      }
      error.value = t("alerts.incidents.review.staleRead");
      return;
    }
    setError(failure);
  } finally {
    busy.value = false;
  }
}

function markSaved(section: ReviewSectionKey) {
  merge.value = undefined;
  savedSections.value[section] = (savedSections.value[section] ?? 0) + 1;
}

function saveMerged(edit: ReviewEdit) {
  if (merge.value) void save(edit, merge.value.latest);
}

function discardMerge() {
  if (merge.value) markSaved(merge.value.edit.section);
  error.value = undefined;
}

function draftReview() {
  void runWrite(() => redraft.mutateAsync(undefined), "document");
}

function submit(recipients: string[]) {
  void runWrite(() => submitMutation.mutateAsync(recipients));
}

function approve(body: ApproveReview) {
  void runWrite(async () => {
    try {
      return await approveMutation.mutateAsync(body);
    } catch (failure) {
      if (isAxiosError(failure) && [409, 422].includes(failure.response?.status ?? 0)) {
        await reviewQuery.refetch();
      }
      throw failure;
    }
  });
}

function skip(reason: string) {
  void runWrite(() => skipMutation.mutateAsync(reason));
}

async function retryDelivery(key: string) {
  if (busy.value || archived.value) return;
  busy.value = true;
  error.value = undefined;
  errorInRail.value = true;
  try {
    const delivery = await retryMutation.mutateAsync(key);
    const value = review.value;
    if (value && value.published_body?.version === delivery.approved_version) {
      remember({
        ...value,
        deliveries: value.deliveries.map((entry) => (entry.key === key ? delivery : entry)),
      });
    }
  } catch (failure) {
    setError(failure);
  } finally {
    busy.value = false;
  }
}
</script>
