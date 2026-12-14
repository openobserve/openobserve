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
    :title="t('autoresolve.missing.add', { mcp })"
    :primary-button-label="t('autoresolve.missing.dialogConfirm')"
    primary-button-data-test="autoresolve-add-connection-confirm"
    :primary-button-loading="add.isPending.value"
    :primary-button-disabled="impactUnknown"
    :secondary-button-label="t('common.cancel')"
    data-test="autoresolve-add-connection-dialog"
    @update:open="(value) => emit('update:open', value)"
    @click:primary="onAdd"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-4">
      <ODescriptionList label-width="narrow" dense>
        <ODescriptionItem
          v-if="run.autoresolve"
          :label="t('autoresolve.missing.dialogAutoResolve')"
        >
          <span class="wrap-anywhere">{{ run.autoresolve.name }}</span>
        </ODescriptionItem>
        <ODescriptionItem :label="t('autoresolve.missing.dialogConnection')">
          <span class="flex min-w-0 flex-col">
            <span class="text-text-heading font-semibold wrap-anywhere">{{ missing.name }}</span>
            <span
              v-if="description"
              class="text-text-secondary text-xs wrap-anywhere"
              data-test="autoresolve-add-connection-description"
            >
              {{ description }}
            </span>
          </span>
        </ODescriptionItem>
      </ODescriptionList>
      <p class="text-text-secondary m-0 text-xs">
        {{ t("autoresolve.missing.dialogThen", { mcp }) }}
      </p>
      <OBanner
        v-if="impact"
        variant="warning"
        dense
        role="status"
        class="wrap-anywhere"
        data-test="autoresolve-add-connection-impact"
      >
        <span class="font-semibold">{{ t("autoresolve.saved.impact.label") }}</span>
        {{ impact }}
      </OBanner>
      <OInlineNotice
        v-if="impactFailed"
        variant="error"
        wrap
        :text="impactFailed"
        :action-label="t('common.retry')"
        data-test="autoresolve-add-connection-impact-failed"
        @action="saved.refetch()"
      />
      <OInlineNotice
        v-if="failed"
        variant="error"
        wrap
        :text="failed"
        data-test="autoresolve-add-connection-refused"
      />
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorMessage,
  autoresolveForbiddenMessage,
  type AutoResolveMissingConnection,
  type AutoResolveRun,
} from "@/services/autoresolve";
import {
  addAutoResolveConnectionMutation,
  autoresolveSavedQuery,
} from "@/services/autoresolve.queries";
import { aiToolsetsQuery } from "@/services/ai_toolsets.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { savedImpactText, theMcps } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  open: boolean;
  run: AutoResolveRun;
  missing: AutoResolveMissingConnection;
}>();

const emit = defineEmits<{ "update:open": [value: boolean]; added: [] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const mcp = computed(() => theMcps([props.missing.name], t));

// The description is a nicety: a viewer who may not list connections still gets the dialog.
const toolsets = useQuery(() =>
  Object.assign(aiToolsetsQuery(orgId.value), { enabled: props.open && !!orgId.value }),
);
const description = computed(() => {
  const found = (toolsets.data.value?.toolsets ?? []).find(
    (ts: { id?: string }) => ts?.id === props.missing.connection_id,
  ) as { description?: string } | undefined;
  return found?.description?.trim() || "";
});

// The add also edits the saved AutoResolve the run came from, for every alert linked to it:
// it waits until those alerts are read again and named here.
const savedId = computed(() => props.run.autoresolve?.id ?? "");
const saved = useQuery(() =>
  Object.assign(autoresolveSavedQuery(orgId.value, savedId.value), {
    enabled: props.open && !!orgId.value && !!savedId.value,
    staleTime: 0,
  }),
);
const impact = computed(() => {
  const current = saved.data.value;
  if (!current || saved.isError.value) return null;
  const added = { id: props.missing.connection_id, name: props.missing.name };
  return savedImpactText(
    current,
    { name: current.name, goal: current.goal, connections: [...current.connections, added] },
    t,
  );
});
const impactUnknown = computed(
  () => !!savedId.value && (!saved.isSuccess.value || saved.isFetching.value),
);
const impactFailed = computed<I18nText | null>(() => {
  const error = saved.error.value;
  if (!savedId.value || !error || saved.isFetching.value) return null;
  return (
    raw(autoresolveForbiddenMessage(error) ?? autoresolveErrorMessage(error)) ||
    t("autoresolve.saved.loadFailed")
  );
});

const add = useMutation(() => addAutoResolveConnectionMutation(orgId.value));
const failed = ref<I18nText | null>(null);
watch(
  () => props.open,
  () => (failed.value = null),
);

const onAdd = () => {
  failed.value = null;
  add.mutate(
    { id: props.run.id, connectionId: props.missing.connection_id },
    {
      onSuccess: () => {
        productAnalytics.track("autoresolve_connection_added", { saved: !!props.run.autoresolve });
        emit("update:open", false);
        emit("added");
      },
      onError: (err: unknown) => {
        failed.value =
          raw(autoresolveErrorMessage(err)) ||
          t("autoresolve.missing.addFailed", { mcp: mcp.value });
      },
    },
  );
};
</script>
