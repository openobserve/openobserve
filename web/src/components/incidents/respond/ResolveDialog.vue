<template>
  <ODialog
    :open="open"
    :title="t('alerts.incidents.resolve.title')"
    size="wide"
    :bottom-sheet="phone"
    :persistent="saving"
    data-test="resolve-dialog"
    @update:open="emit('update:open', $event)"
  >
    <div class="flex flex-col gap-4">
      <div class="flex flex-col gap-1.5">
        <p class="text-text-heading text-sm">
          {{ t("alerts.incidents.resolve.impactLabel") }}
        </p>
        <ORadioGroup
          :model-value="impact"
          :label="t('alerts.incidents.resolve.impactLabel')"
          :orientation="phone ? 'vertical' : 'horizontal'"
          :disabled="saving"
          class="md:grid md:grid-cols-3"
          @update:model-value="setImpact"
        >
          <ORadio
            v-for="choice in impacts"
            :key="choice"
            :value="choice"
            :data-test="`resolve-impact-${choice}`"
            variant="card"
            size="sm"
          >
            <template #label>
              <span class="block font-semibold">
                {{ t(`alerts.incidents.resolve.impact.${choice}.label`) }}
              </span>
              <span class="text-text-secondary block text-xs font-normal">
                {{ t(`alerts.incidents.resolve.impact.${choice}.detail`) }}
              </span>
            </template>
          </ORadio>
        </ORadioGroup>
      </div>

      <div class="flex flex-col gap-1.5">
        <p :id="windowId" class="text-text-heading text-sm">
          {{ t("alerts.incidents.resolve.window") }}
        </p>
        <p v-if="impact === 'none'" class="text-text-secondary text-compact">
          {{ t("alerts.incidents.resolve.windowCleared") }}
        </p>
        <div v-else role="group" :aria-labelledby="windowId" class="flex items-center gap-2">
          <template v-for="part in windowParts" :key="part">
            <span v-if="part === 'end'" class="text-text-secondary text-compact">
              {{ t("alerts.incidents.resolve.to") }}
            </span>
            <OInput
              v-if="editing === part"
              ref="windowEditor"
              :model-value="windowInput[part]"
              :input-attrs="{ 'aria-label': t(`alerts.incidents.resolve.windowField.${part}`) }"
              :suffix="zoneLabel(part)"
              :disabled="saving"
              autocomplete="off"
              type="datetime-local"
              size="sm"
              class="min-w-0 flex-1 md:max-w-60"
              @update:model-value="updateWindow(part, String($event))"
              @blur="editing = null"
            />
            <OButton
              v-else
              :aria-label="
                t('alerts.incidents.resolve.editWindowField', {
                  field: t(`alerts.incidents.resolve.windowField.${part}`),
                  value: timeLabel(part),
                })
              "
              :disabled="saving"
              variant="outline"
              icon-left="schedule"
              size="sm-action"
              class="min-w-0 justify-start! max-md:min-h-11 max-md:flex-1"
              @click="editWindow(part)"
            >
              {{ timeLabel(part) }}
            </OButton>
          </template>
        </div>
        <p v-if="duration" class="text-text-secondary text-xs">
          {{
            fromRecoveryWindow
              ? t("alerts.incidents.resolve.recoveryWindow", { duration })
              : duration
          }}
        </p>
      </div>

      <div class="flex flex-col gap-1.5">
        <p :id="causeId" class="text-text-heading text-sm">
          {{
            t(cause ? "alerts.incidents.resolve.causeTitle" : "alerts.incidents.resolve.causeLabel")
          }}
        </p>
        <div :aria-labelledby="causeId" role="group" class="grid grid-cols-2 gap-2 md:grid-cols-4">
          <OButton
            v-for="value in RESOLUTION_CAUSES"
            :key="value"
            :data-test="`resolve-cause-${value}`"
            :aria-pressed="cause === value"
            :variant="cause === value ? 'secondary' : 'outline'"
            :disabled="saving"
            size="xs"
            class="h-auto! min-h-7 whitespace-normal! max-md:min-h-11"
            @click="pickCause(value)"
          >
            {{ t(`alerts.incidents.resolve.cause.${value}`) }}
          </OButton>
        </div>
        <div
          v-if="aiCause"
          class="border-border-subtle border-s-badge-purple-soft-text rounded-surface flex flex-wrap items-center gap-2 border border-s-2 px-3 py-2"
        >
          <span class="max-md:basis-full"><RespondAiBadge :label="aiLabel" /></span>
          <strong class="text-text-heading text-compact min-w-0 flex-1 max-md:basis-1/2">
            {{ t(`alerts.incidents.resolve.cause.${aiCause}`) }}
          </strong>
          <OButton
            v-if="suggestedCause || aiCause !== 'still_unknown'"
            variant="outline"
            size="chip"
            class="max-md:min-h-11"
            :disabled="saving"
            @click="useSuggestedCause"
          >
            {{ t("alerts.incidents.resolve.use") }}
          </OButton>
          <p v-if="suggestedCause" class="text-text-secondary basis-full text-xs wrap-anywhere">
            {{ suggestedCause.text }}
          </p>
        </div>
        <RouterLink v-if="tuneTarget" v-slot="{ href }" :to="tuneTarget" custom>
          <OButton
            as="a"
            :href="href"
            target="_blank"
            rel="noopener"
            variant="outline"
            size="xs"
            icon-left="tune"
            class="self-start max-md:min-h-11"
          >
            {{ t("alerts.incidents.resolve.tune") }}
          </OButton>
        </RouterLink>
        <p
          v-if="impact === 'none' && noImpactCount !== undefined"
          class="text-text-secondary text-xs"
        >
          {{ t("alerts.incidents.resolve.noImpactHistory", noImpactCount) }}
        </p>
      </div>

      <OForm :id="formId" :form="form" class="flex flex-col gap-4">
        <div v-if="requiredFields.length" class="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
          <IncidentFieldInput
            v-for="field in requiredFields"
            :key="field.id"
            :name="`fields.${field.id}`"
            :field="field"
            :disabled="saving"
            required
          />
        </div>
        <OFormTextarea
          name="note"
          :label="t('alerts.incidents.resolve.note')"
          :placeholder="recoveryHeld ? t('alerts.incidents.resolve.heldNote') : undefined"
          :rows="phone ? 3 : 2"
          :disabled="saving"
          data-test="resolve-note"
          size="sm"
        />
      </OForm>
      <p v-if="consequence && !phone" class="text-text-secondary flex items-start gap-2 text-xs">
        <OIcon name="show-chart" size="xs" class="shrink-0" />
        {{ consequence }}
      </p>
      <p v-if="resolvesNotice && !phone" class="text-text-secondary flex items-start gap-2 text-xs">
        <OIcon name="public" size="xs" class="shrink-0" />
        {{ t("alerts.incidents.resolve.heldStatusPage") }}
      </p>
    </div>

    <template #footer>
      <div class="flex flex-col gap-3">
        <p v-if="consequence && phone" class="text-text-body text-compact flex items-start gap-2">
          <OIcon name="show-chart" size="xs" class="text-text-secondary shrink-0" />
          {{ consequence }}
        </p>
        <p
          v-if="resolvesNotice && phone"
          class="text-text-body text-compact flex items-start gap-2"
        >
          <OIcon name="public" size="xs" class="text-text-secondary shrink-0" />
          {{ t("alerts.incidents.resolve.heldStatusPage") }}
        </p>
        <p v-if="error" class="text-badge-error-soft-text text-compact" role="alert">
          {{ error }}
        </p>
        <div class="flex justify-end gap-2 max-md:flex-col max-md:gap-3">
          <OButton
            size="sm-action"
            variant="outline"
            class="max-md:min-h-11"
            data-test="resolve-cancel"
            :disabled="saving"
            @click="emit('update:open', false)"
          >
            {{ t("common.cancel") }}
          </OButton>
          <OButton
            data-test="resolve-submit"
            :form="formId"
            type="submit"
            size="sm-action"
            class="max-md:min-h-11"
            :icon-left="phone ? 'task-alt' : undefined"
            :loading="saving"
            :disabled="loadingFields || loadingDraft"
          >
            {{ t("alerts.incidents.resolve.submit") }}
          </OButton>
        </div>
      </div>
    </template>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId, useTemplateRef, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { DateTime } from "luxon";
import { RouterLink } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { incidentStatusPageQuery } from "@/services/incidentStatusPage.queries";
import { incidentRequestError } from "@/services/incidents";
import type {
  CustomerImpact,
  IncidentWithAlerts,
  RcaRunSummary,
  ResolutionCause,
  ResolveIncidentUpdate,
} from "@/services/incidents";
import {
  incidentFieldsQuery,
  incidentResolveDraftQuery,
  incidentTypesQuery,
  updateIncidentMutation,
} from "@/services/incidents.queries";
import type { IncidentFieldView } from "@/ts/interfaces/incidentFieldsSurface";
import { RESOLUTION_CAUSES } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentFieldError, missingResolveFields } from "@/utils/incidents/incidentCustomFields";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import { unfoldDuration } from "@/utils/incidents/incidentUnfold";
import IncidentFieldInput from "../fields/IncidentFieldInput.vue";
import { incidentFieldInputs, type FieldDrafts } from "../fields/IncidentFieldInput.schema";
import RespondAiBadge from "./RespondAiBadge.vue";
import { resolveIncidentSchema } from "./ResolveDialog.schema";
import {
  falseAlarmCause,
  incidentResolutionAlert,
  noImpactResolutionCount,
} from "./resolutionAlert";

const props = defineProps<{
  open: boolean;
  incident: IncidentWithAlerts;
  fieldView?: IncidentFieldView;
  timezone: string;
  soakUntil?: number;
  recoveryHeld?: boolean;
  now?: number;
  summary?: RcaRunSummary | null;
  phone?: boolean;
}>();
const emit = defineEmits<{
  "update:open": [open: boolean];
  resolved: [];
}>();

const { t } = useI18nTyped();
const formId = useId();
const windowId = useId();
const causeId = useId();
const impacts: CustomerImpact[] = ["confirmed", "none", "unknown"];
const windowParts = ["start", "end"] as const;
type WindowPart = (typeof windowParts)[number];
const minuteUs = 60_000_000;
const inputFormat = "yyyy-MM-dd'T'HH:mm";

const impact = ref<CustomerImpact>("unknown");
const cause = ref<ResolutionCause>();
const usedSuggestion = ref(false);
const fromRecoveryWindow = ref(false);
const windowInput = reactive({ start: "", end: "" });
const originalWindow = reactive<{ start?: number; end?: number }>({});
const editing = ref<WindowPart | null>(null);
const windowEditor = useTemplateRef<InstanceType<typeof OInput>[]>("windowEditor");
const error = ref("");
const mutation = useMutation(() => updateIncidentMutation(props.incident.org_id));
const saving = mutation.isPending;
const readDraft = computed(() => props.open && props.recoveryHeld === true);
const draft = useQuery(() => ({
  ...incidentResolveDraftQuery(props.incident.org_id, props.incident.id),
  enabled: readDraft.value,
  refetchOnMount: "always" as const,
  refetchOnWindowFocus: false,
}));
const loadingDraft = computed(() => readDraft.value && draft.isFetching.value);
const statusPage = useQuery(() => ({
  ...incidentStatusPageQuery(props.incident.org_id, props.incident.id),
  enabled: readDraft.value,
  refetchInterval: false as const,
}));
const resolvesNotice = computed(
  () =>
    readDraft.value &&
    statusPage.isSuccess.value &&
    !statusPage.data.value?.page_removed &&
    statusPage.data.value?.post?.state === "verifying",
);
const currentDraft = computed(() =>
  readDraft.value && !loadingDraft.value && draft.isSuccess.value ? draft.data.value : undefined,
);
const suggestedCause = computed(() => {
  const suggestion = currentDraft.value?.suggested_cause;
  return suggestion && RESOLUTION_CAUSES.includes(suggestion.class) ? suggestion : undefined;
});

const values = computed(() => props.incident.fields ?? props.fieldView?.fields);
const fieldsEnabled = computed(() => props.open && values.value !== undefined);
const fieldsQuery = useQuery(() => ({
  ...incidentFieldsQuery(props.incident.org_id),
  enabled: fieldsEnabled.value,
}));
const typesQuery = useQuery(() => ({
  ...incidentTypesQuery(props.incident.org_id),
  enabled: fieldsEnabled.value,
}));
const loadingFields = computed(
  () => fieldsEnabled.value && (fieldsQuery.isPending.value || typesQuery.isPending.value),
);
const requiredFields = computed(() => {
  if (
    !fieldsEnabled.value ||
    !fieldsQuery.isSuccess.value ||
    !typesQuery.isSuccess.value ||
    !fieldsQuery.data.value ||
    !typesQuery.data.value
  )
    return [];
  return missingResolveFields(fieldsQuery.data.value, typesQuery.data.value, {
    incident_type: props.incident.incident_type ?? props.fieldView?.incident_type,
    incident_type_id: props.incident.incident_type_id,
    fields: values.value,
  });
});
type ResolveFormValues = { note: string; fields: FieldDrafts };
const form = useOForm<ResolveFormValues>({
  schema: resolveIncidentSchema(t, () => requiredFields.value),
  defaultValues: { note: "", fields: {} },
  onSubmit: submit,
});
const drafts = form.useStore((state) => state.values.fields);
watch(drafts, () => setServerFieldErrors(form, {}));

const fromMicros = (at: number) => DateTime.fromMillis(at / 1_000, { zone: props.timezone });
const formatInput = (at?: number) => (at === undefined ? "" : fromMicros(at).toFormat(inputFormat));

function updateWindow(part: WindowPart, value: string) {
  windowInput[part] = value;
  fromRecoveryWindow.value = false;
}

async function editWindow(part: WindowPart) {
  editing.value = part;
  await nextTick();
  windowEditor.value?.[0]?.focus();
}

function setImpact(value: string | number | boolean) {
  const choice = impacts.find((item) => item === value);
  if (!choice) return;
  impact.value = choice;
  if (choice === "none") {
    windowInput.start = "";
    windowInput.end = "";
    editing.value = null;
  }
}

watch(
  [() => props.open, () => props.incident.id, () => props.incident.org_id],
  ([open]) => {
    if (!open) return;
    const incident = props.incident;
    originalWindow.start = incident.impact_start_at;
    originalWindow.end = incident.impact_end_at;
    windowInput.start = formatInput(originalWindow.start);
    windowInput.end = formatInput(originalWindow.end);
    setImpact(incident.customer_impact ?? "unknown");
    cause.value = incident.resolution_cause;
    usedSuggestion.value = false;
    fromRecoveryWindow.value = false;
    form.reset();
    editing.value = null;
    error.value = "";
  },
  { immediate: true },
);

watch(
  currentDraft,
  (value) => {
    const window = value?.impact_window;
    if (!window || impact.value === "none" || editing.value) return;
    if (windowParts.some((part) => windowInput[part] !== formatInput(originalWindow[part]))) return;
    originalWindow.start = window.start_us;
    originalWindow.end = window.end_us;
    windowInput.start = formatInput(window.start_us);
    windowInput.end = formatInput(window.end_us);
    fromRecoveryWindow.value = true;
  },
  { immediate: true },
);

watch(suggestedCause, (next, previous) => {
  if (
    !usedSuggestion.value ||
    (next?.run_id === previous?.run_id &&
      next?.revision === previous?.revision &&
      next?.class === previous?.class)
  )
    return;
  usedSuggestion.value = false;
  cause.value = props.incident.resolution_cause;
});

function timestamp(part: WindowPart): number | undefined {
  const value = windowInput[part];
  if (!value) return undefined;
  const original = originalWindow[part];
  if (value === formatInput(original)) return original;
  const date = DateTime.fromISO(value, { zone: props.timezone });
  return date.toFormat(inputFormat) === value ? date.toMillis() * 1_000 : NaN;
}

function zoneLabel(part: WindowPart) {
  const at = timestamp(part);
  const clock = fromMicros(at && Number.isFinite(at) ? at : Date.now() * 1_000);
  return incidentZoneLabel(clock, t) ?? undefined;
}

function timeLabel(part: WindowPart) {
  const at = timestamp(part);
  if (at === undefined || !Number.isFinite(at)) {
    return t(`alerts.incidents.resolve.windowEmpty.${part}`);
  }
  const date = fromMicros(at);
  const other = timestamp(part === "start" ? "end" : "start");
  const separateDates =
    other !== undefined && Number.isFinite(other) && !date.hasSame(fromMicros(other), "day");
  const format = separateDates ? "MMM d, HH:mm" : "HH:mm";
  return [date.toFormat(format), zoneLabel(part)].filter(Boolean).join(" ");
}

const duration = computed(() => {
  const start = timestamp("start");
  const end = timestamp("end");
  return start && end !== undefined && end >= start ? unfoldDuration(t, end - start) : "";
});

const aiCause = computed(() => {
  if (readDraft.value) return suggestedCause.value?.class;
  const summary = props.summary;
  if (summary?.state !== "completed") return undefined;
  const { cause_class, outcome } = summary.card;
  if (
    outcome !== "root_cause_identified" &&
    outcome !== "multiple_root_causes" &&
    outcome !== "contributing_factor"
  ) {
    return undefined;
  }
  return cause_class;
});
const aiLabel = computed(() => {
  if (suggestedCause.value)
    return t("alerts.incidents.resolve.autoResolveSuggestion", {
      band: t(`alerts.incidents.rcaRun.band.${suggestedCause.value.band}`),
    });
  const band = props.summary?.card.band;
  return band
    ? t("alerts.incidents.resolve.aiVerdictBand", {
        band: t(`alerts.incidents.rcaRun.band.${band}`),
      })
    : t("alerts.incidents.resolve.aiVerdict");
});

function pickCause(value: ResolutionCause) {
  cause.value = cause.value === value ? undefined : value;
  usedSuggestion.value = false;
}

function useSuggestedCause() {
  cause.value = aiCause.value;
  usedSuggestion.value = !!suggestedCause.value;
}

const tuneTarget = computed(() => {
  if (impact.value !== "none" || !falseAlarmCause(cause.value)) return undefined;
  return incidentResolutionAlert(props.incident)?.route;
});
const noImpactCount = computed(() => noImpactResolutionCount(props.incident));

const consequence = computed(() => {
  if (props.recoveryHeld) return t("alerts.incidents.resolve.heldConsequence");
  const end = props.soakUntil;
  const now = props.now ?? Date.now() * 1_000;
  if (end === undefined || end <= now) return "";
  return t("alerts.incidents.resolve.monitoring", {
    minutes: Math.ceil((end - now) / minuteUs),
    time: fromMicros(Math.ceil(end / minuteUs) * minuteUs).toFormat("HH:mm"),
  });
});

async function submit({ note, fields }: ResolveFormValues) {
  if (saving.value || loadingFields.value || loadingDraft.value) return;
  const id = props.incident.id;
  error.value = "";
  const updates: ResolveIncidentUpdate = {
    status: "resolved",
    customer_impact: impact.value,
  };
  if (cause.value) updates.resolution_cause = cause.value;
  if (usedSuggestion.value && cause.value === suggestedCause.value?.class)
    updates.from_suggestion = true;
  const trimmed = note.trim();
  if (trimmed) updates.resolution_note = trimmed;
  if (requiredFields.value.length)
    updates.fields = incidentFieldInputs(requiredFields.value, fields);
  if (impact.value === "none") {
    updates.impact_start_at = null;
    updates.impact_end_at = null;
  } else {
    const start = timestamp("start");
    const end = timestamp("end");
    if (
      (start === undefined && originalWindow.start !== undefined) ||
      (start !== undefined && (!Number.isFinite(start) || start <= 0)) ||
      (end !== undefined && (start === undefined || !Number.isFinite(end) || end < start))
    ) {
      error.value = t("alerts.incidents.resolve.invalidWindow");
      return;
    }
    if (start !== undefined && (start !== originalWindow.start || end !== originalWindow.end)) {
      updates.impact_start_at = start;
      updates.impact_end_at = end ?? null;
    }
  }
  try {
    await mutation.mutateAsync({ id, updates });
    emit("resolved");
    emit("update:open", false);
  } catch (failure) {
    const fieldError = incidentFieldError(failure);
    const field = requiredFields.value.find((item) => item.key === fieldError?.key);
    if (field && fieldError) {
      setServerFieldErrors(form, { [`fields.${field.id}`]: raw(fieldError.message) });
      return;
    }
    error.value = incidentRequestError(failure) ?? t("alerts.incidents.resolve.failed");
  }
}
</script>
