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

<script setup lang="ts">
//
// HTTP request + assertions card. Edits `check.http` and re-emits the whole
// check — same update:check contract as the other configure sections.
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { HttpCheckConfig, ProtocolCheck } from "@/types/synthetics";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import FilterBuilder from "@/components/filterBar/FilterBuilder.vue";
import WriteOnlyField from "@/components/synthetics/configure/WriteOnlyField.vue";
import SecretPicker from "@/views/Secrets/SecretPicker.vue";
import { useSecretPickerShown } from "@/views/Secrets/useSecretConsumer";
import { hasStoreRef, refText } from "@/views/Secrets/secretRefs";
import type { SecretPickerItem } from "@/services/secrets";
import { headerIsSecure, isKept, setReplaced, slotKey } from "@/utils/synthetics/writeOnly";
import type { FilterField, FilterOperatorId } from "@/utils/query/filterBar";

const props = defineProps<{ check: ProtocolCheck; validationErrors?: Record<string, string> }>();
const emit = defineEmits<{ "update:check": [value: ProtocolCheck] }>();

const { t } = useI18nTyped();

const cfg = computed<HttpCheckConfig>(() => props.check.http!);

function update(patch: Partial<HttpCheckConfig>) {
  emit("update:check", { ...props.check, http: { ...cfg.value, ...patch } });
}

// Server-side whitelist (validate_config)
const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];
const methodOptions = METHODS.map((m) => ({ label: raw(m), value: m }));

// The prober reads these three response fields only; the server takes any of its six operators on each.
const NUMBER_ASSERTIONS: FilterOperatorId[] = ["eq", "neq", "lt", "gt"];
const assertionFields = computed<FilterField[]>(() => [
  {
    name: "status_code",
    type: "number",
    label: t("synthetics.protocolConfig.http.fields.status_code"),
    operators: NUMBER_ASSERTIONS,
  },
  {
    name: "body",
    type: "string",
    label: t("synthetics.protocolConfig.http.fields.body"),
    operators: ["eq", "neq", "contains", "not_contains"],
  },
  {
    name: "response_time_ms",
    type: "number",
    label: t("synthetics.protocolConfig.http.fields.response_time_ms"),
    operators: NUMBER_ASSERTIONS,
  },
]);

const method = computed({
  get: () => cfg.value.method,
  set: (v: string | number | boolean | null | undefined) => update({ method: String(v ?? "GET") }),
});
const timeoutMs = computed({
  get: () => cfg.value.timeout_ms,
  set: (v: number) => update({ timeout_ms: Number(v) || 0 }),
});
const followRedirects = computed({
  get: () => cfg.value.follow_redirects,
  set: (v: boolean) => update({ follow_redirects: v }),
});
const body = computed({
  get: () => cfg.value.body,
  set: (v: string) => update({ body: v }),
});
const showBody = computed(() => !["GET", "HEAD"].includes(cfg.value.method));
const bodyKept = computed(() => isKept(props.check, slotKey.body()));

function setBodyKept(kept: boolean) {
  emit("update:check", {
    ...setReplaced(props.check, slotKey.body(), !kept),
    http: { ...cfg.value, body: "" },
  });
}

const pickerShown = useSecretPickerShown();
const checkId = computed(() => String((props.check as { id?: string }).id ?? ""));

function patchHeader(
  index: number,
  patch: Partial<{ name: string; value: string; secure: boolean }>,
  base: ProtocolCheck = props.check,
) {
  const headers = base.http!.headers.map((h, i) => (i === index ? { ...h, ...patch } : h));
  emit("update:check", { ...base, http: { ...base.http!, headers } });
}

/** A secure header is write-only unless it holds a store ref, which is a name, not a value. */
const writeOnlyRow = (h: { name: string; value: string; secure?: boolean }) =>
  isKept(props.check, slotKey.header(h.name)) || (headerIsSecure(h) && !hasStoreRef([h.value]));

function setHeaderKept(index: number, kept: boolean) {
  const key = slotKey.header(cfg.value.headers[index].name);
  patchHeader(index, { value: "" }, setReplaced(props.check, key, !kept));
}

/** Turning Secure off needs a typed value (`slot_value_required`), so a kept value is dropped. */
function setHeaderSecure(index: number, secure: boolean) {
  const h = cfg.value.headers[index];
  const key = slotKey.header(h.name);
  if (!secure && isKept(props.check, key)) {
    patchHeader(index, { secure, value: "" }, setReplaced(props.check, key, true));
    return;
  }
  patchHeader(index, { secure });
}

function pickInto(index: number, item: SecretPickerItem) {
  const current = cfg.value.headers[index].value;
  patchHeader(index, { value: `${current}${refText(item.kind, item.name)}` });
}
function addHeader() {
  update({ headers: [...cfg.value.headers, { name: "", value: "" }] });
}
function removeHeader(index: number) {
  update({ headers: cfg.value.headers.filter((_, i) => i !== index) });
}
</script>

<template>
  <div class="rounded-default border-border-default mb-4 border">
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-accent me-2 h-4 w-[0.1875rem] shrink-0" />
      <h3 class="text-text-heading text-base font-semibold">
        {{ t("synthetics.protocolConfig.http.title") }}
      </h3>
    </div>
    <div class="flex flex-col gap-4 px-3 py-2">
      <div class="flex items-end gap-2">
        <OSelect
          v-model="method"
          :label="t('synthetics.protocolConfig.http.method')"
          :options="methodOptions"
          width="xs"
          data-test="synthetics-check-http-method-select"
        />
        <OInput
          v-model.number="timeoutMs"
          type="number"
          :label="t('synthetics.protocolConfig.timeoutMs')"
          width="sm"
          data-test="synthetics-check-http-timeout-input"
        />
      </div>

      <OSwitch
        v-model="followRedirects"
        :label="t('synthetics.protocolConfig.http.followRedirects')"
        data-test="synthetics-check-http-follow-redirects-switch"
      />

      <!-- Headers -->
      <div>
        <label class="text-text-body mb-1 block text-sm font-medium">{{
          t("synthetics.protocolConfig.http.headers")
        }}</label>
        <div v-for="(h, i) in cfg.headers" :key="i" class="mb-2 flex items-center gap-2">
          <div class="min-w-0 flex-1">
            <OInput
              :model-value="h.name"
              :placeholder="t('synthetics.protocolConfig.http.headerName')"
              :data-test="`synthetics-check-http-header-name-${i}`"
              @update:model-value="
                (v: string | number) =>
                  patchHeader(i, { name: typeof v === 'string' ? v : String(v) })
              "
            />
          </div>
          <div class="min-w-0 flex-1">
            <WriteOnlyField
              v-if="writeOnlyRow(h)"
              :model-value="h.value"
              :meta="check.writeOnly?.[slotKey.header(h.name)]"
              :kept="isKept(check, slotKey.header(h.name))"
              :placeholder="t('synthetics.protocolConfig.http.headerValue')"
              :error="raw(validationErrors?.[`http.headers.${i}.value`])"
              :data-test="`synthetics-check-http-header-value-${i}`"
              @update:model-value="(v: string) => patchHeader(i, { value: v })"
              @update:kept="(kept: boolean) => setHeaderKept(i, kept)"
            >
              <template v-if="pickerShown" #append>
                <SecretPicker
                  consumer-type="synthetics_check"
                  :consumer-id="checkId"
                  :locations="check.locations"
                  :data-test="`synthetics-check-http-header-${i}-secret-picker`"
                  @pick="(item: SecretPickerItem) => pickInto(i, item)"
                />
              </template>
            </WriteOnlyField>
            <div v-else class="flex min-w-0 items-start gap-2">
              <OInput
                class="min-w-0 flex-1"
                :model-value="h.value"
                :placeholder="t('synthetics.protocolConfig.http.headerValue')"
                :error="!!validationErrors?.[`http.headers.${i}.value`]"
                :error-message="raw(validationErrors?.[`http.headers.${i}.value`])"
                :data-test="`synthetics-check-http-header-value-${i}`"
                @update:model-value="
                  (v: string | number) =>
                    patchHeader(i, { value: typeof v === 'string' ? v : String(v) })
                "
              />
              <SecretPicker
                v-if="pickerShown"
                consumer-type="synthetics_check"
                :consumer-id="checkId"
                :locations="check.locations"
                :data-test="`synthetics-check-http-header-${i}-secret-picker`"
                @pick="(item: SecretPickerItem) => pickInto(i, item)"
              />
            </div>
          </div>
          <OSwitch
            :model-value="headerIsSecure(h)"
            :label="t('secrets.checkFields.secure')"
            :data-test="`synthetics-check-http-header-secure-${i}`"
            @update:model-value="(v: boolean | string | number) => setHeaderSecure(i, v === true)"
          />
          <OButton
            variant="ghost"
            size="icon-sm"
            :aria-label="t('common.delete')"
            :data-test="`synthetics-check-http-header-remove-${i}`"
            @click="removeHeader(i)"
          >
            <template #icon-left><OIcon name="close" size="xs" /></template>
          </OButton>
        </div>
        <p
          v-if="cfg.headers.some((h) => headerIsSecure(h))"
          class="text-text-secondary mb-2 text-xs"
          data-test="synthetics-check-http-secure-hint"
        >
          {{ t("secrets.checkFields.secureOffHint") }}
        </p>
        <OButton
          variant="outline"
          size="sm"
          data-test="synthetics-check-http-add-header-btn"
          @click="addHeader"
        >
          <template #icon-left><OIcon name="add" size="xs" /></template>
          {{ t("synthetics.protocolConfig.http.addHeader") }}
        </OButton>
      </div>

      <!-- Body -->
      <div v-if="showBody && bodyKept">
        <label class="text-text-body mb-1 block text-sm font-medium">{{
          t("synthetics.protocolConfig.http.body")
        }}</label>
        <WriteOnlyField
          model-value=""
          :meta="check.writeOnly?.[slotKey.body()]"
          kept
          data-test="synthetics-check-http-body"
          @update:kept="(kept: boolean) => setBodyKept(kept)"
        />
      </div>
      <OInput
        v-else-if="showBody"
        v-model="body"
        type="textarea"
        :rows="4"
        :label="t('synthetics.protocolConfig.http.body')"
        :placeholder="t('synthetics.protocolConfig.http.bodyPlaceholder')"
        data-test="synthetics-check-http-body-textarea"
      />

      <!-- Assertions -->
      <div>
        <label class="text-text-body mb-1 block text-sm font-medium">{{
          t("synthetics.protocolConfig.http.assertions")
        }}</label>
        <FilterBuilder
          profile="synthetics"
          :model-value="cfg.assertions"
          :fields="assertionFields"
          data-test="synthetics-check-http-assertions"
          @update:model-value="(v) => update({ assertions: v as HttpCheckConfig['assertions'] })"
        />
      </div>
    </div>
  </div>
</template>
