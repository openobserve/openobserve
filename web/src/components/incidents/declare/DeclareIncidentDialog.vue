<template>
  <ODialog
    open
    :persistent="submitting"
    size="sm"
    data-test="declare-dialog"
    :title="t('alerts.incidents.declare.title')"
    :form-id="formId"
    :primary-button-label="
      t(retryRequest ? 'alerts.incidents.declare.retry' : 'alerts.incidents.declare.title')
    "
    primary-button-data-test="declare-submit"
    :primary-button-disabled="pagingBlocked"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    @click:secondary="emit('close')"
    @update:open="!$event && emit('close')"
  >
    <OForm :id="formId" :form="form" class="flex flex-col gap-4">
      <OFormInput
        name="title"
        data-test="declare-title"
        :disabled="writeLocked"
        :label="t('alerts.incidents.declare.fieldTitle')"
        :input-attrs="{ maxlength: 256 }"
        size="sm"
        autofocus
      />

      <div class="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
        <div class="flex flex-col gap-1">
          <OToggleGroup
            :model-value="severity"
            :label="t('alerts.incidents.declare.severity')"
            label-position="top"
            data-test="declare-severity"
            :disabled="writeLocked"
            @update:model-value="setSeverity"
          >
            <OToggleGroupItem
              v-for="priority in priorities"
              :key="priority"
              :value="priority"
              :data-test="`declare-severity-${priority}`"
              size="sm"
            >
              {{ raw(priority) }}
            </OToggleGroupItem>
          </OToggleGroup>
          <p class="text-text-secondary text-xs">{{ t("alerts.incidents.declare.pageHint") }}</p>
        </div>
        <OFormInput
          name="service"
          data-test="declare-service"
          :disabled="writeLocked"
          :label="t('alerts.incidents.declare.service')"
          size="sm"
          @update:model-value="serviceEdited = true"
        >
          <template v-if="showDiscovery" #suffix>
            <span class="text-text-secondary text-xs">
              {{ t("alerts.incidents.declare.serviceDiscovery") }}
            </span>
          </template>
        </OFormInput>
      </div>

      <div class="flex flex-col items-start gap-1">
        <OInput
          v-if="editingImpact"
          :model-value="impactInput"
          @update:model-value="impactInput = String($event)"
          type="datetime-local"
          size="sm"
          width="sm"
          :label="t('alerts.incidents.declare.impactStart')"
          :suffix="zoneLabel"
          :error-message="impactError"
          data-test="declare-impact-start"
          :disabled="writeLocked"
        />
        <template v-else>
          <span class="text-text-body text-xs">{{
            t("alerts.incidents.declare.impactStart")
          }}</span>
          <OButton
            variant="outline"
            size="sm-action"
            icon-left="schedule"
            data-test="declare-impact-start"
            :disabled="writeLocked"
            @click="editImpact"
          >
            <span v-if="impactStart !== undefined" class="tabular-nums">
              {{ clock(impactStart) }} {{ zoneLabel }}
            </span>
            <span class="text-text-secondary text-xs">{{ onsetLabel }}</span>
          </OButton>
        </template>
      </div>

      <div v-if="showFields" class="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
        <OFormSelect
          name="typeId"
          :options="typeOptions"
          :label="t('alerts.incidents.fields.type')"
          :help-text="t('alerts.incidents.fields.typeHint')"
          :disabled="writeLocked"
          data-test="declare-type"
          size="sm"
        />
        <IncidentFieldInput
          v-for="field in requiredFields"
          :key="field.id"
          :name="`fields.${field.id}`"
          :field="field"
          :hint="
            regionPrefill?.id === field.id && fromQuery
              ? t('alerts.incidents.fields.fromQuery')
              : undefined
          "
          :disabled="writeLocked"
          required
        />
      </div>

      <OFormInput
        name="note"
        data-test="declare-note"
        :disabled="writeLocked"
        :label="t('alerts.incidents.declare.whatYouSee')"
        :placeholder="t('alerts.incidents.declare.oneLine')"
        :input-attrs="{ maxlength: 1000 }"
        size="sm"
      />

      <OSelect
        v-if="captures.length > 1"
        :model-value="queryIndex"
        :options="captureOptions(captures, t)"
        :label="t('alerts.incidents.declare.attachedQuery')"
        data-test="declare-query-choice"
        :disabled="writeLocked"
        @update:model-value="chooseQuery"
      />
      <div
        v-if="capture"
        class="border-border-subtle rounded-default text-text-body text-compact flex items-center gap-2 border p-2"
        data-test="declare-attached-query"
      >
        <OIcon name="search" size="sm" class="shrink-0" />
        <i18n-t
          tag="span"
          scope="global"
          :keypath="
            capture.rows === undefined
              ? 'alerts.incidents.declare.queryWindow'
              : 'alerts.incidents.declare.queryRows'
          "
          :plural="capture.rows"
          class="min-w-0 flex-1 wrap-anywhere tabular-nums"
        >
          <template #kind>{{ t(`alerts.incidents.declare.kind.${capture.source.kind}`) }}</template>
          <template #subject>
            <strong class="text-text-heading font-semibold">{{ capture.source.title }}</strong>
          </template>
          <template #from>{{ clock(capture.source.target.start_us) }}</template>
          <template #to>{{ clock(capture.source.target.end_us) }}</template>
          <template #count>{{ capture.rows === undefined ? undefined : n(capture.rows) }}</template>
        </i18n-t>
        <span class="text-text-secondary flex shrink-0 items-center gap-1 text-xs">
          <OIcon name="attach-file" size="xs" />
          {{ t("alerts.incidents.declare.attached") }}
        </span>
      </div>

      <div
        class="text-text-body text-compact flex min-h-10 flex-col justify-center gap-1"
        aria-live="polite"
        data-test="declare-consequence"
      >
        <div v-if="previewQuery.isFetching.value" class="flex items-center gap-2">
          <OSpinner size="sm" />
          {{ t("alerts.incidents.declare.checkingRouting") }}
        </div>
        <div v-else-if="previewQuery.isError.value" class="flex flex-wrap items-center gap-2">
          {{ previewAccessError ?? t("alerts.incidents.declare.routingFailed") }}
          <OButton size="sm" variant="ghost" data-test="declare-retry" @click="refreshPreview">
            {{ t("alerts.incidents.declare.retry") }}
          </OButton>
        </div>
        <template v-else>
          <div class="flex items-center gap-2">
            <OIcon name="notifications-active" size="sm" class="shrink-0" />
            <i18n-t
              v-if="routedTeam"
              tag="span"
              scope="global"
              :keypath="
                responders
                  ? 'alerts.incidents.declare.pagesResponders'
                  : 'alerts.incidents.declare.pagesTeam'
              "
            >
              <template #team
                ><strong class="font-semibold">{{ routedTeam }}</strong></template
              >
              <template #responders
                ><strong class="font-semibold">{{ responders }}</strong></template
              >
            </i18n-t>
            <span v-else>{{ consequence }}</span>
          </div>
          <div v-if="pages && capture" class="text-text-secondary flex items-center gap-2 text-xs">
            <AssistantSpark :size="16" muted />
            {{ t("alerts.incidents.declare.analysis") }}
          </div>
        </template>
      </div>

      <OSelect
        v-if="needsTeam"
        :model-value="selectedTeam?.team_id ?? ''"
        :options="teamOptions"
        :label="t('alerts.incidents.declare.pageTeam')"
        :error="!!teamErrorMessage"
        :error-message="teamErrorMessage"
        :required="true"
        data-test="declare-team"
        :disabled="writeLocked || !pageableTeams"
        @update:model-value="setTeam"
      />

      <OCheckbox
        v-if="pages && preview?.oncall_enabled && preview?.downtime"
        :model-value="pageAnyway"
        @update:model-value="pageAnyway = $event === true"
        :label="
          t('alerts.incidents.declare.downtime', {
            service: service.trim() || t('alerts.incidents.declare.thisService'),
            name: preview.downtime.name,
            time: clock(preview.downtime.ends_at),
          })
        "
        data-test="declare-page-anyway"
        :disabled="writeLocked"
      />

      <div v-if="preview?.candidate" data-test="declare-candidate" class="text-compact">
        <span class="text-text-body">{{ candidateMessage }}</span>
        <OButton
          v-if="capture"
          size="sm"
          variant="ghost"
          :disabled="writeLocked"
          data-test="declare-add-instead"
          @click="addInstead"
        >
          {{ t("alerts.incidents.declare.addInstead") }}
        </OButton>
      </div>
      <p v-if="errorMessage" class="text-badge-error-soft-text text-compact" role="alert">
        {{ errorMessage }}
      </p>
      <p v-if="retryRequest" class="text-text-secondary text-compact">
        {{ t("alerts.incidents.declare.retryOriginal") }}
      </p>
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import { cloneDeep } from "lodash-es";
import { DateTime } from "luxon";
import { computed, ref, shallowRef, useId, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { DeclareRequest, Incident } from "@/services/incidents";
import {
  declareIncidentMutation,
  declarePageableTeamsQuery,
  declarePreviewQuery,
  incidentFieldsQuery,
  incidentTypesQuery,
} from "@/services/incidents.queries";
import type { FieldDef } from "@/ts/interfaces/incidentFieldsSurface";
import { servicesListQuery } from "@/services/service_streams.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";
import { incidentFieldError, requiredIncidentFields } from "@/utils/incidents/incidentCustomFields";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { getUUID } from "@/utils/uuid";
import IncidentFieldInput from "../fields/IncidentFieldInput.vue";
import { incidentFieldInputs, type FieldDrafts } from "../fields/IncidentFieldInput.schema";
import { declareIncidentSchema } from "./DeclareIncidentDialog.schema";
import { lastDeclareCandidate } from "./declareActionState";
import {
  captureOptions,
  declareAccessError,
  incidentTime,
  incidentWriteError,
} from "./declarePresentation";

const props = defineProps<{ org: string; captures: IncidentCapture[] }>();
const emit = defineEmits<{
  close: [];
  "add-instead": [id: string, displayId: string, capture: IncidentCapture];
}>();

const { t, n } = useI18nTyped();
const router = useRouter();
const route = useRoute();
const store = useStore();
const timezone = computed<string>(() => store.state.timezone || "UTC");
const formId = useId();
const idempotencyKey = getUUID();
const priorities = ["P1", "P2", "P3", "P4"] as const;
const severity = ref<Incident["severity"]>("P2");
const pages = computed(() => severity.value === "P1" || severity.value === "P2");
const queryIndex = ref(0);
const capture = computed(() => props.captures[queryIndex.value]);
const teamId = ref("");
const pageAnyway = ref(false);
const teamError = ref(false);
const forceTeam = ref(false);
const editingImpact = ref(false);
const impactInput = ref("");
const impactError = ref<I18nText>();
const errorMessage = ref<I18nText>();
const retryRequest = shallowRef<DeclareRequest>();
const serviceEdited = ref(false);
type DeclareFormValues = {
  title: string;
  service: string;
  note: string;
  typeId: string;
  fields: FieldDrafts;
};
const fieldsQuery = useQuery(() => incidentFieldsQuery(props.org));
const typesQuery = useQuery(() => incidentTypesQuery(props.org));
const types = computed(() => typesQuery.data.value?.filter((type) => type.archived_at == null));
const defaultType = computed(() => types.value?.find((type) => type.is_default));
const showFields = computed(
  () =>
    !fieldsQuery.isError.value &&
    !typesQuery.isError.value &&
    !!fieldsQuery.data.value &&
    !!defaultType.value,
);
const form = useOForm<DeclareFormValues>({
  schema: declareIncidentSchema(t, requiredFieldsForType),
  defaultValues: {
    title: defaultTitle(),
    service: capture.value?.service ?? "",
    note: "",
    typeId: defaultType.value?.id ?? "",
    fields: {},
  },
  onSubmit: submit,
});
const service = form.useStore((state) => state.values.service);
const submitting = form.useStore((state) => state.isSubmitting);
const selectedTypeId = form.useStore((state) => state.values.typeId);
const drafts = form.useStore((state) => state.values.fields);
const typeOptions = computed(
  () => types.value?.map((type) => ({ value: type.id, label: raw(type.name) })) ?? [],
);
function typeForId(id: string) {
  return types.value?.find((type) => type.id === id) ?? defaultType.value;
}
function requiredFieldsForType(id: string): FieldDef[] {
  return showFields.value
    ? requiredIncidentFields(fieldsQuery.data.value ?? [], typeForId(id), "declare")
    : [];
}
const requiredFields = computed(() => requiredFieldsForType(selectedTypeId.value));
const regionPrefill = computed(() => {
  const region = capture.value?.region;
  const field = requiredFields.value.find(
    (field) => field.key === "region" || field.key === "affected_region",
  );
  if (!field || !region) return undefined;
  const option = field.options.find(
    (item) => !item.archived && (item.id === region || item.label === region),
  );
  if (field.kind === "text") return { id: field.id, value: region };
  if (!option) return undefined;
  if (field.kind === "single_select") return { id: field.id, value: option.id };
  if (field.kind === "multi_select") return { id: field.id, value: [option.id] };
  return undefined;
});
const prefilledRegion = shallowRef<NonNullable<typeof regionPrefill.value>>();
const fromQuery = computed(() => {
  const prefill = regionPrefill.value;
  return !!prefill && String(drafts.value[prefill.id]) === String(prefill.value);
});
watch(
  [types, selectedTypeId],
  () => {
    if (!types.value?.some((type) => type.id === selectedTypeId.value) && defaultType.value) {
      form.setFieldValue("typeId", defaultType.value.id);
    }
  },
  { immediate: true },
);
watch(
  regionPrefill,
  (prefill) => {
    const previous = prefilledRegion.value;
    if (previous && drafts.value[previous.id] === previous.value) {
      form.setFieldValue(`fields.${previous.id}`, null);
    }
    if (prefill && drafts.value[prefill.id] == null) {
      form.setFieldValue(`fields.${prefill.id}`, prefill.value);
      prefilledRegion.value = prefill;
    } else {
      prefilledRegion.value = undefined;
    }
  },
  { immediate: true },
);
watch([selectedTypeId, drafts], () => setServerFieldErrors(form, {}));
const streamForDiscovery = computed(() => {
  const target = capture.value?.source.target;
  return target?.streams.length === 1 && capture.value?.allowServiceDiscovery
    ? target.streams[0]
    : undefined;
});
const discovery = useQuery(() => ({
  ...servicesListQuery(props.org),
  enabled: !!streamForDiscovery.value,
}));
const discoveredService = computed(() => {
  const stream = streamForDiscovery.value;
  const signal = capture.value?.source.target.signal;
  if (!stream || !signal) return;
  const names = new Set<string>();
  for (const row of discovery.data.value ?? []) {
    const streams: unknown = row[`${signal}_streams`];
    const name: unknown = row.service_name;
    if (
      row.named_after_stream !== true &&
      typeof name === "string" &&
      name &&
      Array.isArray(streams) &&
      streams.includes(stream)
    ) {
      names.add(name);
    }
  }
  return names.size === 1 ? names.values().next().value : undefined;
});
const showDiscovery = computed(
  () =>
    !!discoveredService.value && !serviceEdited.value && discoveredService.value === service.value,
);
const inferredService = computed(() => capture.value?.service ?? discoveredService.value ?? "");
const writeLocked = computed(() => submitting.value || !!retryRequest.value);
watch(
  inferredService,
  (name) => {
    if (!serviceEdited.value && !writeLocked.value) form.setFieldValue("service", name);
  },
  { immediate: true },
);

function defaultTitle() {
  const entry = capture.value;
  const subject = entry?.source.target.streams[0] || entry?.service;
  if (entry?.defaultTitle) return entry.defaultTitle;
  if (!subject) return "";
  return t(
    entry?.source.kind === "traces"
      ? "alerts.incidents.declare.latencyTitle"
      : "alerts.incidents.declare.errorTitle",
    { subject },
  );
}

function body(values: DeclareFormValues): DeclareRequest {
  const entry = capture.value;
  const time = editingImpact.value
    ? DateTime.fromISO(impactInput.value, { zone: timezone.value })
    : undefined;
  return {
    title: values.title.trim() || t("alerts.incidents.declare.newIncident"),
    severity: severity.value,
    service: (serviceEdited.value ? values.service : inferredService.value).trim() || undefined,
    env: entry?.env,
    region: entry?.region,
    note: values.note.trim() || undefined,
    source: entry?.source,
    impact_start_at: time?.isValid ? time.toMillis() * 1000 : undefined,
    page_team_id: pages.value ? teamId.value || undefined : undefined,
    page_through_downtime: pages.value && pageAnyway.value,
  };
}

const previewBody = computed(() => body({ ...form.state.values, service: service.value }));
const previewQuery = useQuery(() => declarePreviewQuery(props.org, previewBody.value));
const preview = computed(() =>
  previewQuery.isSuccess.value && !previewQuery.isFetching.value
    ? previewQuery.data.value
    : undefined,
);
const previewAccessError = computed(() => declareAccessError(previewQuery.error.value, t));
const needsTeam = computed(
  () =>
    pages.value &&
    (!!teamId.value ||
      forceTeam.value ||
      Boolean(preview.value?.oncall_enabled && preview.value.routing.no_route)),
);
const teams = useQuery(() => ({
  ...declarePageableTeamsQuery(props.org),
  enabled: needsTeam.value,
}));
const pageableTeams = computed(() =>
  teams.isSuccess.value && !teams.isFetching.value ? teams.data.value : undefined,
);
const selectedTeam = computed(() =>
  pageableTeams.value?.find((team) => team.team_id === teamId.value),
);
const teamOptions = computed(
  () =>
    pageableTeams.value?.map((team) => ({ value: team.team_id, label: raw(team.team_name) })) ?? [],
);
const pagingBlocked = computed(
  () =>
    !retryRequest.value &&
    (Boolean(previewAccessError.value) ||
      (pages.value && !preview.value) ||
      (!fieldsQuery.isError.value &&
        !typesQuery.isError.value &&
        (fieldsQuery.isPending.value || typesQuery.isPending.value)) ||
      (needsTeam.value && !pageableTeams.value)),
);
const teamErrorMessage = computed(() => {
  if (teams.isError.value) {
    return (
      declareAccessError(teams.error.value, t) ?? t("alerts.incidents.declare.teamsUnavailable")
    );
  }
  return teamError.value ? t("alerts.incidents.declare.noTeam") : undefined;
});
const candidateId = computed(() => preview.value?.candidate?.incident_id ?? "");
const displayCandidate = computed(() =>
  incidentDisplayId({ id: candidateId.value, number: preview.value?.candidate?.number }),
);
const candidateMessage = computed(() => {
  const candidate = preview.value?.candidate;
  const subject = service.value.trim() || capture.value?.source.title;
  return t(
    candidate?.scope_match === "possible" || !subject
      ? "alerts.incidents.declare.possibleCandidate"
      : "alerts.incidents.declare.exactCandidate",
    { service: subject, incident: displayCandidate.value },
  );
});
const impactStart = computed(
  () =>
    preview.value?.onset?.at ??
    capture.value?.source.origin.selection_start_us ??
    capture.value?.source.target.start_us,
);
const zoneLabel = computed(
  () =>
    incidentZoneLabel(incidentTime(impactStart.value ?? Date.now() * 1000, timezone.value), t) ??
    timezone.value,
);
const onsetLabel = computed(() => {
  if (preview.value?.onset?.method === "detected")
    return t("alerts.incidents.declare.detectedEdit");
  if (
    preview.value?.onset?.method === "selection" ||
    capture.value?.source.origin.selection_start_us
  ) {
    return t("alerts.incidents.declare.selectionEdit");
  }
  return t(
    impactStart.value === undefined
      ? "alerts.incidents.declare.setTime"
      : "alerts.incidents.declare.windowEdit",
  );
});
const { nameOf } = useOrgUserNames(() => !!preview.value?.routing.responders.length);
const routingTeamId = computed(() =>
  needsTeam.value ? selectedTeam.value?.team_id : preview.value?.routing.team,
);
const muted = computed(() => !!preview.value?.downtime && !pageAnyway.value);
const showRoutedTeam = computed(
  () => pages.value && preview.value?.oncall_enabled && !muted.value && !!routingTeamId.value,
);
const routedTeams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled: !!showRoutedTeam.value && !needsTeam.value,
}));
const routedTeam = computed(() => {
  if (!showRoutedTeam.value) return;
  if (needsTeam.value) {
    return selectedTeam.value?.team_name;
  }
  return routedTeams.data.value?.find((team) => team.id === routingTeamId.value)?.name;
});
const responders = computed(() =>
  (preview.value?.routing.responders ?? [])
    .filter((responder) => responder.would_a_page_land)
    .map((responder) => nameOf(responder.user_email))
    .join(", "),
);
const consequence = computed(() => {
  if (!pages.value) return t("alerts.incidents.declare.noPage");
  if (!preview.value) return t("alerts.incidents.declare.checkingRouting");
  if (!preview.value.oncall_enabled) return t("alerts.incidents.declare.onCallOff");
  if (muted.value) return t("alerts.incidents.declare.muted");
  return t(
    routingTeamId.value
      ? "alerts.incidents.declare.pagesAssigned"
      : "alerts.incidents.declare.pickTeam",
  );
});

const mutation = useMutation(() => declareIncidentMutation(props.org));

watch(
  pageableTeams,
  (choices) => {
    if (choices && teamId.value && !selectedTeam.value) {
      forceTeam.value = true;
      teamId.value = "";
      teamError.value = true;
    }
  },
  { flush: "sync" },
);
watch(
  [service, severity, queryIndex],
  () => {
    teamId.value = "";
    teamError.value = false;
    forceTeam.value = false;
    pageAnyway.value = false;
    lastDeclareCandidate.value = undefined;
  },
  { flush: "sync" },
);
watch(
  preview,
  (data) => {
    if (data?.candidate && capture.value) {
      lastDeclareCandidate.value = {
        org: props.org,
        path: route.path,
        capture: capture.value,
        candidate: data.candidate,
      };
    }
  },
  { immediate: true },
);
watch(impactInput, () => {
  impactError.value = undefined;
});

function clock(us: number) {
  return incidentTime(us, timezone.value).toFormat("HH:mm");
}

function setSeverity(value: unknown) {
  const selected = priorities.find((priority) => priority === value);
  if (selected) severity.value = selected;
}

function chooseQuery(value: unknown) {
  if (typeof value !== "number" || value === queryIndex.value || !props.captures[value]) return;
  const previousTitle = defaultTitle();
  queryIndex.value = value;
  if (form.state.values.title === previousTitle) form.setFieldValue("title", defaultTitle());
}

function setTeam(value: unknown) {
  teamId.value = pageableTeams.value?.find((team) => team.team_id === value)?.team_id ?? "";
  teamError.value = false;
}

function editImpact() {
  impactInput.value =
    impactStart.value === undefined
      ? ""
      : incidentTime(impactStart.value, timezone.value).toFormat("yyyy-MM-dd'T'HH:mm");
  editingImpact.value = true;
}

function refreshPreview() {
  void previewQuery.refetch();
}

function addInstead() {
  if (!writeLocked.value && candidateId.value && capture.value) {
    emit("add-instead", candidateId.value, displayCandidate.value, capture.value);
  }
}

async function submit(values: DeclareFormValues) {
  let request = retryRequest.value;
  if (!request) {
    if (pagingBlocked.value) return;
    if (needsTeam.value && !selectedTeam.value) {
      teamError.value = true;
      return;
    }
    request = cloneDeep(body(values));
    if (editingImpact.value && impactInput.value && request.impact_start_at === undefined) {
      impactError.value = t("alerts.incidents.declare.invalidTime");
      return;
    }
    request.impact_start_at ??= impactStart.value;
    const type = typeForId(values.typeId);
    if (showFields.value && type) {
      request.type_id = type.id;
      request.fields = incidentFieldInputs(requiredFieldsForType(type.id), values.fields);
    }
  }
  errorMessage.value = undefined;
  const origin = route.path;
  try {
    const { data: result } = await mutation.mutateAsync({ ...request, requestKey: idempotencyKey });
    const destination = {
      name: "incidentDetail",
      params: { id: result.incident_id },
      query: { org_identifier: props.org, view: "respond", context: result.context_id },
    };
    emit("close");
    if (result.created && route.path === origin) void router.push(destination);
    const incident = incidentDisplayId({ id: result.incident_id, number: result.number });
    toast({
      variant: "success",
      message: t(
        result.created ? "alerts.incidents.declare.created" : "alerts.incidents.declare.added",
        { incident },
      ),
      action: {
        label: t("alerts.incidents.declare.openIncident"),
        handler: () => void router.push(destination),
      },
    });
  } catch (error) {
    const fieldError = incidentFieldError(error);
    const field = requiredFields.value.find((item) => item.key === fieldError?.key);
    if (field && fieldError) {
      setServerFieldErrors(form, { [`fields.${field.id}`]: raw(fieldError.message) });
      return;
    }
    if (
      isAxiosError<{ message?: string }>(error) &&
      error.response?.status === 422 &&
      error.response.data?.message === "No team to page"
    ) {
      retryRequest.value = undefined;
      forceTeam.value = true;
      teamError.value = true;
      return;
    }
    const status = isAxiosError(error) ? error.response?.status : undefined;
    if (!status || status === 408 || status >= 500) retryRequest.value = request;
    errorMessage.value = declareAccessError(error, t) ?? incidentWriteError(error, t);
  }
}
</script>
