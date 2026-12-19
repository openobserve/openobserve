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
  <ODrawer
    :open="open"
    size="lg"
    :title="title"
    :sub-title="subTitle"
    title-data-test="alert-autoresolve-drawer-title"
    sub-title-data-test="alert-autoresolve-drawer-subtitle"
    :secondary-button-label="mode === 'list' ? t('common.close') : undefined"
    :primary-button-label="mode === 'list' && canAct ? t('common.add') : undefined"
    primary-button-data-test="alert-autoresolve-drawer-add"
    :primary-button-disabled="!block?.canTry"
    :primary-button-loading="block?.adding"
    data-test="alert-autoresolve-drawer"
    @update:open="(value) => emit('update:open', value)"
    @click:secondary="emit('update:open', false)"
    @click:primary="block?.add()"
  >
    <div v-if="!target" class="flex flex-col gap-2" data-test="alert-autoresolve-drawer-loading">
      <OSkeleton class="h-4 w-24" />
      <OSkeleton class="h-24 w-full" />
    </div>
    <template v-else>
      <!-- Kept mounted behind the other modes, so text typed in the box is there on the way back. -->
      <AlertAutoResolveBlock
        v-if="!entry"
        v-show="mode === 'list'"
        ref="block"
        :alert="target"
        :can-act="canAct"
        nested
        :not-attached="notAttached"
        :retrying="attach.isPending.value"
        @swap="openPicker"
        @edit="openEdit"
        @retry="retry"
      />
      <AlertAutoResolvePicker
        v-if="mode === 'pick'"
        :key="opened"
        :alert="target"
        :swapping="swapping"
        :busy="remove.isPending.value || attach.isPending.value"
        :refusal="pickRefusal"
        @attach="onAttach"
        @cancel="done"
        @back="done"
      />
      <AutoResolveSavedForm
        v-else-if="mode === 'edit' && editing"
        :key="editing.id"
        :saved="editing"
        :max-connections="maxConnections"
        @saved="done"
        @cancel="done"
      >
        <template #before-impact>
          <OInput
            :model-value="
              editingAlerts.hidden ? alertsList(editingAlerts, t) : editingAlerts.names.join(', ')
            "
            :label="t('autoresolve.saved.field.startsFrom')"
            :help-text="t('alerts.autoresolve.drawer.editStartsFromHint')"
            readonly
            data-test="alert-autoresolve-drawer-starts-from"
          />
        </template>
      </AutoResolveSavedForm>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import AlertAutoResolveBlock from "@/components/alerts/AlertAutoResolveBlock.vue";
import AlertAutoResolvePicker from "@/components/alerts/AlertAutoResolvePicker.vue";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { alertDetailQuery } from "@/services/alerts.queries";
import { DEFAULT_MAX_CONNECTIONS, type AutoResolveSaved } from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  autoresolveSummaryQuery,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  linkedAlerts,
  linkForAlert,
  type AlertAutoResolveDrawerEntry,
  type AlertAutoResolveNotAttached,
  type AlertAutoResolveTarget,
  type LinkedAlerts,
} from "@/utils/autoresolve/alertAutoResolve";
import { alertsList, savedRefusal } from "@/utils/autoresolve/autoresolveText";

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** A saved alert; without `creates_incident` the drawer reads it from the alert. */
    alert: Omit<AlertAutoResolveTarget, "creates_incident"> & {
      creates_incident?: boolean;
      folderId?: string;
    };
    /** The person may change the alert. */
    canAct?: boolean;
    /** Set by a host that shows the rows itself: the drawer opens on this and closes when it is done. */
    entry?: AlertAutoResolveDrawerEntry | null;
  }>(),
  { canAct: true, entry: null },
);

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

type Mode = "list" | "pick" | "edit";

const { t } = useI18nTyped();
const orgId = useOrgId();

// The alert list does not carry whether an alert opens incidents, so one read of the alert says.
const needsDetail = computed(
  () => props.alert.creates_incident === undefined && !props.alert.unsupported,
);
const detail = useQuery(() =>
  Object.assign(
    alertDetailQuery(orgId.value, props.alert.id, props.alert.folderId, { silentForbidden: true }),
    { enabled: props.open && needsDetail.value && !!orgId.value },
  ),
);
const target = computed<AlertAutoResolveTarget | null>(() => {
  if (needsDetail.value && detail.isPending.value) return null;
  return {
    id: props.alert.id,
    name: props.alert.name,
    unsupported: props.alert.unsupported,
    // An unread alert counts as one that opens none: the server still refuses a second runner.
    creates_incident: props.alert.creates_incident ?? detail.data.value?.creates_incident === true,
  };
});

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: props.open && !!orgId.value }),
);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);

const mode = ref<Mode>("list");
const swapping = ref<AutoResolveSaved | null>(null);
const editing = ref<AutoResolveSaved | null>(null);
const pickRefusal = ref<I18nText | null>(null);
/** A host that shows the rows binds this, so its list shows the pick that was not attached. */
const notAttached = defineModel<AlertAutoResolveNotAttached[]>("notAttached", {
  default: () => [],
});
const withoutPick = (id: string) => notAttached.value.filter((one) => one.saved.id !== id);
const block = ref<InstanceType<typeof AlertAutoResolveBlock> | null>(null);

const toList = () => {
  mode.value = "list";
  swapping.value = null;
  editing.value = null;
  pickRefusal.value = null;
};

/** Back to the rows: the drawer's own list, or the host's, which the closed drawer uncovers. */
const done = () => {
  if (props.entry) emit("update:open", false);
  else toList();
};

const openPicker = (old: AutoResolveSaved) => {
  pickRefusal.value = null;
  swapping.value = old;
  mode.value = "pick";
};

const openEdit = (saved: AutoResolveSaved) => {
  editing.value = saved;
  mode.value = "edit";
};

// Each opening by a host gets a fresh picker; the drawer's own list keeps one while it is open.
const opened = ref(0);

watch(
  () => [props.open, props.alert.id],
  () => {
    const entry = props.entry;
    if (!entry) {
      toList();
      // A host's closed drawer shows no list of its own, so what the host holds is not its to clear.
      if (props.open) notAttached.value = [];
      return;
    }
    // A closing drawer keeps what it shows until it is gone.
    if (!props.open) return;
    opened.value += 1;
    if (entry.mode === "edit") openEdit(entry.saved);
    else openPicker(entry.swapping);
  },
);

const editingAlerts = computed<LinkedAlerts>(() => {
  if (!editing.value) return { names: [], hidden: 0 };
  const here = linkForAlert(editing.value, props.alert.id)?.alert_name ?? props.alert.name;
  const others = linkedAlerts(editing.value, props.alert.id);
  return { names: [here, ...others.names], hidden: others.hidden };
});

const title = computed<I18nText>(() => {
  if (mode.value === "edit" && editing.value) {
    return t("alerts.autoresolve.drawer.editTitle", { name: raw(editing.value.name) });
  }
  if (mode.value === "pick" && swapping.value) {
    return t("alerts.autoresolve.drawer.swapTitle", { name: raw(swapping.value.name) });
  }
  return t("alerts.autoresolve.drawer.title", { alert: raw(props.alert.name) });
});
const subTitle = computed<I18nText>(() => {
  if (mode.value === "edit") {
    const count = editingAlerts.value.names.length + editingAlerts.value.hidden;
    return t("alerts.autoresolve.drawer.editSubtitle", { count }, count);
  }
  return mode.value === "pick"
    ? t("alerts.autoresolve.drawer.forAlert", { alert: raw(props.alert.name) })
    : t("alerts.autoresolve.drawer.subtitle");
});

const attach = useMutation(() => addAutoResolveSavedTriggerMutation(orgId.value));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));

const onAttach = async (pick: AutoResolveSaved, old: AutoResolveSaved | null) => {
  pickRefusal.value = null;
  const oldLink = old ? linkForAlert(old, props.alert.id) : null;
  if (old && oldLink) {
    try {
      await remove.mutateAsync({ id: old.id, triggerId: oldLink.id });
    } catch (err) {
      pickRefusal.value = savedRefusal(err, t);
      return;
    }
  }
  try {
    await attach.mutateAsync({ id: pick.id, alertId: props.alert.id, kind: "alert" });
    notAttached.value = withoutPick(pick.id);
  } catch (err) {
    const refusal = savedRefusal(err, t);
    if (old && oldLink) {
      // The old link is already gone: put it back so the alert keeps an AutoResolve.
      const back = { id: old.id, alertId: props.alert.id, kind: "alert" as const };
      const restored = await attach.mutateAsync(back).catch(() => null);
      if (!restored) {
        notAttached.value = [...withoutPick(pick.id), { saved: pick, refusal }];
        done();
        return;
      }
      // The link came back under a new id, which the next swap has to remove.
      if (swapping.value) swapping.value = restored;
    }
    // Nothing changed for the alert, so the picker says why.
    pickRefusal.value = refusal;
    return;
  }
  done();
};

const retry = async (failed: AlertAutoResolveNotAttached) => {
  try {
    await attach.mutateAsync({ id: failed.saved.id, alertId: props.alert.id, kind: "alert" });
    notAttached.value = withoutPick(failed.saved.id);
  } catch (err) {
    const refusal = savedRefusal(err, t);
    notAttached.value = notAttached.value.map((one) =>
      one.saved.id === failed.saved.id ? { saved: failed.saved, refusal } : one,
    );
  }
};

defineExpose({ retry, retrying: computed(() => attach.isPending.value) });
</script>
