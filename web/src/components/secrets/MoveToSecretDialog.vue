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
    size="sm"
    :title="t('secrets.move.title')"
    :form-id="stale ? undefined : FORM_ID"
    :primary-button-label="stale ? t('secrets.move.reload') : t('secrets.move.submit')"
    :primary-button-disabled="checking || (!stale && !selectionValid)"
    primary-button-data-test="move-to-secret-submit"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    data-test="move-to-secret-dialog"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:primary="stale ? emit('reload') : undefined"
    @click:secondary="emit('update:open', false)"
  >
    <div v-if="checking" class="flex justify-center p-6"><OSpinner size="md" /></div>
    <OBanner
      v-else-if="stale"
      variant="warning"
      icon="warning"
      :content="t('secrets.move.stale')"
      data-test="move-to-secret-stale"
    />
    <OForm v-else :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OBanner
        v-if="refusal"
        variant="error-soft"
        icon="error"
        :content="refusal"
        data-test="move-to-secret-error"
      />
      <div
        class="flex flex-col gap-1"
        @select="readSelection"
        @keyup="readSelection"
        @mouseup="readSelection"
      >
        <OInput
          ref="valueInput"
          :model-value="savedValue"
          readonly
          :label="t('secrets.move.part')"
          :input-attrs="{ spellcheck: false }"
          data-test="move-to-secret-value"
        />
        <span class="text-input-hint text-xs leading-snug" data-test="move-to-secret-preview">
          {{
            selectionValid
              ? t("secrets.move.preview", { result: raw(preview) })
              : t("secrets.move.selectPart")
          }}
        </span>
      </div>
      <OFormInput
        name="name"
        required
        autocomplete="off"
        :label="t('secrets.drawer.name')"
        :help-text="t('secrets.drawer.nameHelp')"
        data-test="move-to-secret-name"
      />
      <OFormInput
        name="description"
        autocomplete="off"
        :label="t('secrets.drawer.description')"
        data-test="move-to-secret-description"
      />
      <OFormTagInput
        name="allowed_hosts"
        required
        :label="t('secrets.drawer.hosts')"
        :placeholder="t('secrets.drawer.hostsPlaceholder')"
        :help-text="t('secrets.ref.hostsFromUrl')"
        data-test="move-to-secret-hosts"
      />
      <p class="text-text-secondary m-0 text-xs">{{ t("secrets.move.atomic") }}</p>
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";

import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormTagInput from "@/lib/forms/TagInput/OFormTagInput.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import destinationService, {
  type MoveToSecretResponse,
  type MoveToSecretSlot,
} from "@/services/alert_destination";
import { moveToSecretMutation } from "@/services/alert_destination.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { storeFailure } from "@/views/Secrets/secretStore";
import {
  defaultSelection,
  destinationLabel,
  refErrorText,
  secretRef,
  urlDestination,
  utf8Selection,
  type Selection,
} from "./secretRefs";
import {
  makeQuickSecretSchema,
  suggestSecretName,
  type QuickSecretForm,
} from "./SecretQuickCreate.schema";

const FORM_ID = "move-to-secret-form";

const props = defineProps<{
  open: boolean;
  destinationName: string;
  slotPath: MoveToSecretSlot;
  /** The slot's value as the form loaded it; the move is refused if the server holds another. */
  savedValue: string;
  /** The destination URL, for the allowed hosts. */
  destinationUrl: string;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
  /** The server saved the destination with the ref; the form takes the new value. */
  (_e: "moved", _result: MoveToSecretResponse & { value: string }): void;
  /** The destination changed since it was opened; the form should load it again. */
  (_e: "reload"): void;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const move = useMutation(() => moveToSecretMutation(orgId.value));

const kind = computed(() => (props.slotPath === "url" ? "url" : "text"));
const checking = ref(true);
const stale = ref(false);
const revision = ref("");
const refusal = ref<I18nText | null>(null);
const selection = ref<Selection>(defaultSelection(props.savedValue, kind.value));
const valueInput = ref<InstanceType<typeof OInput> | null>(null);

const selectionValid = computed(() => selection.value.end > selection.value.start);
const preview = computed(() => {
  const name = nameVal.value?.trim() || "NAME";
  const v = props.savedValue;
  return v.slice(0, selection.value.start) + secretRef(name) + v.slice(selection.value.end);
});

const headerName = computed(() =>
  props.slotPath.startsWith("headers.") ? props.slotPath.slice("headers.".length) : "",
);
const dest = computed(() => urlDestination(props.destinationUrl));

const form = useOForm<QuickSecretForm>({
  defaultValues: {
    name: suggestSecretName(props.destinationName, headerName.value || "url"),
    description: "",
    value: "",
    allowed_hosts: dest.value ? [destinationLabel(dest.value)] : [],
  },
  schema: makeQuickSecretSchema(t, { withValue: false }),
  onSubmit: submit,
});
const nameVal = form.useStore((s) => s.values.name);

function storedValue(saved: Record<string, unknown>): string {
  if (props.slotPath === "url") return String(saved.url ?? "");
  const headers = (saved.headers ?? {}) as Record<string, unknown>;
  return String(headers[headerName.value] ?? "");
}

async function check() {
  checking.value = true;
  stale.value = false;
  try {
    const res = await destinationService.getWithRevision(orgId.value, props.destinationName);
    revision.value = res.revision;
    stale.value = storedValue(res.destination ?? {}) !== props.savedValue;
  } catch {
    refusal.value = t("secrets.move.loadFailed");
  } finally {
    checking.value = false;
  }
  await nextTick();
  focusSelection();
}

function nativeInput(): HTMLInputElement | null {
  const el = (valueInput.value as unknown as { $el?: HTMLElement } | null)?.$el;
  return el?.querySelector("input") ?? null;
}

function focusSelection() {
  const input = nativeInput();
  input?.focus();
  input?.setSelectionRange(selection.value.start, selection.value.end);
}

function readSelection() {
  const input = nativeInput();
  if (!input) return;
  const start = input.selectionStart ?? 0;
  selection.value = { start, end: input.selectionEnd ?? start };
}

async function submit(v: QuickSecretForm) {
  refusal.value = null;
  setServerFieldErrors(form, {});
  const name = v.name.trim();
  try {
    const result = await move.mutateAsync({
      name: props.destinationName,
      revision: revision.value,
      body: {
        slot: props.slotPath,
        selection: utf8Selection(props.savedValue, selection.value),
        name,
        description: v.description.trim(),
        allowed_hosts: v.allowed_hosts.map((h) => h.trim()).filter(Boolean),
      },
    });
    toast({ variant: "success", message: t("secrets.move.done", { name: raw(name) }) });
    emit("moved", { ...result, value: preview.value });
    emit("update:open", false);
  } catch (err) {
    const f = storeFailure(err);
    const data = (err as { response?: { data?: { secret_error?: string } } })?.response?.data;
    if (f.status === 412) {
      stale.value = true;
    } else if (f.code === "secret_name_taken") {
      setServerFieldErrors(form, { name: t("secrets.errors.nameTaken") });
    } else {
      refusal.value =
        refErrorText(t, data?.secret_error ?? f.code) ??
        (f.status === 403 ? t("secrets.move.forbidden") : t("secrets.move.failed"));
    }
  } finally {
    move.reset();
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) void check();
  },
  { immediate: true },
);

defineExpose({ form, selection, stale, revision, preview });
</script>
