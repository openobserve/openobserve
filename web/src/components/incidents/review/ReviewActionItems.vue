<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <section
    :aria-labelledby="headingId"
    class="border-border-default bg-surface-panel rounded-surface flex flex-col gap-2 border p-3"
    data-test="review-action-items"
  >
    <div class="flex flex-wrap items-center gap-2">
      <h2 :id="headingId" class="text-text-heading text-sm font-semibold">
        {{ t("alerts.incidents.review.actions.heading") }}
      </h2>
      <OTag variant="default-soft" :label="raw(String(items.length))" />
      <span v-if="proposedCount" class="text-text-secondary ms-auto text-xs">
        {{ t("alerts.incidents.review.actions.proposedCount", { count: proposedCount }) }}
      </span>
      <span v-else-if="allOwned" class="text-text-secondary ms-auto text-xs">
        {{ t("alerts.incidents.review.actions.allOwned") }}
      </span>
    </div>
    <p v-if="loading" role="status" class="text-text-secondary text-xs">
      {{ t("common.loading") }}
    </p>
    <div v-else-if="error" class="flex items-center gap-2 text-xs">
      <p role="alert">{{ t("alerts.incidents.review.actions.loadFailed") }}</p>
      <OButton variant="link" size="xs" @click="$emit('retry')">{{ t("common.retry") }}</OButton>
    </div>
    <p v-else-if="!items.length" class="text-text-secondary text-xs">
      {{ t("alerts.incidents.review.actions.empty") }}
    </p>
    <ul class="divide-border-subtle divide-y">
      <li
        v-for="item in items"
        :id="`${headingId}-${item.id}`"
        :key="item.id"
        class="flex flex-col gap-1 py-2"
        tabindex="-1"
      >
        <div class="flex items-start gap-2">
          <OTag
            variant="default-soft"
            :label="t(`alerts.incidents.review.actions.kinds.${item.kind}`)"
            class="min-w-16 justify-center"
          />
          <p class="text-text-heading min-w-0 flex-1 text-sm break-words">{{ item.title }}</p>
          <ODropdown v-if="!readonly" align="end">
            <template #trigger>
              <OButton
                variant="ghost"
                size="icon-xs"
                icon-left="more-horiz"
                :aria-label="t('alerts.incidents.review.actions.manageItem', { title: item.title })"
                :disabled="busy"
              />
            </template>
            <ODropdownItem @select="edit(item)">{{ t("common.edit") }}</ODropdownItem>
            <ODropdownItem @select="remove(item)">{{ t("common.delete") }}</ODropdownItem>
          </ODropdown>
        </div>
        <p
          v-if="vagueTitle(item.title)"
          class="text-badge-warning-soft-text flex items-center gap-1 text-xs"
        >
          <OIcon name="warning" size="xs" aria-hidden="true" />
          {{ t("alerts.incidents.review.actions.vagueTitle") }}
        </p>
        <p v-if="item.origin === 'system' && item.detail" class="text-text-secondary text-xs">
          {{ t("alerts.incidents.review.actions.proposedBySystem", { detail: item.detail }) }}
        </p>
        <p v-else-if="readonly && item.detail" class="text-text-secondary text-xs">
          {{ item.detail }}
        </p>
        <p v-if="readonly && item.done_proof" class="text-text-secondary text-xs">
          {{ t("alerts.incidents.review.actions.recordedProof", { proof: item.done_proof }) }}
        </p>
        <div class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <RespondAiBadge
            v-if="item.origin === 'ai' && item.state === 'proposed'"
            :label="t('alerts.incidents.review.actions.aiProposed')"
          />
          <OTag
            v-else-if="item.state === 'proposed'"
            type="incidentActionItemState"
            :value="item.state"
          />
          <span
            v-if="owner(item)"
            :title="item.owner_email ?? item.suggested_owner_email ?? undefined"
            class="inline-flex min-w-0 items-center gap-1 break-all"
          >
            <OAvatar
              v-if="item.owner_email || item.suggested_owner_email"
              size="sm"
              :value="item.owner_email ?? item.suggested_owner_email ?? undefined"
            />
            {{ owner(item) }}
          </span>
          <span v-else>{{ t("alerts.incidents.review.actions.noOwner") }}</span>
          <span v-if="due(item)" :class="{ 'text-badge-error-soft-text': isOverdue(item) }">{{
            due(item)
          }}</span>
          <OTag
            v-if="item.state !== 'proposed'"
            type="incidentActionItemState"
            :value="item.state"
          />
          <OButton
            v-if="!readonly && item.state === 'proposed' && prefilled(item)"
            variant="primary"
            size="xs"
            :loading="busyItem === item.id"
            :disabled="busy"
            :aria-label="t('alerts.incidents.review.actions.acceptItem', { title: item.title })"
            data-test="review-action-accept"
            @click="accept(item)"
          >
            {{ t("alerts.incidents.review.actions.accept") }}
          </OButton>
          <OPopover
            v-else-if="!readonly && item.state === 'proposed'"
            :open="accepting?.id === item.id"
            :aria-label="t('alerts.incidents.review.actions.acceptItem', { title: item.title })"
            align="end"
            content-class="w-68 p-3"
            @update:open="openAccept(item, $event)"
          >
            <template #trigger>
              <OButton
                variant="outline"
                size="xs"
                :disabled="busy"
                :aria-label="
                  t('alerts.incidents.review.actions.acceptItemDetails', { title: item.title })
                "
                data-test="review-action-accept-details"
              >
                {{ t("alerts.incidents.review.actions.acceptDetails") }}
              </OButton>
            </template>
            <ReviewActionItemForm
              v-if="accepting?.id === item.id"
              mode="accept"
              :item="accepting"
              :timezone="timezone"
              :team-options="teamOptions"
              :submit="(value, at) => accept(item, value, at)"
              @cancel="accepting = null"
            >
              <p v-if="actionError" role="alert" class="text-badge-error-soft-text text-xs">
                {{ actionError }}
              </p>
            </ReviewActionItemForm>
          </OPopover>
          <OButton
            v-if="item.tracker_key && trackerUrl(item.tracker_url)"
            as="a"
            variant="link"
            size="xs"
            :href="trackerUrl(item.tracker_url)?.href"
            target="_blank"
            rel="noopener noreferrer"
            icon-right="open-in-new"
          >
            {{ item.tracker_key }}
          </OButton>
          <span v-else-if="item.tracker_key">{{ item.tracker_key }}</span>
          <span v-else-if="trackerPending(item)" role="status">
            {{ t("alerts.incidents.review.actions.trackerCreating") }}
          </span>
          <template v-else>
            <span
              v-if="item.tracker_state === 'failed'"
              class="text-badge-error-soft-text"
              role="status"
            >
              {{ t("alerts.incidents.review.actions.trackerFailed") }}
            </span>
            <OPopover
              v-if="!readonly && item.state !== 'proposed'"
              :open="tracking === item.id"
              :aria-label="t('alerts.incidents.review.actions.tracker')"
              align="end"
              content-class="w-72 p-3"
              @update:open="openTracker(item, $event)"
            >
              <template #trigger>
                <OButton variant="link" size="xs" :disabled="busy">
                  {{
                    item.tracker_state === "failed"
                      ? t("common.retry")
                      : t("alerts.incidents.review.actions.tracker")
                  }}
                </OButton>
              </template>
              <div v-if="tracking === item.id" class="flex flex-col gap-3">
                <p class="text-text-secondary text-xs">
                  {{ t("alerts.incidents.review.actions.trackerHelp") }}
                </p>
                <div v-if="item.tracker_state !== 'failed'" class="flex gap-2">
                  <OButton
                    variant="outline"
                    size="xs"
                    :aria-pressed="trackerMode === 'link'"
                    @click="trackerMode = 'link'"
                  >
                    {{ t("alerts.incidents.review.actions.trackerLink") }}
                  </OButton>
                  <OButton
                    variant="outline"
                    size="xs"
                    :aria-pressed="trackerMode === 'create'"
                    @click="trackerMode = 'create'"
                  >
                    {{ t("alerts.incidents.review.actions.trackerCreate") }}
                  </OButton>
                </div>
                <OForm
                  :key="trackerMode"
                  v-slot="{ isSubmitting }"
                  class="flex flex-col gap-3"
                  :default-values="trackerDefaults"
                  :schema="trackerValidation"
                  @submit="(value) => saveTracker(item, value)"
                >
                  <template v-if="trackerMode === 'link'">
                    <OFormInput
                      name="url"
                      type="url"
                      :label="t('alerts.incidents.review.actions.trackerUrl')"
                    />
                    <OFormInput
                      name="key"
                      :label="t('alerts.incidents.review.actions.trackerKey')"
                    />
                  </template>
                  <OFormSelect
                    name="destination"
                    :label="t('alerts.incidents.review.actions.trackerDestination')"
                    :options="jiraOptions"
                    :loading="destinationQuery.isPending.value"
                    :required="trackerMode === 'create'"
                  />
                  <p
                    v-if="trackerMode === 'create' && destinationQuery.isError.value"
                    role="alert"
                    class="text-badge-error-soft-text text-xs"
                  >
                    {{ t("alerts.incidents.review.actions.trackerDestinationsFailed") }}
                  </p>
                  <p
                    v-else-if="
                      trackerMode === 'create' &&
                      destinationQuery.isSuccess.value &&
                      !jiraOptions.length
                    "
                    class="text-text-secondary text-xs"
                  >
                    {{ t("alerts.incidents.review.actions.noTrackerDestinations") }}
                  </p>
                  <p v-if="actionError" role="alert" class="text-badge-error-soft-text text-xs">
                    {{ actionError }}
                  </p>
                  <OButton
                    variant="primary"
                    size="sm-action"
                    type="submit"
                    :loading="isSubmitting"
                    class="self-end"
                  >
                    {{
                      trackerMode === "link"
                        ? t("alerts.incidents.review.actions.trackerLink")
                        : t("alerts.incidents.review.actions.trackerCreate")
                    }}
                  </OButton>
                </OForm>
              </div>
            </OPopover>
          </template>
        </div>
      </li>
    </ul>
    <template v-if="!readonly">
      <ReviewActionItemForm
        v-if="adding"
        mode="add"
        :timezone="timezone"
        :team-options="teamOptions"
        :submit="create"
        @cancel="closeAdd"
      >
        <p v-if="actionError" role="alert" class="text-badge-error-soft-text text-xs">
          {{ actionError }}
        </p>
      </ReviewActionItemForm>
      <OButton
        v-else
        :id="addButtonId"
        variant="ghost-primary"
        size="xs"
        icon-left="add"
        class="self-start"
        :disabled="busy"
        :aria-expanded="adding"
        @click="openAdd"
      >
        {{ t("alerts.incidents.review.actions.add") }}
      </OButton>
    </template>
    <ODrawer
      v-if="!readonly && editing"
      :open="true"
      :persistent="busy"
      :title="t('alerts.incidents.review.actions.editItem', { title: editing.title })"
      :form-id="editFormId"
      :primary-button-label="t('common.save')"
      :secondary-button-label="t('common.cancel')"
      size="sm"
      @update:open="closeEdit"
      @click:secondary="closeEdit(false)"
    >
      <ReviewActionItemForm
        mode="edit"
        :item="editing"
        :form-id="editFormId"
        :timezone="timezone"
        :team-options="teamOptions"
        :submit="saveEdit"
      >
        <p v-if="actionError" role="alert" class="text-badge-error-soft-text text-xs">
          {{ actionError }}
        </p>
      </ReviewActionItemForm>
    </ODrawer>
    <p
      v-if="actionError && !adding && !accepting && !editing && !tracking"
      role="alert"
      class="text-badge-error-soft-text text-xs"
    >
      {{ actionError }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import { DateTime } from "luxon";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { incidentRequestError } from "@/services/incidents";
import {
  acceptActionItemMutation,
  createActionItemMutation,
  deleteActionItemMutation,
  linkTrackerMutation,
  patchActionItemMutation,
} from "@/services/incidents.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import analytics from "@/services/product_analytics";
import type {
  ActionItem,
  CreateActionItem,
  LinkTracker,
  PatchActionItem,
} from "@/ts/interfaces/incidentReview";
import type { Destination } from "@/ts/interfaces/alert";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import RespondAiBadge from "../respond/RespondAiBadge.vue";
import ReviewActionItemForm from "./ReviewActionItemForm.vue";
import {
  trackerIssueUrl,
  trackerKey,
  trackerSchema,
  trackerUrl,
  type ActionItemForm,
  type TrackerForm,
} from "./ReviewActionItemForm.schema";

const props = defineProps<{
  items: ActionItem[];
  org: string;
  incidentId: string;
  timezone: string;
  readonly: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();
const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();
const headingId = useId();
const editFormId = useId();
const addButtonId = useId();

const adding = ref(false);
const editing = ref<ActionItem | null>(null);
const accepting = ref<ActionItem | null>(null);
const tracking = ref<string | null>(null);
const trackerMode = ref<TrackerForm["mode"]>("link");
const trackerValidation = trackerSchema(t, jiraSite);
const trackerDefaults = computed<TrackerForm>(() => ({
  mode: trackerMode.value,
  url: "",
  key: "",
  destination: null,
}));
const actionError = ref<I18nText>();
const busyItem = ref<string | null>(null);
const confirmingDelete = ref(false);
const busy = computed(() => busyItem.value !== null || confirmingDelete.value);
const { nameOf } = useOrgUserNames(() =>
  props.items.some((item) => item.owner_email || item.suggested_owner_email),
);
const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled:
    Boolean(props.org) &&
    (adding.value ||
      editing.value !== null ||
      accepting.value !== null ||
      props.items.some((item) => item.owner_team_id !== null)),
}));
const destinationQuery = useQuery(() => ({
  ...destinationsQuery(props.org, "alert"),
  enabled: Boolean(props.org) && tracking.value !== null,
}));
const jiraDestinations = computed<Destination[]>(() => {
  const destinations: Destination[] = destinationQuery.data.value ?? [];
  return destinations.filter((destination) => destination.destination_type_name === "jira");
});
const jiraOptions = computed(() =>
  jiraDestinations.value.map(({ name }) => ({ value: name, label: raw(name) })),
);
const teamOptions = computed(() =>
  (teams.data.value ?? []).map(({ id, name }) => ({ value: id, label: raw(name) })),
);
const createMutation = useMutation(() => createActionItemMutation(props.org, props.incidentId));
const acceptMutation = useMutation(() => acceptActionItemMutation(props.org, props.incidentId));
const patchMutation = useMutation(() => patchActionItemMutation(props.org, props.incidentId));
const deleteMutation = useMutation(() => deleteActionItemMutation(props.org, props.incidentId));
const trackerMutation = useMutation(() => linkTrackerMutation(props.org, props.incidentId));
const proposedCount = computed(
  () => props.items.filter((item) => item.state === "proposed").length,
);
const allOwned = computed(
  () =>
    props.items.length > 0 && props.items.every((item) => item.owner_email || item.owner_team_id),
);
watch(
  () => props.readonly,
  (readonly) => {
    if (!readonly) return;
    adding.value = false;
    editing.value = null;
    accepting.value = null;
    tracking.value = null;
  },
);

function prefilled(item: ActionItem) {
  const assigned = item.suggested_owner_email || item.owner_email || item.owner_team_id;
  return Boolean(assigned && (item.suggested_due_at ?? item.due_at) != null);
}

function owner(item: ActionItem) {
  const email = item.owner_email ?? item.suggested_owner_email;
  const team =
    teams.data.value?.find((candidate) => candidate.id === item.owner_team_id)?.name ??
    item.owner_team_id;
  const value = [email && nameOf(email), team].filter(Boolean).join(" · ");
  return value && !item.owner_email && item.suggested_owner_email
    ? t("alerts.incidents.review.actions.prefilled", { value })
    : value;
}

function due(item: ActionItem) {
  const at = item.due_at ?? item.suggested_due_at;
  if (at == null) return;
  const date = DateTime.fromMillis(at / 1_000, { zone: props.timezone });
  const text = [date.toFormat("d MMM"), incidentZoneLabel(date, t)].filter(Boolean).join(" ");
  if (isOverdue(item)) return t("alerts.incidents.review.actions.overdue", { date: text });
  if (item.due_at == null) return t("alerts.incidents.review.actions.prefilled", { value: text });
  return text;
}

function isOverdue(item: ActionItem) {
  return item.overdue && (item.state === "open" || item.state === "in_progress");
}

function jiraSite(name: string) {
  return jiraDestinations.value.find((destination) => destination.name === name)?.url;
}

function trackerPending(item: ActionItem) {
  return item.tracker_state === "pending" || item.tracker_state === "creating";
}

function vagueTitle(title: string) {
  const words = title
    .trim()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  return (
    words.length < 4 ||
    /^improve\s+(?:things|stuff|something|everything|anything|it|them)\b/i.test(title)
  );
}

function openAdd() {
  actionError.value = undefined;
  adding.value = true;
}

function focusById(id: string) {
  void nextTick(() => document.getElementById(id)?.focus());
}

function closeAdd() {
  adding.value = false;
  focusById(addButtonId);
}

function openAccept(item: ActionItem, open: boolean) {
  if (open) actionError.value = undefined;
  if (open || accepting.value?.id === item.id) accepting.value = open ? item : null;
}

function openTracker(item: ActionItem, open: boolean) {
  if (open) {
    actionError.value = undefined;
    trackerMode.value = item.tracker_state === "failed" ? "create" : "link";
  }
  if (open || tracking.value === item.id) tracking.value = open ? item.id : null;
}

function edit(item: ActionItem) {
  actionError.value = undefined;
  editing.value = item;
}

function finishEdit(itemId: string) {
  editing.value = null;
  focusById(`${headingId}-${itemId}`);
}

function closeEdit(open: boolean) {
  if (!open && !busy.value && editing.value) finishEdit(editing.value.id);
}

async function perform(itemId: string, write: () => Promise<unknown>, after: () => void) {
  if (props.readonly || busy.value) return;
  actionError.value = undefined;
  busyItem.value = itemId;
  try {
    await write();
    after();
  } catch (error) {
    const stale = isAxiosError<{ code?: string }>(error) && error.response?.data?.code === "stale";
    if (stale) {
      emit("retry");
      if (editing.value) finishEdit(editing.value.id);
      actionError.value = t("alerts.incidents.review.actions.stale");
    } else {
      const message = incidentRequestError(error);
      actionError.value = message ? raw(message) : t("alerts.incidents.review.actions.saveFailed");
    }
  } finally {
    busyItem.value = null;
  }
}

async function create(value: ActionItemForm, at: number | null) {
  const body: CreateActionItem = {
    title: value.title.trim(),
    detail: value.detail.trim() || undefined,
    kind: value.kind,
    priority: value.priority,
    owner_email: value.ownerEmail.trim() || undefined,
    owner_team_id: value.ownerTeam ?? undefined,
    due_at: at ?? undefined,
  };
  await perform(
    "",
    () => createMutation.mutateAsync(body),
    () => {
      analytics.track("incident_action_item_created");
      closeAdd();
    },
  );
}

async function accept(item: ActionItem, value?: ActionItemForm, at?: number | null) {
  const dueAt = at ?? item.suggested_due_at ?? item.due_at;
  if (dueAt == null) return;
  const email = value ? value.ownerEmail.trim() : (item.suggested_owner_email ?? item.owner_email);
  const team = value ? value.ownerTeam : item.owner_team_id;
  const body = {
    owner_email: email || undefined,
    owner_team_id: team ?? undefined,
    due_at: dueAt,
  };
  await perform(
    item.id,
    () => acceptMutation.mutateAsync({ itemId: item.id, body }),
    () => {
      analytics.track("incident_action_item_accepted");
      accepting.value = null;
      focusById(`${headingId}-${item.id}`);
    },
  );
}

async function saveEdit(value: ActionItemForm, at: number | null) {
  const item = editing.value;
  if (!item) return;
  const body: PatchActionItem = {
    expected_updated_at: item.updated_at,
    title: value.title.trim(),
    detail: value.detail.trim() || null,
    kind: value.kind,
    priority: value.priority,
    owner_email: value.ownerEmail.trim() || null,
    owner_team_id: value.ownerTeam ?? null,
    due_at: at,
    state: value.state === item.state ? undefined : value.state,
    done_proof: value.proof.trim() || null,
  };
  await perform(
    item.id,
    () => patchMutation.mutateAsync({ itemId: item.id, body }),
    () => {
      analytics.track("incident_action_item_edited");
      finishEdit(item.id);
    },
  );
}

async function remove(item: ActionItem) {
  if (busy.value || props.readonly) return;
  confirmingDelete.value = true;
  const confirmed = await confirm({
    title: t("alerts.incidents.review.actions.removeTitle"),
    message: t("alerts.incidents.review.actions.removeMessage", { title: item.title }),
    confirmLabel: t("common.delete"),
    confirmVariant: "destructive",
    focusCancel: true,
  });
  confirmingDelete.value = false;
  if (!confirmed) return;
  await perform(
    item.id,
    () => deleteMutation.mutateAsync({ itemId: item.id, expectedUpdatedAt: item.updated_at }),
    () => analytics.track("incident_action_item_deleted"),
  );
}

async function saveTracker(item: ActionItem, value: TrackerForm) {
  let body: LinkTracker;
  if (value.mode === "create") {
    if (!value.destination) return;
    body = { destination: value.destination };
  } else {
    const url = trackerIssueUrl(value, jiraSite);
    const key = value.key.trim() || trackerKey(url);
    if (!url || !key) return;
    body = { url: url.href, key, kind: "jira" };
  }
  await perform(
    item.id,
    () => trackerMutation.mutateAsync({ itemId: item.id, body }),
    () => {
      analytics.track("incident_action_item_tracker_requested");
      tracking.value = null;
      focusById(`${headingId}-${item.id}`);
    },
  );
}
</script>
