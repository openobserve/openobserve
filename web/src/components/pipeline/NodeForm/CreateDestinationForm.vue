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
  <div class="create-destination-form" :class="fill && 'flex min-h-0 flex-1 flex-col'">
    <OForm
      :form="form"
      class="pipeline-add-remote-destination-form w-full"
      :class="fill && 'flex min-h-0 flex-1 flex-col'"
      v-slot="{ isSubmitting }"
    >
      <div :class="fill && 'min-h-0 flex-1 overflow-auto px-4 pt-3'">
        <div class="w-full max-w-5xl">
          <!-- When the type is forced (step 1 skipped), the stepper is effectively a
             single step, so hide its header — the progress bar would just be noise. -->
          <OStepper v-model="step" ref="stepper" animated :hide-header="!!forcedType">
            <!-- Step 1: Choose Destination Type. When the type is forced, it stays in
               the header as a done step but is NOT navigable — there's no going back. -->
            <OStep
              :name="1"
              :title="t('alert_destinations.chooseTypeTitle')"
              icon="edit"
              :done="step > 1"
              :navigable="forcedType ? false : step > 1"
            >
              <OFormSection
                variant="plain"
                required
                :title="t('alert_destinations.selectDestinationType')"
              >
                <div
                  class="grid grid-cols-[repeat(auto-fill,minmax(8.75rem,1fr))] gap-3"
                  role="radiogroup"
                  aria-required="true"
                  :aria-label="t('alert_destinations.selectDestinationType')"
                >
                  <div
                    v-for="(destType, index) in destinationTypes"
                    :key="destType.value"
                    :data-test="`destination-type-card-${destType.value}`"
                    role="radio"
                    :aria-checked="destinationType === destType.value"
                    :tabindex="index === typeCardTabStop ? 0 : -1"
                    class="focus-visible:ring-focus-ring-accent destination-type-card group rounded-default hover:border-card-glass-border hover:shadow-status-info-text/15 relative flex min-h-30 cursor-pointer flex-col items-center justify-center border-2 px-3 py-5 outline-none [transition:all_0.3s_ease] hover:-translate-y-0.5 hover:shadow-md focus-visible:ring-2"
                    :class="
                      destinationType === destType.value
                        ? 'selected border-card-glass-border bg-status-info-bg shadow-status-info-text/20 shadow-lg'
                        : 'border-border-default bg-surface-base'
                    "
                    @click="form.setFieldValue('destination_type', destType.value)"
                    @keydown="onTypeCardKeydown($event, index)"
                  >
                    <img
                      v-if="destType.image"
                      :src="destType.image"
                      :alt="destType.label"
                      class="mb-2 h-12 w-12 object-contain [transition:all_0.3s_ease]"
                    />
                    <OIcon
                      v-else
                      :name="destType.icon"
                      size="lg"
                      class="card-icon text-text-secondary group-[.selected]:text-card-glass-border mb-2 [transition:color_0.3s_ease]"
                    />
                    <div
                      class="card-label text-compact text-text-body group-[.selected]:text-text-body mt-1 text-center leading-[1.3] font-medium"
                    >
                      {{ destType.label }}
                    </div>
                    <div
                      v-if="destinationType === destType.value"
                      class="bg-status-positive text-text-inverse absolute top-1.5 right-1.5 z-1 flex h-5 w-5 items-center justify-center overflow-hidden rounded-full"
                    >
                      <!-- eslint-disable-next-line vue/max-attributes-per-line -->
                      <OIcon name="check" size="xs" />
                    </div>
                  </div>
                </div>
              </OFormSection>
            </OStep>

            <!-- Step 2: Connection Details -->
            <OStep
              :name="2"
              :title="t('alert_destinations.connectionStepTitle')"
              icon="compare-arrows"
              :done="step > 2"
              :navigable="step > 2"
            >
              <OFormSection variant="plain" :title="t('alert_destinations.connectionDetailsTitle')">
                <div class="flex flex-col gap-4">
                  <!-- Name is the destination's identifier — it can't be changed once
                 created, so lock it in edit mode. -->
                  <OFormInput
                    data-test="add-destination-name-input"
                    name="name"
                    :label="t('alerts.name')"
                    required
                    :readonly="isEditMode"
                    :disabled="isEditMode"
                    tabindex="0"
                  />

                  <OFormInput
                    data-test="add-destination-url-input"
                    name="url"
                    :label="t('alert_destinations.url')"
                    required
                    :help-text="t('alert_destinations.urlHelpText')"
                    tabindex="0"
                  />

                  <!-- OpenObserve Organization and Stream fields -->
                  <div v-if="destinationType === 'openobserve'" class="flex gap-4">
                    <div class="w-1/2">
                      <OFormInput
                        data-test="add-destination-openobserve-org-input"
                        name="org"
                        :label="t('alert_destinations.organizationLabel')"
                        required
                        :placeholder="t('alert_destinations.defaultPlaceholder')"
                        :help-text="t('alert_destinations.organizationHelpText')"
                        tabindex="0"
                      />
                    </div>
                    <div class="w-1/2">
                      <OFormInput
                        data-test="add-destination-openobserve-stream-input"
                        name="stream"
                        :label="t('alert_destinations.streamNameLabel')"
                        required
                        :placeholder="t('alert_destinations.defaultPlaceholder')"
                        :help-text="t('alert_destinations.streamHelpText')"
                        tabindex="0"
                      />
                    </div>
                  </div>

                  <OFormInput
                    data-test="add-destination-url-endpoint-input"
                    name="url_endpoint"
                    :label="t('alert_destinations.endpointPathLabel')"
                    :required="destinationType !== 'custom'"
                    :disabled="destinationType !== 'custom'"
                    :help-text="t('alert_destinations.endpointPathHelpText')"
                    tabindex="0"
                  />
                  <!-- Method field - only shown for Custom destination type -->
                  <OFormSelect
                    v-if="destinationType === 'custom'"
                    data-test="add-destination-method-select"
                    name="method"
                    :label="t('alert_destinations.method')"
                    required
                    :options="apiMethods"
                    tabindex="0"
                  />

                  <!-- Output Format field - disabled for all except Custom -->
                  <OFormSelect
                    data-test="add-destination-output-format-select"
                    name="output_format"
                    :label="t('alert_destinations.output_format')"
                    required
                    :options="outputFormats"
                    labelKey="label"
                    valueKey="value"
                    :disabled="destinationType !== 'custom'"
                    tabindex="0"
                  />

                  <!-- ESBulk Index Name field - only shown when output format is esbulk -->
                  <OFormInput
                    v-if="outputFormat === 'esbulk'"
                    data-test="add-destination-esbulk-index-input"
                    name="esbulk_index"
                    :label="t('alert_destinations.esBulkIndexNameLabel')"
                    required
                    :placeholder="t('alert_destinations.esBulkIndexNamePlaceholder')"
                    :help-text="t('alert_destinations.esBulkIndexHelpText')"
                    tabindex="0"
                  />

                  <!-- StringSeparated Separator field - only shown when output format is stringseparated -->
                  <OFormInput
                    v-if="outputFormat === 'stringseparated'"
                    data-test="add-destination-separator-input"
                    name="separator"
                    :label="t('alert_destinations.separator')"
                    required
                    :placeholder="t('alert_destinations.separator_placeholder')"
                    :help-text="t('alert_destinations.separator_hint')"
                    tabindex="0"
                  />
                </div>

                <!-- Destination-specific Metadata Section -->
                <div v-if="showMetadataFields" class="mt-4 flex flex-col gap-4">
                  <div class="text-input-label w-full text-sm font-semibold">
                    {{ t("alert_destinations.metadataConfigurationTitle") }}
                  </div>

                  <!-- Splunk Metadata Fields -->
                  <template v-if="destinationType === 'splunk'">
                    <OFormInput
                      data-test="add-destination-metadata-source-input"
                      name="metadata.source"
                      :label="t('alert_destinations.sourceLabel')"
                      :placeholder="t('alert_destinations.sourcePlaceholder')"
                      :help-text="t('alert_destinations.splunkSourceHelpText')"
                      tabindex="0"
                    />

                    <OFormInput
                      data-test="add-destination-metadata-sourcetype-input"
                      name="metadata.sourcetype"
                      :label="t('alert_destinations.sourceTypeLabel')"
                      :placeholder="t('alert_destinations.sourceTypePlaceholder')"
                      :help-text="t('alert_destinations.splunkSourceTypeHelpText')"
                      tabindex="0"
                    />

                    <OFormInput
                      data-test="add-destination-metadata-hostname-input"
                      name="metadata.hostname"
                      :label="t('alert_destinations.hostnameLabel')"
                      :placeholder="t('alert_destinations.hostnamePlaceholder')"
                      :help-text="t('alert_destinations.splunkHostnameHelpText')"
                      tabindex="0"
                    />
                  </template>

                  <!-- Datadog Metadata Fields -->
                  <template v-if="destinationType === 'datadog'">
                    <OFormInput
                      data-test="add-destination-metadata-ddsource-input"
                      name="metadata.ddsource"
                      :label="t('alert_destinations.ddSourceLabel')"
                      required
                      :placeholder="t('alert_destinations.ddSourcePlaceholder')"
                      :help-text="t('alert_destinations.ddSourceHelpText')"
                      tabindex="0"
                    />

                    <OFormInput
                      data-test="add-destination-metadata-ddtags-input"
                      name="metadata.ddtags"
                      :label="t('alert_destinations.ddTagsLabel')"
                      required
                      :placeholder="t('alert_destinations.ddTagsPlaceholder')"
                      :help-text="t('alert_destinations.ddTagsHelpText')"
                      tabindex="0"
                    />

                    <OFormInput
                      data-test="add-destination-metadata-service-input"
                      name="metadata.service"
                      :label="t('alert_destinations.serviceLabel')"
                      :placeholder="t('alert_destinations.servicePlaceholder')"
                      :help-text="t('alert_destinations.datadogServiceHelpText')"
                      tabindex="0"
                    />

                    <OFormInput
                      data-test="add-destination-metadata-hostname-input"
                      name="metadata.hostname"
                      :label="t('alert_destinations.hostnameLabel')"
                      :placeholder="t('alert_destinations.hostnamePlaceholder')"
                      :help-text="t('alert_destinations.datadogHostnameHelpText')"
                      tabindex="0"
                    />
                  </template>
                </div>

                <div class="mt-4 flex flex-col gap-1">
                  <div
                    class="o-input-label text-compact text-input-label-text flex items-center leading-tight font-medium"
                  >
                    {{ t("alert_destinations.headers") }}
                  </div>
                  <div class="flex flex-col gap-2">
                    <div v-for="(header, index) in apiHeaders" :key="index" class="flex gap-1">
                      <div class="w-5/12">
                        <OFormInput
                          :data-test="`add-destination-header-${header['key']}-key-input`"
                          :name="`headers[${index}].key`"
                          :placeholder="t('alert_destinations.api_header')"
                          tabindex="0"
                        />
                      </div>
                      <div class="flex w-5/12 flex-nowrap items-start gap-1">
                        <OFormInput
                          class="min-w-0 flex-1"
                          :data-test="`add-destination-header-${header['key']}-value-input`"
                          :name="`headers[${index}].value`"
                          :placeholder="t('alert_destinations.api_header_value')"
                          tabindex="0"
                          spellcheck="false"
                        />
                        <SecretPicker
                          v-if="secretPickerShown"
                          consumer-type="pipeline_destination"
                          :consumer-id="destination?.id ?? ''"
                          :data-test="`pipeline-destination-header-${index}-secret-picker`"
                          @pick="(item: SecretPickerItem) => pickSecretIntoHeader(index, item)"
                        />
                      </div>
                      <div class="headers-btns w-1/6">
                        <OButton
                          :data-test="`add-destination-header-${header['key']}-delete-btn`"
                          variant="ghost"
                          size="icon-xs-sq"
                          :aria-label="t('common.delete')"
                          :title="t('common.delete')"
                          @click="deleteApiHeader(index)"
                          icon-left="delete"
                        />
                      </div>
                    </div>
                    <div>
                      <OButton
                        data-test="add-destination-add-header-btn"
                        variant="outline"
                        size="sm-action"
                        icon-left="add"
                        @click="addApiHeader()"
                      >
                        {{ t("alert_destinations.addHeader") }}
                      </OButton>
                    </div>
                  </div>
                </div>

                <div class="mt-3 inline-flex w-full">
                  <OFormSwitch
                    data-test="add-destination-skip-tls-verify-toggle"
                    name="skip_tls_verify"
                    :label="t('alert_destinations.skip_tls_verify')"
                    off-tone="neutral"
                    state-text
                  />
                </div>

                <!-- Connection Notes Card -->
                <OCard
                  class="connection-notes-card rounded-default border-banner-info-border bg-banner-info-bg! mt-4 border"
                >
                  <OCardSection role="body">
                    <div class="mb-2 flex items-center">
                      <OIcon name="info" size="md" class="me-2" />
                      <div class="text-sm font-medium">
                        {{ connectionNotes.title }}
                      </div>
                    </div>
                    <div class="text-sm">
                      <ol class="mb-0 ps-3 leading-[1.8]">
                        <li
                          v-for="(stepText, index) in connectionNotes.steps"
                          :key="index"
                          class="mb-2"
                        >
                          {{ stepText }}
                        </li>
                      </ol>
                      <div
                        v-if="connectionNotes.example"
                        class="rounded-default text-compact bg-surface-base mt-2 p-2"
                      >
                        <strong>{{ t("alert_destinations.exampleLabel") }}</strong>
                        <code class="text-text-link ms-1 bg-transparent p-0 font-mono">{{
                          connectionNotes.example
                        }}</code>
                      </div>
                    </div>
                  </OCardSection>
                </OCard>
              </OFormSection>
            </OStep>
          </OStepper>
          <div
            v-if="
              step !== 1 && (secretConsumer.toBind.value.length || secretConsumer.refusal.value)
            "
            class="mt-4 flex flex-col gap-3"
            data-test="pipeline-destination-secret-boxes"
          >
            <SecretBindBox
              v-if="secretConsumer.toBind.value.length"
              v-model:pins="secretConsumer.pins.value"
              v-model:allow="secretConsumer.allow.value"
              :items="secretConsumer.toBind.value"
            />
            <SecretSaveRefusal
              v-if="secretConsumer.refusal.value"
              :refusal="secretConsumer.refusal.value"
            />
          </div>
        </div>
      </div>

      <OSaveBar
        v-if="step === 1"
        mode="create"
        :submit="false"
        :class="fill ? 'shrink-0 px-4' : 'mt-4'"
        :save-label="t('alerts.continue')"
        :save-disabled="!canProceedStep1"
        save-data-test="step1-continue-btn"
        cancel-data-test="step1-cancel-btn"
        @save="nextStep"
        @cancel="$emit('cancel')"
      />
      <OSaveBar
        v-else
        mode="create"
        :class="fill ? 'shrink-0 px-4' : 'mt-4'"
        :save-label="t('alerts.save')"
        save-data-test="add-destination-submit-btn"
        cancel-data-test="add-destination-cancel-btn"
        @cancel="$emit('cancel')"
      >
        <template v-if="!forcedType" #actions>
          <OButton
            data-test="step3-back-btn"
            variant="outline"
            size="sm-action"
            :disabled="isSubmitting"
            @click="prevStep"
          >
            {{ t("common.back") }}
          </OButton>
        </template>
      </OSaveBar>
    </OForm>
  </div>
</template>

<script lang="ts" setup>
import { saveDestinationMutation } from "@/services/alert_destination.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation, useQuery } from "@tanstack/vue-query";
import config from "@/aws-exports";
import SecretPicker from "@/views/Secrets/SecretPicker.vue";
import SecretBindBox from "@/views/Secrets/SecretBindBox.vue";
import SecretSaveRefusal from "@/views/Secrets/SecretSaveRefusal.vue";
import { refusalFrom, useSecretConsumer } from "@/views/Secrets/useSecretConsumer";
import type { SecretBind, SecretPickerItem } from "@/services/secrets";
import { secretStoreStatusQuery } from "@/services/secrets.queries";
import { ref, computed, watch } from "vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { DestinationData, Headers } from "@/ts/interfaces";
import { isValidResourceName, getImageURL, getUUID } from "@/utils/zincutils";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { makeDestinationSchema, type DestinationForm } from "./CreateDestinationForm.schema";

// Props
const props = defineProps<{
  destination?: DestinationData | null;
  // When set, the type-selection step (step 1) is skipped: the form opens directly
  // on the Connection step locked to this destination type, and there's no way back
  // to step 1. Used by the workflow destination node, which only supports Custom
  // HTTP destinations for now.
  forcedType?: string;
  // On a page: the form takes its host's height, the fields scroll and the bar stays at the bottom.
  fill?: boolean;
}>();

const emit = defineEmits(["created", "updated", "cancel"]);
const { t } = useI18nTyped();

// Co-located Zod schema (factory keeps the required message i18n-driven).
const destinationSchema = makeDestinationSchema(t);

const isEditMode = computed(() => !!props.destination);

const orgIdForWrites = useOrgId();
const saveDestinationWrite = useMutation(() =>
  saveDestinationMutation(orgIdForWrites.value, () => isEditMode.value),
);

const apiMethods = [
  { label: raw("GET"), value: "get" },
  { label: raw("POST"), value: "post" },
  { label: raw("PUT"), value: "put" },
];
const outputFormats = [
  { label: raw("JSON"), value: "json" },
  { label: raw("NDJSON"), value: "ndjson" },
  { label: raw("NestedEvent"), value: "nestedevent" },
  { label: raw("ESBulk"), value: "esbulk" },
  { label: t("pipeline.destinationFormatStringSeparated"), value: "stringseparated" },
];
const destinationTypes = [
  {
    label: raw("OpenObserve"),
    value: "openobserve",
    icon: "insights",
    image: getImageURL("images/pipeline/openobserve.svg"),
  },
  {
    label: raw("Splunk"),
    value: "splunk",
    icon: "analytics",
    image: getImageURL("images/pipeline/splunk.webp"),
  },
  {
    label: raw("Elasticsearch / OpenSearch"),
    value: "elasticsearch",
    icon: "search",
    image: getImageURL("images/pipeline/elasticsearch.png"),
  },
  {
    label: raw("Datadog"),
    value: "datadog",
    icon: "pets",
    image: getImageURL("images/pipeline/datadog.png"),
  },
  {
    label: raw("Dynatrace"),
    value: "dynatrace",
    icon: "speed",
    image: getImageURL("images/pipeline/dynatrace.png"),
  },
  {
    label: raw("Newrelic"),
    value: "newrelic",
    icon: "monitor-heart",
    image: getImageURL("images/pipeline/newrelic.png"),
  },
  {
    label: t("common.custom"),
    value: "custom",
    icon: "settings",
    image: getImageURL("images/pipeline/custom.png"),
  },
];

// Skip straight to the Connection step when the type is forced (step 1 is the type
// picker, which is bypassed).
const step = ref(props.forcedType ? 2 : 1);

// A single Headers row. Matches the schema's `headerRowSchema` ({ key, value }).
// No `uuid` — the dynamic array-field keys rows by index and add/remove operate
// on the form's `headers` array by index.
type HeaderRow = { key: string; value: string };

// Helper function to get default headers for each destination type
const getDefaultHeaders = (destinationType: string): HeaderRow[] => {
  const headers: HeaderRow[] = [];

  switch (destinationType) {
    case "openobserve":
      headers.push({ key: "Authorization", value: "Basic <token>" });
      break;
    case "splunk":
      headers.push({ key: "Authorization", value: "Splunk <splunk_token>" });
      break;
    case "elasticsearch":
      headers.push({ key: "Authorization", value: "ApiKey <token>" });
      headers.push({ key: "Content-Type", value: "application/json" });
      break;
    case "datadog":
      headers.push({ key: "DD-API-KEY", value: "<token>" });
      headers.push({ key: "Content-Encoding", value: "gzip" });
      headers.push({ key: "Content-Type", value: "application/json" });
      break;
    case "dynatrace":
      headers.push({ key: "Authorization", value: "Api-Token <token>" });
      headers.push({
        key: "Content-Type",
        value: "application/json; charset=utf-8",
      });
      break;
    case "newrelic":
      headers.push({ key: "Api-Key", value: "<token>" });
      headers.push({ key: "Content-Type", value: "application/json" });
      break;
    case "custom":
    default:
      headers.push({ key: "", value: "" });
      break;
  }

  return headers;
};

// Default URL endpoints for different destination types (used as the seed value
// when a non-OpenObserve type is selected, and shown as a hint).
const endpointForType = (type: string): string => {
  switch (type) {
    case "openobserve":
      return "/api/{org}/{stream}/_json";
    case "splunk":
      return "/services/collector";
    case "elasticsearch":
      return "/_bulk";
    case "datadog":
      return "/v1/input";
    case "dynatrace":
      return "/api/v2/logs/ingest";
    case "newrelic":
      return "/log/v1";
    case "custom":
      return "";
    default:
      return "";
  }
};

// ── OWNER pattern: single source of truth = the TanStack form ─────────────────
// This component OWNS <OForm> and drives all conditional rendering (the
// destination-type card grid, the per-type/per-output_format v-ifs) off the
// form's own state. It creates the form here with useOForm, reads it reactively
// via form.useStore, writes it via form.setFieldValue — NO `formData` mirror,
// NO sync watches, NO store.subscribe. The form is handed to <OForm :form="form">.
//
// `headers` and `metadata.*` are FORM-OWNED dynamic/nested fields; the
// destination-type side-effects (method/output_format/url_endpoint/headers
// defaulting) run in a single `{ flush: "sync" }` watch on the form's
// destination_type. Edit-prefill seeds the form via `form.reset(record)`.

// Build the create-mode default record. Defaults to OpenObserve, unless a
// `forcedType` is supplied (workflow node → "custom"), in which case the record is
// seeded for that type instead — so the skipped step-1 selection is still applied.
const buildCreateDefaults = (): DestinationForm => {
  const type = props.forcedType ?? "openobserve";
  return {
    name: "",
    url: "",
    skip_tls_verify: false,
    headers: getDefaultHeaders(type).map((h) => ({ key: h.key, value: h.value })),
    metadata: {},
    destination_type: type,
    url_endpoint: type === "openobserve" ? "/api/default/default/_json" : endpointForType(type),
    method: "post",
    output_format: type === "splunk" ? "nestedevent" : type === "elasticsearch" ? "esbulk" : "json",
    esbulk_index: type === "elasticsearch" ? "default" : "",
    separator: "",
    org: "default",
    stream: "default",
  };
};

const form = useOForm<DestinationForm>({
  defaultValues: buildCreateDefaults(),
  schema: destinationSchema,
  onSubmit: (value) => createDestination(value),
});

// True while an edit record is being seeded onto the form (form.reset). The
// destination_type side-effect watch is suppressed during prefill so the
// reset's explicit url_endpoint/output_format/headers aren't clobbered by the
// create-mode defaulting — independent of the `destination` prop (tests call
// populateFormForEdit directly).
let isPrefilling = false;

// ── Reactive reads of the form-owned state (the SINGLE source of truth) ────────
// These drive the parent-side conditional rendering (card grid selection, the
// per-type/per-output_format v-ifs) and the computed reads below.
const destinationType = form.useStore((s: any) => s.values.destination_type);

// One tab stop for the group: the chosen card, or the first while none is chosen.
const typeCardTabStop = computed(() =>
  Math.max(
    0,
    destinationTypes.findIndex((d) => d.value === destinationType.value),
  ),
);

// Arrows only move focus: choosing a type resets the connection defaults, so it takes Space or Enter.
const onTypeCardKeydown = (event: KeyboardEvent, index: number) => {
  if (event.key === " " || event.key === "Enter") {
    event.preventDefault();
    form.setFieldValue("destination_type", destinationTypes[index].value);
    return;
  }
  const moves: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  const move = moves[event.key];
  if (!move) return;
  event.preventDefault();
  const cards = (event.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLElement>(
    '[role="radio"]',
  );
  cards?.[(index + move + destinationTypes.length) % destinationTypes.length]?.focus();
};
const outputFormat = form.useStore((s: any) => s.values.output_format);
const formName = form.useStore((s: any) => s.values.name);
const formUrl = form.useStore((s: any) => s.values.url);
const formMethod = form.useStore((s: any) => s.values.method);
const formUrlEndpoint = form.useStore((s: any) => s.values.url_endpoint);
const formSeparator = form.useStore((s: any) => s.values.separator);
const formEsbulkIndex = form.useStore((s: any) => s.values.esbulk_index);
const formMetadata = form.useStore((s: any) => s.values.metadata ?? {});
const openobserveOrg = form.useStore((s: any) => s.values.org);
const openobserveStream = form.useStore((s: any) => s.values.stream);
// `apiHeaders` is a reactive view of the form-owned `headers` array — drives the
// template v-for + the exposed test surface. Reading via form.useStore tracks
// every add/remove/edit (a bare `form.state.values` read would NOT re-render).
const apiHeaders = form.useStore((s: any) => (s.values.headers ?? []) as HeaderRow[]);

// The picker only appears once every node can bind refs, so a bind it offers can succeed.
const secretStatus = useQuery(() =>
  Object.assign(secretStoreStatusQuery(orgIdForWrites.value), {
    enabled: !!orgIdForWrites.value && config.isEnterprise == "true",
  }),
);
const secretPickerShown = computed(() => secretStatus.data.value?.store_ready === true);
const secretConsumer = useSecretConsumer(
  orgIdForWrites,
  computed(() => "pipeline_destination" as const),
  computed(() => [formUrl.value, ...apiHeaders.value.map((h) => h.value)]),
  formUrl,
  computed(() => props.destination?.id),
);
const pickSecretIntoHeader = (index: number, item: SecretPickerItem) => {
  form.setFieldValue(
    `headers[${index}].value` as never,
    secretConsumer.insert(apiHeaders.value[index]?.value, item) as never,
  );
  secretConsumer.refusal.value = null;
};

// ── Cross-field side effect: defaulting on a REAL destination_type change ──────
// Sets method/output_format/esbulk_index/url_endpoint + resets headers. Guard
// `prev !== undefined` so the initial seed does NOT clobber edit-prefill, and
// skip in edit mode. `{ flush: "sync" }` so the cross-field resets land before
// any subsequent same-tick write.
watch(
  form.useStore((s: any) => s.values.destination_type),
  (newType, prev) => {
    if (prev === undefined || newType === prev) return;
    // Skip while seeding an edit record (prefill) or in edit mode — the reset
    // already carries the correct values.
    if (isPrefilling || isEditMode.value) return;

    if (newType !== "custom") {
      // Set method to POST for all non-custom types.
      form.setFieldValue("method", "post", { dontUpdateMeta: true });

      // Set output_format based on destination type.
      if (newType === "splunk") {
        form.setFieldValue("output_format", "nestedevent", {
          dontUpdateMeta: true,
        });
      } else if (newType === "elasticsearch") {
        form.setFieldValue("output_format", "esbulk", {
          dontUpdateMeta: true,
        });
        // Set default index name if not already set.
        if (!form.state.values.esbulk_index) {
          form.setFieldValue("esbulk_index", "default", {
            dontUpdateMeta: true,
          });
        }
      } else {
        form.setFieldValue("output_format", "json", { dontUpdateMeta: true });
      }
    }

    // Set endpoint based on destination type.
    if (newType === "openobserve") {
      // For OpenObserve, use org and stream values.
      form.setFieldValue(
        "url_endpoint",
        `/api/${form.state.values.org || "default"}/${form.state.values.stream || "default"}/_json`,
        { dontUpdateMeta: true },
      );
    } else {
      // For other types, use the default endpoint.
      form.setFieldValue("url_endpoint", endpointForType(newType), {
        dontUpdateMeta: true,
      });
    }

    // Set default headers for the destination type (form-owned array-field).
    form.setFieldValue(
      "headers",
      getDefaultHeaders(newType ?? "openobserve").map((h) => ({
        key: h.key,
        value: h.value,
      })),
      { dontUpdateMeta: true },
    );
  },
  { flush: "sync" },
);

// Populate the form when editing an existing destination. Builds the full edit
// record and seeds it onto the form via `form.reset(record)`.
const populateFormForEdit = (destination: any) => {
  const record: DestinationForm = {
    name: destination.name || "",
    url: "",
    skip_tls_verify: destination.skip_tls_verify || false,
    headers: [],
    metadata: {},
    destination_type: "openobserve",
    url_endpoint: "",
    method: destination.method || "post",
    output_format: "json",
    esbulk_index: "",
    separator: "",
    org: "default",
    stream: "default",
  };

  // Handle output_format
  if (destination.output_format) {
    if (typeof destination.output_format === "object" && destination.output_format.esbulk) {
      record.output_format = "esbulk";
      record.esbulk_index = destination.output_format.esbulk.index || "default";
      record.separator = "";
    } else if (
      typeof destination.output_format === "object" &&
      destination.output_format.stringseparated
    ) {
      record.output_format = "stringseparated";
      record.separator = destination.output_format.stringseparated.separator || "";
      record.esbulk_index = "";
    } else if (typeof destination.output_format === "string") {
      record.output_format = destination.output_format;
      record.esbulk_index = "";
      record.separator = "";
    }
  } else {
    record.output_format = "json";
    record.esbulk_index = "";
    record.separator = "";
  }

  // Use destination_type_name from backend, fallback to destination_type or default
  const destType = destination.destination_type_name || destination.destination_type;
  record.destination_type = destType && destType.trim() !== "" ? destType : "openobserve";

  // Split URL into hostname and endpoint for all destination types except custom
  const fullUrl = destination.url || "";
  if (fullUrl && record.destination_type !== "custom") {
    try {
      // Add protocol if missing for URL parsing, but only if it looks like a valid URL
      const hasProtocol = fullUrl.includes("://");
      const looksLikeUrl = fullUrl.includes(".") || fullUrl.includes(":");
      const urlToParse = hasProtocol ? fullUrl : looksLikeUrl ? `https://${fullUrl}` : fullUrl;

      const url = new URL(urlToParse);
      // Base URL is protocol + hostname + port (if any) - always include protocol for consistency
      record.url = url.origin;
      // URL endpoint is the path + search + hash
      const endpoint = url.pathname + url.search + url.hash;
      // Only set endpoint if it's not just "/"
      record.url_endpoint = endpoint === "/" ? "" : endpoint;
    } catch (error) {
      // If URL parsing fails, try to split manually
      console.warn("Failed to parse URL, attempting manual split:", fullUrl, error);
      const firstSlashIndex = fullUrl.indexOf("/");
      if (firstSlashIndex > 0) {
        // Split at first slash
        record.url = fullUrl.substring(0, firstSlashIndex);
        record.url_endpoint = fullUrl.substring(firstSlashIndex);
      } else {
        // No slash found, keep full URL as-is
        record.url = fullUrl;
        record.url_endpoint = "";
      }
    }
  } else {
    // For custom destination or empty URL, don't split
    record.url = fullUrl;
    record.url_endpoint = "";
  }

  // Populate headers (form-owned dynamic array-field).
  if (destination.headers && typeof destination.headers === "object") {
    record.headers = Object.entries(destination.headers).map(([key, value]) => ({
      key,
      value: value as string,
    }));
  }

  // Populate metadata object (form-owned nested fields).
  if (destination.metadata && typeof destination.metadata === "object") {
    record.metadata = { ...destination.metadata };
  } else {
    record.metadata = {};
  }

  // Extract OpenObserve org and stream from endpoint if it's OpenObserve
  if (record.destination_type === "openobserve" && record.url_endpoint) {
    // Parse endpoint like /api/{org}/{stream}/_json
    const match = record.url_endpoint.match(/^\/api\/([^/]+)\/([^/]+)\/_json$/);
    if (match) {
      record.org = match[1] || "default";
      record.stream = match[2] || "default";
    }
  }

  // Seed the whole record onto the form (single source of truth). Suppress the
  // destination_type side-effect watch for the duration of the reset so the
  // record's explicit url_endpoint/output_format/headers aren't clobbered by the
  // create-mode defaulting. `{ flush: "sync" }` makes the watch fire during the
  // reset, so the flag must wrap the reset call synchronously.
  isPrefilling = true;
  form.reset(record);
  isPrefilling = false;

  // Move to step 2 since destination type is already selected
  step.value = 2;
};

// Watch for destination prop changes to populate form in edit mode
watch(
  () => props.destination,
  (destination) => {
    if (destination) {
      populateFormForEdit(destination);
    }
  },
  { immediate: true },
);

const isValidDestination = computed(() => {
  return !!(formName.value && formUrl.value && formMethod.value);
});

// Default URL endpoints for different destination types (shown as hint). Reads
// the form-owned destination_type (single source of truth).
const defaultUrlEndpoint = computed(() => endpointForType(destinationType.value));

// Show metadata fields for specific destination types (form-owned read).
const showMetadataFields = computed(() => {
  return ["splunk", "datadog"].includes(destinationType.value);
});

// Keep the OpenObserve endpoint in sync with org/stream as the user edits them.
// org/stream are form-owned (name="org"/"stream"); watch the form's values and
// write url_endpoint back onto the form — a single source of truth.
watch([openobserveOrg, openobserveStream], ([org, stream]) => {
  if (destinationType.value === "openobserve") {
    form.setFieldValue("url_endpoint", `/api/${org || "default"}/${stream || "default"}/_json`, {
      dontUpdateMeta: true,
    });
  }
});

// Step validation
const canProceedStep1 = computed(() => {
  return !!destinationType.value;
});

const canProceedStep2 = computed(() => {
  // Every value is form-owned — read it from the form (single source of truth).
  const basicValidation =
    formName.value &&
    isValidResourceName(formName.value) &&
    formUrl.value &&
    formMethod.value &&
    outputFormat.value;

  if (!basicValidation) return false;

  // Validate url_endpoint for non-custom destination types
  if (destinationType.value !== "custom" && !formUrlEndpoint.value?.trim()) {
    return false;
  }

  // Validate destination-specific metadata
  if (destinationType.value === "splunk") {
    return !!(
      formMetadata.value?.source?.trim() &&
      formMetadata.value?.sourcetype?.trim() &&
      formMetadata.value?.hostname?.trim()
    );
  }

  if (destinationType.value === "elasticsearch") {
    // Validate esbulk_index is set
    return !!(outputFormat.value === "esbulk" && formEsbulkIndex.value?.trim());
  }

  if (destinationType.value === "datadog") {
    return !!(formMetadata.value?.ddsource?.trim() && formMetadata.value?.ddtags?.trim());
  }

  // Additional validation for StringSeparated format
  if (outputFormat.value === "stringseparated") {
    return !!(
      formSeparator.value !== null &&
      formSeparator.value !== undefined &&
      formSeparator.value !== ""
    );
  }

  return true;
});

// Navigation functions
const nextStep = () => {
  if (step.value === 1 && canProceedStep1.value) {
    step.value = 2;
  }
};

const prevStep = () => {
  if (step.value > 1) {
    step.value--;
  }
};

// Connection notes for each destination type (form-owned read).
// `example` values are literal endpoint/URL samples the user copies verbatim —
// code tokens, not prose, hence raw().
const connectionNotes = computed<{ title: I18nText; steps: I18nText[]; example: I18nText }>(() => {
  switch (destinationType.value) {
    case "openobserve":
      return {
        title: t("pipeline.destinationNotes.openobserveTitle"),
        steps: [
          t("pipeline.destinationNotes.openobserveStep1"),
          t("pipeline.destinationNotes.openobserveStep2"),
          t("pipeline.destinationNotes.openobserveStep3"),
          t("pipeline.destinationNotes.openobserveStep4"),
          t("pipeline.destinationNotes.openobserveStep5"),
          t("pipeline.destinationNotes.openobserveStep6"),
        ],
        example: raw(
          "Base URL: https://your-instance.openobserve.ai | Endpoint: /api/default/default/_json",
        ),
      };
    case "splunk":
      return {
        title: t("pipeline.destinationNotes.splunkTitle"),
        steps: [
          t("pipeline.destinationNotes.splunkStep1"),
          t("pipeline.destinationNotes.splunkStep2"),
          t("pipeline.destinationNotes.splunkStep3"),
          t("pipeline.destinationNotes.splunkStep4"),
          t("pipeline.destinationNotes.splunkStep5"),
          t("pipeline.destinationNotes.splunkStep6"),
        ],
        example: raw("https://your-splunk.com:8088"),
      };
    case "elasticsearch":
      return {
        title: t("pipeline.destinationNotes.elasticsearchTitle"),
        steps: [
          t("pipeline.destinationNotes.elasticsearchStep1"),
          t("pipeline.destinationNotes.elasticsearchStep2"),
          t("pipeline.destinationNotes.elasticsearchStep3"),
          t("pipeline.destinationNotes.elasticsearchStep4"),
          t("pipeline.destinationNotes.elasticsearchStep5"),
          t("pipeline.destinationNotes.elasticsearchStep6"),
        ],
        example: raw("https://your-cluster.es.io:9200"),
      };
    case "datadog":
      return {
        title: t("pipeline.destinationNotes.datadogTitle"),
        steps: [
          t("pipeline.destinationNotes.datadogStep1"),
          t("pipeline.destinationNotes.datadogStep2"),
          t("pipeline.destinationNotes.datadogStep3"),
          t("pipeline.destinationNotes.datadogStep4"),
          t("pipeline.destinationNotes.datadogStep5"),
          t("pipeline.destinationNotes.datadogStep6"),
          t("pipeline.destinationNotes.datadogStep7"),
        ],
        example: raw("https://http-intake.logs.datadoghq.com"),
      };
    case "dynatrace":
      return {
        title: t("pipeline.destinationNotes.dynatraceTitle"),
        steps: [
          t("pipeline.destinationNotes.dynatraceStep1"),
          t("pipeline.destinationNotes.dynatraceStep2"),
          t("pipeline.destinationNotes.dynatraceStep3"),
          t("pipeline.destinationNotes.dynatraceStep4"),
          t("pipeline.destinationNotes.dynatraceStep5"),
          t("pipeline.destinationNotes.dynatraceStep6"),
        ],
        example: raw("https://abc12345.live.dynatrace.com"),
      };
    case "newrelic":
      return {
        title: t("pipeline.destinationNotes.newrelicTitle"),
        steps: [
          t("pipeline.destinationNotes.newrelicStep1"),
          t("pipeline.destinationNotes.newrelicStep2"),
          t("pipeline.destinationNotes.newrelicStep3"),
          t("pipeline.destinationNotes.newrelicStep4"),
          t("pipeline.destinationNotes.newrelicStep5"),
          t("pipeline.destinationNotes.newrelicStep6"),
        ],
        example: raw("https://log-api.newrelic.com"),
      };
    case "custom":
      return {
        title: t("pipeline.destinationNotes.customTitle"),
        steps: [
          t("pipeline.destinationNotes.customStep1"),
          t("pipeline.destinationNotes.customStep2"),
          t("pipeline.destinationNotes.customStep3"),
          t("pipeline.destinationNotes.customStep4"),
          t("pipeline.destinationNotes.customStep5"),
          t("pipeline.destinationNotes.customStep6"),
        ],
        example: raw("https://your-custom-endpoint.com/logs"),
      };
    default:
      return {
        title: t("pipeline.destinationNotes.defaultTitle"),
        steps: [t("pipeline.destinationNotes.defaultStep1")],
        example: raw(""),
      };
  }
});

// @submit handler. OForm only calls this once the whole schema passes (incl. the
// superRefine conditionals), so the schema — not a manual guard — gates the save.
// `value` is the validated payload and the SINGLE source of truth. Returning the
// service promise lets OForm's awaited isSubmitting drive the Save spinner.
//
// `value` is optional so existing tests that invoke createDestination() directly
// keep working — they fall back to the form's live state (still the one source
// of truth, never a mirror).
const createDestination = async (value?: DestinationForm) => {
  // Read every field from the form (single source of truth): the @submit payload
  // if present, else the form's live state for direct test calls.
  const v = (value ?? form.state.values) as DestinationForm;
  const name = v.name ?? "";
  const url = v.url ?? "";

  if (!(name && url && v.method)) {
    toast({
      variant: "error",
      message: t("toastMessages.NodeForm.pleaseFillRequiredFields"),
      timeout: 1500,
    });
    return;
  }
  secretConsumer.refusal.value = null;
  let secretBinds: SecretBind[];
  try {
    secretBinds = await secretConsumer.binds();
  } catch (err: any) {
    const refusal = refusalFrom(err);
    if (refusal) secretConsumer.refusal.value = refusal;
    else
      toast({
        variant: "error",
        message: err.response?.data?.error || err.response?.data?.message,
      });
    return;
  }
  const dismiss = toast({
    variant: "loading",
    message: t("toastMessages.NodeForm.pleaseWait"),
    timeout: 0,
  });
  // Headers from the form (form-owned array-field). Only non-empty rows persist.
  const headerRows = (v.headers ?? []) as HeaderRow[];
  const headers: Headers = {};
  headerRows.forEach((header) => {
    if (header["key"] && header["value"]) headers[header.key] = header.value;
  });

  // Merge URL + URL endpoint
  const fullUrl = url + (v.url_endpoint || "");

  // Handle output format - for esbulk, format as JSON object with index
  // For stringseparated, format as JSON object with separator
  // For all other formats (json, nestedevent, etc.), keep as string
  let outputFormat: any = v.output_format;
  if (v.output_format === "esbulk") {
    outputFormat = {
      esbulk: {
        index: v.esbulk_index,
      },
    };
  } else if (outputFormat === "stringseparated" && v.separator) {
    outputFormat = {
      stringseparated: {
        separator: v.separator,
      },
    };
  } else {
    // Keep output_format as string for json, nestedevent, and other formats
    outputFormat = v.output_format;
  }

  // skip_tls_verify is form-owned — read it from the validated payload.
  const skipTlsVerify = v.skip_tls_verify ?? false;

  const payload: any = {
    url: fullUrl,
    method: v.method,
    skip_tls_verify: skipTlsVerify,
    // `template` is an alert-destination-model field this pipeline form never
    // edits (there is no template input). Round-trip the existing value from the
    // edit record so editing a destination that carries a template does not wipe
    // it. In create mode `props.destination` is undefined → "".
    template: props.destination?.template || "",
    headers: headers,
    name: name,
    type: "http",
    output_format: outputFormat,
    destination_type_name: v.destination_type,
  };

  // Add metadata as JSON object (form-owned via nested metadata.* fields). Only
  // include non-empty values so we don't persist blank keys.
  const metadataSource = v.metadata ?? {};
  const metadata: Record<string, string> = {};
  Object.entries(metadataSource).forEach(([k, val]) => {
    if (val !== undefined && val !== null && String(val) !== "") {
      metadata[k] = val as string;
    }
  });
  if (Object.keys(metadata).length > 0) {
    payload.metadata = metadata;
  }
  if (secretBinds.length) payload.secret_binds = secretBinds;

  // Check if we're in edit mode. Return the promise so OForm awaits the save
  // (its isSubmitting drives the Save button spinner).
  if (isEditMode.value) {
    // Update existing destination
    return saveDestinationWrite
      .mutateAsync({ destination_name: name, data: payload, module: "pipeline" })
      .then(() => {
        dismiss();
        emit("updated", name);
      })
      .catch((err: any) => {
        dismiss();
        const refusal = refusalFrom(err);
        if (refusal) {
          secretConsumer.refusal.value = refusal;
          return;
        }
        if (err.response?.status == 403) {
          return;
        }
        toast({
          variant: "error",
          message: err.response?.data?.error || err.response?.data?.message,
        });
      });
  } else {
    // Create new destination
    return saveDestinationWrite
      .mutateAsync({ destination_name: name, data: payload, module: "pipeline" })
      .then(() => {
        dismiss();
        emit("created", name);
      })
      .catch((err: any) => {
        dismiss();
        const refusal = refusalFrom(err);
        if (refusal) {
          secretConsumer.refusal.value = refusal;
          return;
        }
        if (err.response?.status == 403) {
          return;
        }
        toast({
          variant: "error",
          message: err.response?.data?.error || err.response?.data?.message,
        });
      });
  }
};

// Add/remove operate DIRECTLY on the FORM-OWNED `headers` array (the single
// source of truth) via pushFieldValue/removeFieldValue; the `apiHeaders`
// form.useStore view re-renders the template v-for automatically. The template's
// delete button passes the row INDEX.
const addApiHeader = (key: string = "", value: string = "") => {
  form.pushFieldValue("headers", { key, value }, { dontUpdateMeta: true });
};

const deleteApiHeader = (index: number) => {
  form.removeFieldValue("headers", index, { dontUpdateMeta: true });
  // Always keep at least one (blank) row so the add button stays reachable.
  if ((form.state.values.headers ?? []).length === 0) {
    form.pushFieldValue(
      "headers",
      { key: "", value: "" },
      {
        dontUpdateMeta: true,
      },
    );
  }
};

// Reset the form back to the create-mode OpenObserve defaults (single source of
// truth — no `formData` mirror to clear). `form.reset(record)` restores every
// field, including the default headers.
const resetForm = () => {
  form.reset(buildCreateDefaults());
  step.value = props.forcedType ? 2 : 1;
};

// Expose functions for testing. `form` is the single source of truth — tests
// read field values via `form.state.values` and set them via
// `form.setFieldValue`.
defineExpose({
  getUUID,
  createDestination,
  addApiHeader,
  deleteApiHeader,
  resetForm,
  apiHeaders,
  isValidDestination,
  step,
  nextStep,
  prevStep,
  canProceedStep1,
  canProceedStep2,
  connectionNotes,
  populateFormForEdit,
  isEditMode,
  defaultUrlEndpoint,
  showMetadataFields,
  destinationType,
  outputFormat,
  openobserveOrg,
  openobserveStream,
  // The form itself — the single source of truth for every field.
  form,
  formName,
  formUrl,
});
</script>
