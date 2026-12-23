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
  <ODialog
    :open="open"
    size="md"
    :title="t('alerts.incidents.new.title')"
    :form-id="FORM_ID"
    :primary-button-label="t('common.create')"
    :secondary-button-label="t('common.cancel')"
    :primary-button-disabled="placesLoading"
    :persistent="saving"
    :show-close="!saving"
    data-test="incident-new-incident-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OFormInput
        name="title"
        :label="t('alerts.incidents.new.titleLabel')"
        required
        data-test="incident-new-incident-title"
      />
      <OFormSelect
        name="severity"
        :label="t('alerts.incidents.new.severityLabel')"
        :options="severityOptions"
        :searchable="false"
        required
        data-test="incident-new-incident-severity"
      />
      <OFormSelect
        name="service"
        :label="t('alerts.incidents.new.serviceLabel')"
        :placeholder="t('alerts.incidents.new.servicePlaceholder')"
        :options="serviceOptions"
        searchable
        creatable
        :search-debounce="SEARCH_DEBOUNCE_MS"
        required
        data-test="incident-new-incident-service"
        @search="serviceSearch = $event"
        @create="onCreateService"
      />
      <OFormSelect
        name="where_key"
        :label="t('alerts.incidents.new.placeLabel')"
        :placeholder="t('alerts.incidents.new.placePlaceholder')"
        :options="placeOptions"
        searchable
        creatable
        required
        data-test="incident-new-incident-place"
        @update:model-value="onPickPlace"
        @create="onCreatePlace"
      >
        <template #tooltip>
          <OTooltip :content="t('alerts.incidents.new.aboutPlaceHint')" />
        </template>
      </OFormSelect>
      <OFormTextarea
        name="summary"
        :label="t('alerts.incidents.new.summaryLabel')"
        :rows="3"
        data-test="incident-new-incident-summary"
      />
      <OFormInput
        name="link"
        :label="t('alerts.incidents.new.linkLabel')"
        data-test="incident-new-incident-link"
      />
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import { raw, useI18nTyped } from "@/types/i18n";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query/useOrgId";
import { createIncidentMutation } from "@/services/incidents.queries";
import { servicesQuery } from "@/services/service_versions.queries";
import productAnalytics from "@/services/product_analytics";
import { versionPlaces } from "@/utils/serviceVersionsCopy";
import {
  INCIDENT_SEVERITIES,
  makeNewIncidentSchema,
  newIncidentDefaults,
  type NewIncidentForm,
} from "./NewIncidentDialog.schema";

const FORM_ID = "new-incident-form";
const SEARCH_DEBOUNCE_MS = 300;
const SERVICE_LIMIT = 50;
const PLACE_LIMIT = 100;

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  "update:open": [open: boolean];
  created: [incidentId: string];
}>();

const { t } = useI18nTyped();
const store = useStore();
const org = useOrgId();
const user = computed(() => String(store.state.userInfo?.email || ""));

// An explicit limit keeps servicesQuery to one page instead of paging the whole catalog.
const serviceSearch = ref("");
const suggestions = useQuery(
  computed(() => ({
    ...servicesQuery(org.value, user.value, {
      q: serviceSearch.value.trim() || undefined,
      limit: SERVICE_LIMIT,
    }),
    enabled: props.open,
  })),
);
const write = useMutation(() => createIncidentMutation(org.value));
const saving = computed(() => write.isPending.value);

const form = useOForm<NewIncidentForm>({
  defaultValues: newIncidentDefaults(),
  schema: makeNewIncidentSchema(t),
  onSubmit,
});
const service = form.useStore((state) => state.values.service);
const place = form.useStore((state) => state.values.where_key);

const catalog = useQuery(
  computed(() => ({
    ...servicesQuery(org.value, user.value, { service: service.value.trim(), limit: PLACE_LIMIT }),
    enabled: props.open && Boolean(service.value.trim()),
  })),
);
const rows = computed(() => catalog.data.value?.services ?? []);
const knownPlaces = computed(() =>
  versionPlaces(
    rows.value.filter((row) => row.service === service.value.trim()),
    t,
  ),
);
// A submit before the places load would send the default place, not the service's only one.
const placesLoading = computed(() => catalog.isLoading.value);

const severityOptions = [
  { label: t("alerts.incidents.severityCritical"), value: INCIDENT_SEVERITIES[0] },
  { label: t("alerts.incidents.severityHigh"), value: INCIDENT_SEVERITIES[1] },
  { label: t("alerts.incidents.severityMedium"), value: INCIDENT_SEVERITIES[2] },
  { label: t("alerts.incidents.severityLow"), value: INCIDENT_SEVERITIES[3] },
];

const serviceOptions = computed(() => {
  const names = new Set((suggestions.data.value?.services ?? []).map((row) => row.service));
  if (service.value) names.add(service.value);
  return [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ label: raw(name), value: name }));
});

const placeOptions = computed(() => {
  const options = knownPlaces.value.map((entry) => ({ label: raw(entry.label), value: entry.key }));
  if (place.value && !options.some((option) => option.value === place.value))
    options.push({ label: raw(place.value), value: place.value });
  return options;
});

// Picking a service resets the place: its only known place, else the default.
// A catalog refresh never overwrites a place the user chose or typed.
let placeChosen = false;
watch([service, rows], ([name], [previousName]) => {
  if (name === previousName && placeChosen) return;
  placeChosen = false;
  const places = knownPlaces.value;
  form.setFieldValue("where_key", name && places.length === 1 ? places[0].key : "default");
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    form.reset();
    placeChosen = false;
    serviceSearch.value = "";
  },
);

function onCreateService(typed: string) {
  form.setFieldValue("service", typed.trim());
}

function onPickPlace() {
  placeChosen = true;
}

function onCreatePlace(typed: string) {
  placeChosen = true;
  form.setFieldValue("where_key", typed.trim());
}

async function onSubmit(value: NewIncidentForm) {
  const severity = value.severity;
  try {
    const result = await write.mutateAsync({
      title: value.title.trim(),
      severity,
      service: value.service.trim(),
      where_key: value.where_key.trim(),
      env: "",
      version: "",
      baseline_version: "",
      verdict_key: "",
      summary: value.summary.trim(),
      link: value.link.trim(),
    });
    toast({
      variant: result.created ? "success" : "info",
      message: t(result.created ? "alerts.incidents.new.created" : "alerts.incidents.new.joined"),
    });
    productAnalytics.track("incident_created", { severity, joined: !result.created });
    emit("update:open", false);
    emit("created", result.incident_id);
  } catch (err) {
    const message = isAxiosError<{ message?: string }>(err) ? err.response?.data?.message : "";
    toast({
      variant: "error",
      message: raw(message) || t("alerts.incidents.new.createFailed"),
    });
  }
}
</script>
