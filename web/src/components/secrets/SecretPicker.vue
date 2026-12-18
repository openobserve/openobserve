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
  <OPopover
    v-if="available"
    v-model:open="open"
    side="bottom"
    align="end"
    flip-align
    :aria-label="t('secrets.ref.pickerTitle')"
    content-class="w-[min(28rem,calc(100vw-1.5rem))] overflow-hidden"
    :data-test="`${dataTest}-popover`"
  >
    <template #trigger>
      <OButton
        variant="ghost"
        size="icon-xs-sq"
        icon-left="key"
        :disabled="!!block"
        focusable-unavailable
        :aria-label="t('secrets.ref.useSecret')"
        :data-test="`${dataTest}-btn`"
      >
        <OTooltip :content="block ? refBlockText(t, block) : t('secrets.ref.useSecret')" />
        <template v-if="block" #unavailable-reason>{{ refBlockText(t, block) }}</template>
      </OButton>
    </template>

    <div v-if="mode === 'list'" class="flex flex-col" :data-test="`${dataTest}-list`">
      <div class="border-border-subtle border-b p-2">
        <OSearchInput
          v-model="query"
          size="sm"
          :placeholder="t('secrets.ref.search')"
          :data-test="`${dataTest}-search`"
        />
      </div>
      <p
        v-if="!dest"
        class="text-text-secondary border-border-subtle m-0 border-b px-3 py-2 text-xs"
        :data-test="`${dataTest}-incomplete`"
      >
        {{ uncheckedHint ?? t("secrets.ref.incomplete") }}
      </p>

      <div class="max-h-72 overflow-y-auto">
        <div v-if="list.isPending.value" class="flex justify-center p-4">
          <OSpinner size="sm" />
        </div>
        <p
          v-else-if="listFailure"
          class="text-text-secondary m-0 px-3 py-4 text-sm"
          :data-test="`${dataTest}-failed`"
        >
          {{ listFailure }}
        </p>
        <p
          v-else-if="!rows.length"
          class="text-text-secondary m-0 px-3 py-4 text-sm"
          :data-test="`${dataTest}-empty`"
        >
          {{ query.trim() ? t("secrets.ref.noMatch") : t("secrets.ref.empty") }}
        </p>
        <OButton
          v-for="row in rows"
          :key="row.secret.id"
          variant="ghost"
          size="md"
          block
          :disabled="!!row.block"
          focusable-unavailable
          class="border-border-subtle h-auto justify-start gap-3 rounded-none border-b px-3 py-2 text-start"
          :data-test="`${dataTest}-row-${row.secret.name}`"
          @click="pick(row.secret.name)"
        >
          <OIcon name="key" size="sm" class="text-text-secondary shrink-0" />
          <span class="flex min-w-0 flex-1 flex-col">
            <OTruncatedText
              class="font-mono text-sm"
              :class="row.block ? 'text-text-muted' : 'text-text-heading'"
              >{{ row.secret.name }}</OTruncatedText
            >
            <OTruncatedText v-if="row.secret.description" class="text-text-secondary text-xs">{{
              row.secret.description
            }}</OTruncatedText>
          </span>
          <span
            class="shrink-0 text-end text-xs"
            :class="row.block ? 'text-status-warning-text' : 'text-text-secondary'"
            :data-test="`${dataTest}-row-${row.secret.name}-note`"
            >{{ row.note }}</span
          >
          <template v-if="row.block" #unavailable-reason>{{ row.note }}</template>
        </OButton>
      </div>

      <OButton
        v-if="!storeDisabled"
        variant="ghost-primary"
        size="sm"
        icon-left="add"
        class="m-1 justify-start"
        :data-test="`${dataTest}-new`"
        @click="startCreate"
      >
        {{ t("secrets.ref.newSecret") }}
      </OButton>
    </div>

    <OForm v-else :form="form" class="flex flex-col gap-4 p-3" :data-test="`${dataTest}-create`">
      <p v-if="createError" class="text-input-error-text m-0 text-xs">{{ createError }}</p>
      <OFormInput
        name="name"
        required
        autocomplete="off"
        :label="t('secrets.drawer.name')"
        :help-text="t('secrets.drawer.nameHelp')"
        :data-test="`${dataTest}-create-name`"
      />
      <OFormInput
        name="value"
        type="password"
        revealable
        required
        autocomplete="new-password"
        :label="t('secrets.drawer.value')"
        :help-text="t('secrets.ref.valueHelp')"
        :data-test="`${dataTest}-create-value`"
      />
      <OFormTagInput
        name="allowed_hosts"
        required
        :label="t('secrets.drawer.hosts')"
        :placeholder="t('secrets.drawer.hostsPlaceholder')"
        :help-text="dest ? t('secrets.ref.hostsFromUrl') : t('secrets.drawer.hostsHelp')"
        :data-test="`${dataTest}-create-hosts`"
      />
      <p class="text-text-secondary m-0 text-xs">{{ t("secrets.ref.createPersists") }}</p>
      <div class="flex justify-end gap-2">
        <OButton
          variant="outline"
          size="sm-action"
          :data-test="`${dataTest}-create-back`"
          @click="mode = 'list'"
          >{{ t("common.back") }}</OButton
        >
        <OButton
          variant="primary"
          size="sm-action"
          type="submit"
          :data-test="`${dataTest}-create-save`"
          >{{ t("secrets.ref.createAndUse") }}</OButton
        >
      </div>
    </OForm>
  </OPopover>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";

import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OFormTagInput from "@/lib/forms/TagInput/OFormTagInput.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import config from "@/aws-exports";
import { useOrgId } from "@/composables/query/useOrgId";
import type { SecretItem } from "@/services/secrets";
import { createSecretMutation, secretsListQuery } from "@/services/secrets.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  isForbidden,
  isStoreDisabled,
  matchesSearch,
  storeFailure,
} from "@/views/Secrets/secretStore";
import {
  destinationLabel,
  refBlockText,
  rowBlock,
  rowBlockText,
  urlDestination,
  type Destination,
  type RefBlock,
  type RowBlock,
} from "./secretRefs";
import { makeQuickSecretSchema, type QuickSecretForm } from "./SecretQuickCreate.schema";

const props = withDefaults(
  defineProps<{
    /** The URL the value is sent to; empty or partial means compatibility is not checked yet. */
    destinationUrl?: string;
    /** A non-URL target (e.g. SSH `host:port`); when set it wins over `destinationUrl`. */
    destination?: Destination | null;
    /** Replaces the "enter a destination" line where no single destination exists. */
    uncheckedHint?: I18nText;
    /** Why a ref can't go into the field right now; disables the key button. */
    block?: RefBlock | null;
    /** Prefills the name of a secret created from the popover. */
    suggestedName?: string;
    dataTest: string;
  }>(),
  {
    destinationUrl: "",
    destination: undefined,
    block: null,
    suggestedName: "",
    uncheckedHint: undefined,
  },
);

const emit = defineEmits<{
  /** A secret was chosen or created; the field inserts its ref. */
  (_e: "pick", _name: string): void;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const open = ref(false);
const mode = ref<"list" | "create">("list");
const query = ref("");
const createError = ref<I18nText | null>(null);

const available = computed(() => config.isEnterprise === "true");
const list = useQuery(() =>
  Object.assign(secretsListQuery(orgId.value), { enabled: open.value && !!orgId.value }),
);
const create = useMutation(() => createSecretMutation(orgId.value));

const dest = computed(() =>
  props.destination !== undefined ? props.destination : urlDestination(props.destinationUrl),
);
const storeDisabled = computed(() => isStoreDisabled(list.error.value));
const listFailure = computed<I18nText | null>(() => {
  const err = list.error.value;
  if (!err) return null;
  if (isStoreDisabled(err)) return t("secrets.ref.error.storeDisabled");
  // No list right and an empty store look the same once the server filters, so a 403 reads as empty.
  if (isForbidden(err)) return t("secrets.ref.empty");
  return t("secrets.ref.loadFailed");
});

interface Row {
  secret: SecretItem;
  block: RowBlock;
  note: I18nText;
}

const rows = computed<Row[]>(() => {
  const host = dest.value ? destinationLabel(dest.value) : "";
  return (list.data.value ?? [])
    .filter((s) => matchesSearch(query.value, [s.name, s.description]))
    .map((secret) => {
      const block = rowBlock(secret, dest.value);
      const note: I18nText = block
        ? rowBlockText(t, block, host)
        : dest.value
          ? t("secrets.ref.row.allows", { host: raw(host) })
          : raw(secret.allowed_hosts.join(", "));
      return { secret, block, note };
    })
    .sort((a, b) => Number(!!a.block) - Number(!!b.block));
});

const form = useOForm<QuickSecretForm>({
  defaultValues: { name: "", description: "", value: "", allowed_hosts: [] },
  schema: makeQuickSecretSchema(t, { withValue: true }),
  onSubmit: submitCreate,
});

function pick(name: string) {
  emit("pick", name);
  open.value = false;
}

function startCreate() {
  createError.value = null;
  form.reset({
    name: props.suggestedName,
    description: "",
    value: "",
    allowed_hosts: dest.value ? [destinationLabel(dest.value)] : [],
  });
  mode.value = "create";
}

async function submitCreate(v: QuickSecretForm) {
  createError.value = null;
  const name = v.name.trim();
  try {
    await create.mutateAsync({
      name,
      description: v.description.trim(),
      allowed_hosts: v.allowed_hosts.map((h) => h.trim()).filter(Boolean),
      local: { value: v.value },
    });
    toast({ variant: "success", message: t("secrets.saved", { name: raw(name) }) });
    pick(name);
  } catch (err) {
    const f = storeFailure(err);
    createError.value =
      f.code === "secret_name_taken"
        ? t("secrets.errors.nameTaken")
        : f.status === 403
          ? t("secrets.errors.forbiddenLead")
          : t("secrets.errors.saveFailed");
  } finally {
    create.reset();
  }
}

// Each open starts on the list, and a closed popover drops a typed value.
watch(open, (isOpen) => {
  if (isOpen) return;
  mode.value = "list";
  query.value = "";
  form.reset({ name: "", description: "", value: "", allowed_hosts: [] });
});

defineExpose({ open, mode, rows, form, startCreate, pick });
</script>
