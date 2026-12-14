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

<!-- A new alert has no id, so the section holds one AutoResolve for its save; a saved alert's rows write at once. -->
<template>
  <AlertFormSection
    id="autoresolve"
    :title="t('alerts.sections.autoresolve.title')"
    :help="t('alerts.sections.autoresolve.help')"
    :locked-text="lockedText"
  >
    <template #tools>
      <span class="flex items-center gap-2">
        <span
          v-if="note"
          class="text-text-secondary text-xs"
          data-test="alert-autoresolve-section-note"
        >
          {{ note }}
        </span>
        <BetaBadge stage="alpha" />
      </span>
    </template>

    <div class="flex flex-col gap-3 pt-3" data-snap-stop data-test="alert-autoresolve-section">
      <template v-if="alertId">
        <div
          v-if="notSaved"
          class="border-border-default rounded-surface flex flex-col gap-2 border border-dashed p-3"
          data-test="alert-autoresolve-section-not-saved"
        >
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span class="text-text-heading font-semibold wrap-anywhere">
              {{ notSaved.pending.name ?? name }}
            </span>
            <OTag variant="error-soft" size="sm">
              {{ t("alerts.autoresolve.form.notSaved") }}
            </OTag>
          </div>
          <OInlineNotice
            variant="error"
            wrap
            :text="notSaved.refusal"
            data-test="alert-autoresolve-section-not-saved-refusal"
          />
          <div class="flex flex-wrap items-center gap-2">
            <OButton
              variant="outline"
              size="sm"
              data-test="alert-autoresolve-section-edit-retry"
              @click="editAndRetry"
            >
              {{ t("alerts.autoresolve.form.editAndRetry") }}
            </OButton>
            <OButton
              variant="ghost"
              size="sm"
              data-test="alert-autoresolve-section-discard"
              @click="notSaved = null"
            >
              {{ t("alerts.autoresolve.form.discard") }}
            </OButton>
          </div>
        </div>
        <AlertAutoResolveBlock
          ref="block"
          :alert="target"
          can-act
          :not-attached="notAttached"
          :retrying="drawer?.retrying"
          @use-saved="openDrawer({ mode: 'pick' })"
          @swap="(saved) => openDrawer({ mode: 'pick', swapping: saved })"
          @edit="(saved) => openDrawer({ mode: 'edit', saved })"
          @retry="drawer?.retry()"
        />
        <div v-if="block?.canAdd || block?.adding" class="flex justify-end">
          <OButton
            variant="primary"
            size="sm-action"
            :loading="block?.adding"
            data-test="alert-autoresolve-section-add"
            @click="block?.add()"
          >
            {{ t("common.add") }}
          </OButton>
        </div>
      </template>

      <div
        v-else-if="pending.saved"
        class="border-border-default rounded-surface flex flex-col gap-2 border border-dashed p-3"
        data-test="alert-autoresolve-section-pick"
      >
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            class="text-text-heading font-semibold wrap-anywhere"
            data-test="alert-autoresolve-section-pick-name"
          >
            {{ pending.saved.name }}
          </span>
          <OTag variant="primary-soft" size="sm">
            {{ t("alerts.autoresolve.form.attachesOnSave") }}
          </OTag>
          <span class="ms-auto flex shrink-0 items-center gap-2">
            <OButton
              variant="outline"
              size="xs"
              data-test="alert-autoresolve-section-pick-change"
              @click="openDrawer({ mode: 'pick' })"
            >
              {{ t("alerts.autoresolve.form.change") }}
            </OButton>
            <OButton
              variant="ghost"
              size="icon-xs-sq"
              icon-left="close"
              :aria-label="t('alerts.autoresolve.form.dropPick', { name: raw(pending.saved.name) })"
              data-test="alert-autoresolve-section-pick-drop"
              @click="pending = noAlertAutoResolvePending()"
            />
          </span>
        </div>
        <div class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span>{{ linkStartsText(null, target, t) }}</span>
          <span aria-hidden="true">·</span>
          <span>{{ t("autoresolve.saved.field.connections") }}</span>
          <OTag
            v-for="connection in pending.saved.connections"
            :key="connection.id"
            variant="default-soft"
            size="sm"
            class="max-w-full"
            :label="raw(connection.name)"
            data-test="alert-autoresolve-section-pick-mcp"
          />
        </div>
        <span class="text-text-secondary text-xs wrap-anywhere">
          {{ t("alerts.autoresolve.form.attachedAs", { email: raw(email) }) }}
        </span>
      </div>

      <AlertAutoResolveAddBox
        v-else
        ref="addBox"
        v-model:goal="goal"
        v-model:connection-ids="connectionIds"
        v-model:name="customName"
        :alert="target"
        deferred
        @use-saved="openDrawer({ mode: 'pick' })"
      />
    </div>

    <AlertAutoResolveDrawer
      ref="drawer"
      v-model:open="drawerOpen"
      v-model:not-attached="notAttached"
      :alert="drawerAlert"
      :entry="entry"
      @pick="onPick"
    />
  </AlertFormSection>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation } from "@tanstack/vue-query";
import { isEqual } from "lodash-es";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import BetaBadge from "@/components/common/BetaBadge.vue";
import AlertAutoResolveAddBox from "@/components/alerts/AlertAutoResolveAddBox.vue";
import AlertAutoResolveBlock from "@/components/alerts/AlertAutoResolveBlock.vue";
import AlertAutoResolveDrawer from "@/components/alerts/AlertAutoResolveDrawer.vue";
import AlertFormSection from "@/components/alerts/AlertFormSection.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import type { AutoResolveSaved } from "@/services/autoresolve";
import { addAutoResolveSavedTriggerMutation } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  holdAutoResolveNotSaved,
  linkStartsText,
  noAlertAutoResolvePending,
  takeAutoResolveNotSaved,
  type AlertAutoResolveDrawerEntry,
  type AlertAutoResolveNotAttached,
  type AlertAutoResolveNotSaved,
  type AlertAutoResolvePending,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import { savedRefusal } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  /** The saved alert's id; empty on a new alert, which has none until its save. */
  alertId: string;
  name: string;
  /** What the server holds on a saved alert, where it decides; the form's value on a new one. */
  createsIncident: boolean;
  /** A real-time, anomaly or composite alert, which cannot start an AutoResolve. */
  unsupported: boolean;
  lockedText?: I18nText;
}>();

/** What a new alert's save will write, kept in the form so its draft keeps it. */
const pending = defineModel<AlertAutoResolvePending>("pending", { required: true });

const { t } = useI18nTyped();
const store = useStore();
const orgId = useOrgId();

const target = computed<AlertAutoResolveTarget>(() => ({
  id: props.alertId,
  name: props.name,
  creates_incident: props.createsIncident,
  unsupported: props.unsupported,
}));
// The drawer names the alert in its sentences, and a new alert may not have a name yet.
const drawerAlert = computed(() => ({
  ...target.value,
  name: props.name || t("alerts.autoresolve.form.thisAlert"),
}));
const email = computed(() => String(store.state.userInfo?.email ?? ""));

// The box remembers the last MCPs by itself; only a typed fix is the person's edit of the form.
const goal = ref(pending.value.goal);
const connectionIds = ref([...pending.value.connectionIds]);
const customName = ref(pending.value.name);
watch([goal, connectionIds, customName], () => {
  if (props.alertId || pending.value.saved) return;
  const typed: AlertAutoResolvePending = goal.value.trim()
    ? {
        goal: goal.value,
        connectionIds: [...connectionIds.value],
        name: customName.value,
        saved: null,
      }
    : noAlertAutoResolvePending();
  if (!isEqual(typed, pending.value)) pending.value = typed;
});

const addBox = ref<InstanceType<typeof AlertAutoResolveAddBox> | null>(null);
const block = ref<InstanceType<typeof AlertAutoResolveBlock> | null>(null);
const drawer = ref<InstanceType<typeof AlertAutoResolveDrawer> | null>(null);

const drawerOpen = ref(false);
const entry = ref<AlertAutoResolveDrawerEntry>({ mode: "pick" });
const openDrawer = (next: AlertAutoResolveDrawerEntry) => {
  entry.value = next;
  drawerOpen.value = true;
};

// One AutoResolve waits for a new alert's save, so a pick replaces what was typed.
const onPick = (saved: AutoResolveSaved) => {
  goal.value = "";
  customName.value = null;
  pending.value = {
    ...noAlertAutoResolvePending(),
    saved: {
      id: saved.id,
      name: saved.name,
      connections: saved.connections.map(({ id, name }) => ({ id, name })),
    },
  };
};

const notSaved = ref<AlertAutoResolveNotSaved | null>(null);
const notAttached = ref<AlertAutoResolveNotAttached | null>(null);
watch(
  () => props.alertId,
  (id) => {
    const held = id ? takeAutoResolveNotSaved(id) : null;
    if (!held) return;
    // A pick only needs its attach again, which the rows offer as Retry.
    if (held.pending.saved)
      notAttached.value = { saved: held.pending.saved, refusal: held.refusal };
    else notSaved.value = held;
  },
  { immediate: true },
);

const editAndRetry = () => {
  if (!notSaved.value) return;
  block.value?.fill(notSaved.value.pending);
  notSaved.value = null;
};

const attach = useMutation(() => addAutoResolveSavedTriggerMutation(orgId.value));

/** Writes what the form holds for the alert its save just created; the sentence of a refusal, else null. */
const saveWithAlert = async (alertId: string): Promise<I18nText | null> => {
  const held: AlertAutoResolvePending = {
    ...pending.value,
    connectionIds: [...pending.value.connectionIds],
    saved: pending.value.saved && { ...pending.value.saved },
  };
  let refusal: I18nText | null = null;
  if (held.saved) {
    try {
      await attach.mutateAsync({ id: held.saved.id, alertId, kind: "alert" });
    } catch (err) {
      refusal = savedRefusal(err, t);
    }
  } else {
    const result = await addBox.value?.add(alertId);
    if (result && "refusal" in result) refusal = result.refusal;
  }
  if (refusal) holdAutoResolveNotSaved({ alertId, pending: held, refusal });
  return refusal;
};

const saveLine = computed<I18nText | null>(() => {
  if (props.alertId) return null;
  if (pending.value.saved) {
    return t("alerts.autoresolve.form.footerAttaches", { name: raw(pending.value.saved.name) });
  }
  // Only what Save will write: a fix still missing its MCP holds Save instead.
  return addBox.value?.canAdd
    ? t("alerts.autoresolve.form.footerSaves", { name: raw(addBox.value.name) })
    : null;
});

const note = computed<I18nText | null>(() => {
  if (props.alertId) return t("alerts.autoresolve.drawer.subtitle");
  return saveLine.value ? t("alerts.autoresolve.form.savesWithAlert") : null;
});

defineExpose({
  saveWithAlert,
  /** A typed fix that cannot be written as it stands holds the alert's Save; the box says why. */
  holdsSave: () => !props.alertId && !pending.value.saved && !!addBox.value?.problem(),
  /** What the alert's Save also writes, for the line beside it; null when nothing. */
  saveLine,
  /** The section in a few words, for the section list. */
  summary: computed<I18nText>(
    () => saveLine.value ?? note.value ?? t("alerts.sections.autoresolve.none"),
  ),
  /** A save left something here unwritten, so the form opens on this section. */
  needsLook: computed(() => !!notSaved.value || !!notAttached.value),
});
</script>
