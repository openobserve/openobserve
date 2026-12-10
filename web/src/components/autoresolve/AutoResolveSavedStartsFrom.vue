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
  <div class="flex flex-col gap-2" data-test="autoresolve-starts-from">
    <ul
      v-if="saved.triggers.length"
      class="divide-border-subtle border-border-subtle m-0 flex list-none flex-col divide-y border-y p-0"
    >
      <li
        v-for="link in saved.triggers"
        :key="link.id"
        class="flex items-center gap-3 py-2"
        :data-test="`autoresolve-starts-from-link-${link.id}`"
      >
        <!-- As wide as the switch, so the row of a deleted alert lines up with the others. -->
        <div class="flex w-7 shrink-0 items-center">
          <OSwitch
            v-if="link.alert_name !== null"
            :model-value="pending?.id === link.id ? pending.enabled : link.enabled"
            :aria-label="t('autoresolve.saved.startsFrom.switch', { alert: raw(link.alert_name) })"
            :disabled="busy || (!link.enabled && !!blocked)"
            off-tone="neutral"
            data-test="autoresolve-starts-from-switch"
            @update:model-value="(value) => onSwitch(link, value === true)"
          />
        </div>
        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              class="wrap-anywhere"
              :class="link.alert_name === null ? 'text-text-secondary' : 'text-text-heading'"
              data-test="autoresolve-starts-from-alert-name"
            >
              {{
                link.alert_name === null
                  ? t("autoresolve.saved.startsFrom.alertDeleted")
                  : link.alert_name
              }}
            </span>
            <OTag
              v-if="!link.enabled"
              variant="warning-soft"
              size="sm"
              data-test="autoresolve-starts-from-paused"
            >
              {{ t("autoresolve.saved.startsFrom.paused") }}
            </OTag>
            <OTag
              variant="default-soft"
              size="sm"
              :label="versionText(link.version_n, t)"
              data-test="autoresolve-starts-from-version"
            />
          </div>
          <span
            class="text-text-secondary text-xs wrap-anywhere"
            data-test="autoresolve-starts-from-line"
          >
            {{ linkLine(link) }}
          </span>
        </div>
        <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <template v-if="link.alert_name !== null">
            <OButton
              v-if="link.version_n < saved.version_n"
              variant="primary"
              size="sm"
              :disabled="busy"
              :aria-label="
                t('autoresolve.saved.startsFrom.useVersionFor', {
                  version: latestText,
                  alert: raw(link.alert_name),
                })
              "
              data-test="autoresolve-starts-from-use-latest"
              @click="onMove(link, saved.version_n)"
            >
              {{ t("autoresolve.saved.startsFrom.useVersion", { version: latestText }) }}
            </OButton>
            <ODropdown v-if="saved.version_n > 1" align="end">
              <template #trigger>
                <OButton
                  variant="outline"
                  size="sm"
                  icon-right="expand-more"
                  :disabled="busy"
                  :aria-label="
                    t('autoresolve.saved.startsFrom.changeVersionFor', {
                      alert: raw(link.alert_name),
                    })
                  "
                  data-test="autoresolve-starts-from-change-version"
                >
                  {{ t("autoresolve.saved.startsFrom.changeVersion") }}
                </OButton>
              </template>
              <ODropdownItem
                v-for="n in versions.filter((other) => other !== link.version_n)"
                :key="n"
                :data-test="`autoresolve-starts-from-version-option-${n}`"
                @select="onMove(link, n)"
              >
                {{ versionText(n, t) }}
              </ODropdownItem>
            </ODropdown>
          </template>
          <OButton
            variant="outline"
            size="sm"
            :disabled="busy"
            :aria-label="
              link.alert_name === null
                ? undefined
                : t('autoresolve.saved.startsFrom.removeAlert', { alert: raw(link.alert_name) })
            "
            data-test="autoresolve-starts-from-remove"
            @click="askRemove(link)"
          >
            {{ t("common.remove") }}
          </OButton>
        </div>
      </li>
    </ul>
    <span v-else data-test="autoresolve-starts-from-person">
      {{ t("autoresolve.saved.kind.person") }}
    </span>

    <div
      v-if="adding"
      class="flex flex-wrap items-start gap-2"
      data-test="autoresolve-starts-from-add-form"
    >
      <OSelect
        class="min-w-0 flex-1 md:max-w-96"
        :model-value="chosenAlert"
        :aria-label="t('autoresolve.saved.form.alert')"
        :placeholder="t('autoresolve.saved.form.alertPlaceholder')"
        :options="alertOptions"
        :loading="alerts.isPending.value"
        :help-text="alertsHelp"
        searchable
        data-test="autoresolve-starts-from-alert"
        @update:model-value="(id) => (chosenAlert = typeof id === 'string' ? id : '')"
      />
      <OButton
        variant="primary"
        size="sm-action"
        :disabled="!chosenAlert"
        :loading="add.isPending.value"
        data-test="autoresolve-starts-from-add-confirm"
        @click="onAdd"
      >
        {{ t("common.add") }}
      </OButton>
      <OButton
        variant="outline"
        size="sm-action"
        :disabled="add.isPending.value"
        data-test="autoresolve-starts-from-add-cancel"
        @click="closeAdd"
      >
        {{ t("common.cancel") }}
      </OButton>
    </div>
    <div v-else class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="add"
        :disabled="busy || !!blocked"
        :aria-describedby="blocked ? blockedId : undefined"
        data-test="autoresolve-starts-from-add"
        @click="adding = true"
      >
        {{ t("autoresolve.saved.startsFrom.add") }}
      </OButton>
      <span
        v-if="blocked"
        :id="blockedId"
        class="text-text-secondary text-xs"
        data-test="autoresolve-starts-from-blocked"
      >
        {{ blocked }}
      </span>
    </div>

    <OInlineNotice
      v-if="refusal"
      variant="error"
      wrap
      :text="refusal"
      data-test="autoresolve-starts-from-refusal"
    />
    <OBanner
      v-if="!saved.triggers_fire_here && saved.triggers.length"
      variant="info"
      dense
      :content="t('autoresolve.saved.regionNotice')"
      data-test="autoresolve-saved-region-notice"
    />

    <ConfirmDialog
      v-model="confirmRemove"
      :title="t('autoresolve.saved.startsFrom.removeTitle')"
      :message="removeMessage"
      :ok-label="t('common.remove')"
      ok-variant="destructive"
      focus-cancel
      @update:ok="onRemove"
      @update:cancel="confirmRemove = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { alertsListQuery } from "@/services/alerts.queries";
import {
  isForbidden,
  type AutoResolveSaved,
  type AutoResolveSavedTrigger,
} from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  removeAutoResolveSavedTriggerMutation,
  setAutoResolveSavedTriggerEnabledMutation,
  setAutoResolveSavedTriggerVersionMutation,
} from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { autoresolveTime, savedRefusal, versionText } from "@/utils/autoresolve/autoresolveText";
import { formatRelative } from "@/utils/formatters";

const props = defineProps<{
  saved: AutoResolveSaved;
  slackApprovalAvailable: boolean;
  /** The org chose the Slack channel its approvals are asked in. */
  hasSlackChannel: boolean;
}>();

const DATE_TIME = "MMM d, HH:mm";

const { t } = useI18nTyped();
const orgId = useOrgId();
const blockedId = useId();

const add = useMutation(() => addAutoResolveSavedTriggerMutation(orgId.value));
const setEnabled = useMutation(() => setAutoResolveSavedTriggerEnabledMutation(orgId.value));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));
const move = useMutation(() => setAutoResolveSavedTriggerVersionMutation(orgId.value));
const busy = computed(
  () =>
    add.isPending.value ||
    setEnabled.isPending.value ||
    remove.isPending.value ||
    move.isPending.value,
);

const refusal = ref<I18nText | null>(null);
const refuse = (err: unknown) => (refusal.value = savedRefusal(err, t));

// Attaching and resuming need the Slack approval; pausing and removing do not.
const blocked = computed<I18nText | null>(() => {
  if (!props.slackApprovalAvailable) return t("autoresolve.saved.slackUnavailable");
  return props.hasSlackChannel ? null : t("autoresolve.saved.noSlackChannel");
});

// Versions are numbered from 1 without gaps, so the latest number names them all.
const versions = computed(() =>
  Array.from({ length: props.saved.version_n }, (_, i) => props.saved.version_n - i),
);
const latestText = computed(() => versionText(props.saved.version_n, t));

const onMove = (link: AutoResolveSavedTrigger, versionN: number) => {
  refusal.value = null;
  move.mutate({ id: props.saved.id, triggerId: link.id, versionN }, { onError: refuse });
};

const linkLine = (link: AutoResolveSavedTrigger): I18nText => {
  const incident = link.kind === "incident";
  if (link.version_moved_by && link.version_moved_at_us) {
    const moved = {
      version: versionText(link.version_n, t),
      name: raw(link.version_moved_by),
      time: formatRelative(link.version_moved_at_us / 1000),
    };
    return incident
      ? t("autoresolve.saved.startsFrom.suggestedMoved", moved)
      : t("autoresolve.saved.startsFrom.whenFiresMoved", moved);
  }
  if (!link.approved_by || !link.approved_at_us) {
    return incident
      ? t("autoresolve.saved.startsFrom.suggested")
      : t("autoresolve.saved.startsFrom.whenFires");
  }
  const by = {
    name: raw(link.approved_by),
    time: autoresolveTime(link.approved_at_us, DATE_TIME),
  };
  return incident
    ? t("autoresolve.saved.startsFrom.suggestedBy", by)
    : t("autoresolve.saved.startsFrom.whenFiresBy", by);
};

// OSwitch follows its prop only when the prop changes, so a refused switch swings back through this.
const pending = ref<{ id: string; enabled: boolean } | null>(null);

const onSwitch = (link: AutoResolveSavedTrigger, enabled: boolean) => {
  refusal.value = null;
  pending.value = { id: link.id, enabled };
  setEnabled.mutate(
    { id: props.saved.id, triggerId: link.id, enabled },
    { onError: refuse, onSettled: () => (pending.value = null) },
  );
};

const removing = ref<AutoResolveSavedTrigger | null>(null);
const confirmRemove = ref(false);
const removeMessage = computed(() => {
  const alert = removing.value?.alert_name;
  return alert
    ? t("autoresolve.saved.startsFrom.removeMessage", { alert: raw(alert) })
    : t("autoresolve.saved.startsFrom.removeDeletedMessage");
});

const askRemove = (link: AutoResolveSavedTrigger) => {
  removing.value = link;
  confirmRemove.value = true;
};

const onRemove = () => {
  const link = removing.value;
  confirmRemove.value = false;
  if (!link) return;
  refusal.value = null;
  remove.mutate({ id: props.saved.id, triggerId: link.id }, { onError: refuse });
};

const adding = ref(false);
const chosenAlert = ref("");
const alerts = useQuery(() =>
  Object.assign(alertsListQuery(orgId.value, "", undefined, undefined, { silentForbidden: true }), {
    enabled: !!orgId.value && adding.value,
  }),
);
// A real-time alert cannot start an AutoResolve, and one alert is attached only once.
const alertOptions = computed(() => {
  const attached = new Set(props.saved.triggers.map((link) => link.alert_id));
  const rows = (alerts.data.value ?? []) as {
    alert_id: string;
    name: string;
    is_real_time?: boolean;
  }[];
  return rows
    .filter((a) => !a.is_real_time && !attached.has(a.alert_id))
    .map((a) => ({ label: raw(a.name), value: a.alert_id }));
});

const alertsHelp = computed<I18nText | undefined>(() => {
  if (alerts.error.value) {
    return isForbidden(alerts.error.value)
      ? t("autoresolve.saved.form.alertsForbidden")
      : t("autoresolve.saved.form.alertsFailed");
  }
  return alerts.data.value?.length === 0 ? t("autoresolve.saved.form.alertsNone") : undefined;
});

const closeAdd = () => {
  adding.value = false;
  chosenAlert.value = "";
};

const onAdd = () => {
  refusal.value = null;
  add.mutate(
    { id: props.saved.id, alertId: chosenAlert.value, kind: "alert" },
    { onSuccess: closeAdd, onError: refuse },
  );
};
</script>
