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
  <section class="flex flex-col gap-3" data-test="alert-autoresolve-add">
    <p class="text-text-secondary m-0 text-xs" data-test="alert-autoresolve-add-lead">
      {{ t("alerts.autoresolve.add.lead") }}
    </p>

    <div v-if="blocked" class="flex flex-col items-start gap-2">
      <p class="text-text-body m-0 text-sm" data-test="alert-autoresolve-add-state">
        {{ blockedText }}
      </p>
      <div
        v-if="blocked === 'slackUnavailable' || blocked === 'noMcps'"
        class="flex flex-wrap items-center gap-2"
      >
        <OButton
          v-if="blocked === 'slackUnavailable'"
          variant="outline"
          size="sm-action"
          data-test="alert-autoresolve-add-open-autoresolve"
          @click="openAutoResolve"
        >
          {{ t("alerts.autoresolve.state.openAutoResolve") }}
        </OButton>
        <template v-else>
          <OButton
            v-if="isAdmin"
            variant="outline"
            size="sm-action"
            data-test="alert-autoresolve-add-mcp"
            @click="openToolsets"
          >
            {{ t("autoresolve.goalBox.addConnection") }}
          </OButton>
          <OButton
            variant="ghost-primary"
            size="sm"
            data-test="alert-autoresolve-add-use-saved"
            @click="emit('use-saved')"
          >
            {{ t("alerts.autoresolve.add.useSaved") }}
          </OButton>
        </template>
      </div>
    </div>

    <OSkeleton
      v-else-if="summary.isPending.value"
      class="h-24 w-full"
      data-test="alert-autoresolve-add-loading"
    />

    <OInlineNotice
      v-else-if="summary.isError.value"
      variant="error"
      wrap
      :text="savedRefusal(summary.error.value, t)"
      data-test="alert-autoresolve-add-load-error"
    />

    <template v-else>
      <OTextarea
        v-model="goal"
        autogrow
        :min-rows="3"
        :max-rows="10"
        :aria-label="t('alerts.autoresolve.add.goalLabel')"
        :placeholder="t('alerts.autoresolve.add.placeholder')"
        :disabled="busy"
        data-test="alert-autoresolve-add-goal"
      />
      <AutoResolveConnectionPicker
        :model-value="connectionIds"
        :connections="offered"
        :max="maxConnections"
        :label="t('autoresolve.saved.field.connections')"
        hide-label
        inline-chips
        :disabled="busy"
        :help="typed ? connectionLimitText(connectionIds.length, maxConnections, t) : null"
        test-prefix="alert-autoresolve-add"
        @update:model-value="onPick"
      >
        <template #beside>
          <OButton
            variant="ghost-primary"
            size="sm"
            class="ms-auto shrink-0 max-md:ms-0"
            :disabled="busy"
            data-test="alert-autoresolve-add-use-saved"
            @click="emit('use-saved')"
          >
            {{ t("alerts.autoresolve.add.useSaved") }}
          </OButton>
        </template>
      </AutoResolveConnectionPicker>

      <div
        v-if="!typed"
        class="flex flex-wrap items-center gap-2"
        data-test="alert-autoresolve-add-suggestions"
      >
        <span class="text-text-secondary text-xs">{{ t("alerts.autoresolve.add.try") }}</span>
        <OButton
          v-for="suggestion in suggestions"
          :key="suggestion"
          variant="outline"
          size="sm"
          data-test="alert-autoresolve-add-suggestion"
          @click="goal = suggestion"
        >
          {{ suggestion }}
        </OButton>
      </div>

      <OBanner
        v-else-if="runner"
        variant="warning"
        dense
        data-test="alert-autoresolve-add-only-one"
      >
        <span class="wrap-anywhere">
          {{ t("alerts.autoresolve.add.onlyOne", { name: raw(runner.name) }) }}
        </span>
        <template #footer>
          <div class="flex flex-wrap items-center gap-2">
            <OButton
              variant="primary"
              size="sm"
              :disabled="!ready"
              :loading="busy"
              data-test="alert-autoresolve-add-swap-instead"
              @click="swapInstead"
            >
              {{ t("alerts.autoresolve.add.swapInstead") }}
            </OButton>
            <OButton
              variant="outline"
              size="sm"
              :disabled="busy"
              data-test="alert-autoresolve-add-cancel"
              @click="reset"
            >
              {{ t("common.cancel") }}
            </OButton>
          </div>
        </template>
      </OBanner>

      <div v-else-if="ready" class="flex flex-col gap-1">
        <i18n-t
          :keypath="
            alert.creates_incident
              ? 'alerts.autoresolve.add.lineIncident'
              : 'alerts.autoresolve.add.line'
          "
          tag="div"
          scope="global"
          class="text-status-info-text text-sm wrap-anywhere"
          data-test="alert-autoresolve-add-line"
        >
          <template #name>
            <span v-if="renaming" class="inline-block w-64 max-w-full align-middle">
              <OInput
                ref="nameField"
                v-model="nameDraft"
                size="sm"
                :input-attrs="{ maxlength: NAME_MAX }"
                :error="!!nameError"
                :aria-label="t('alerts.autoresolve.add.nameLabel')"
                data-test="alert-autoresolve-add-name-input"
                @keydown="onNameKeydown"
                @blur="keepName"
              />
            </span>
            <span v-else class="font-semibold" data-test="alert-autoresolve-add-name">{{
              name
            }}</span>
          </template>
          <template #rename>
            <OButton
              v-if="!renaming"
              variant="link"
              :disabled="busy"
              data-test="alert-autoresolve-add-rename"
              @click="startRename"
            >
              {{ t("alerts.autoresolve.add.rename") }}
            </OButton>
          </template>
        </i18n-t>
        <OInlineNotice
          v-if="nameError"
          variant="error"
          wrap
          :text="nameError"
          data-test="alert-autoresolve-add-name-error"
        />
      </div>

      <OInlineNotice
        v-if="refusal"
        variant="error"
        wrap
        :text="refusal"
        data-test="alert-autoresolve-add-refusal"
      />
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import AutoResolveConnectionPicker from "@/components/autoresolve/AutoResolveConnectionPicker.vue";
import { NAME_MAX } from "@/components/autoresolve/AutoResolveSavedForm.schema";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorStatus,
  DEFAULT_MAX_CONNECTIONS,
  type AutoResolveSaved,
} from "@/services/autoresolve";
import {
  autoresolveSavedListQuery,
  autoresolveSummaryQuery,
  createAutoResolveSavedMutation,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  alertAutoResolveBlocked,
  incidentRunner,
  linkForAlert,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import {
  connectionLimitText,
  nameFromGoal,
  noMcpsText,
  savedRefusal,
  toolsetsRoute,
} from "@/utils/autoresolve/autoresolveText";
import { isOrgAdmin } from "@/utils/orgAdmin";
import { useLocalAutoResolveMcps } from "@/utils/storage";

const props = defineProps<{ alert: AlertAutoResolveTarget }>();

const emit = defineEmits<{
  /** The person wants to pick a saved AutoResolve instead of typing one. */
  "use-saved": [];
  added: [saved: AutoResolveSaved];
}>();

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const orgId = useOrgId();

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const savedAll = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value), { enabled: !!orgId.value }),
);
const attached = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value, props.alert.id), {
    enabled: !!orgId.value && !!props.alert.id,
  }),
);

const blocked = computed(() => alertAutoResolveBlocked(props.alert, summary.data.value));
const isAdmin = computed(() => isOrgAdmin(store.state));
const blockedText = computed<I18nText | null>(() => {
  switch (blocked.value) {
    case "unsupported":
      return t("alerts.autoresolve.state.unsupported");
    case "region":
      return t("alerts.autoresolve.state.region");
    case "slackUnavailable":
      return t("alerts.autoresolve.state.slackUnavailable");
    case "noSlackChannel":
      return t("autoresolve.saved.noSlackChannel");
    case "noMcps":
      return noMcpsText(t, isAdmin.value && !summary.data.value?.connections.length);
    default:
      return null;
  }
});

const offered = computed(() =>
  (summary.data.value?.connections ?? []).filter((c) => c.can_approve && !c.removed),
);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);

const goal = defineModel<string>("goal", { default: "" });
const connectionIds = defineModel<string[]>("connectionIds", { default: () => [] });
/** The name the person gave it; null while it follows the alert's name. */
const customName = defineModel<string | null>("name", { default: null });

const typed = computed(() => !!goal.value.trim());
const suggestions = computed(() => [
  t("alerts.autoresolve.add.suggestion.cause"),
  t("alerts.autoresolve.add.suggestion.rollback"),
  t("alerts.autoresolve.add.suggestion.restart"),
]);

const mcpsKey = computed(() => {
  const email = store.state.userInfo?.email;
  return email && orgId.value ? `o2:alertAutoResolveMcps:${email}:${orgId.value}` : null;
});

// The last choice of this person in this org, else the only MCP; a choice the org lost is dropped.
watch(
  () => offered.value.map((c) => c.id),
  (ids) => {
    if (!summary.data.value) return;
    const kept = connectionIds.value.filter((id) => ids.includes(id));
    if (kept.length) {
      if (kept.length !== connectionIds.value.length) connectionIds.value = kept;
      return;
    }
    const last = mcpsKey.value ? (useLocalAutoResolveMcps(mcpsKey.value)?.value ?? []) : [];
    const remembered = Array.isArray(last) ? last.filter((id) => ids.includes(id)) : [];
    connectionIds.value = remembered.length ? remembered : ids.length === 1 ? [ids[0]] : [];
  },
  { immediate: true },
);

const onPick = (ids: string[]) => {
  connectionIds.value = ids;
  if (mcpsKey.value) useLocalAutoResolveMcps(mcpsKey.value, ids);
};

const taken = computed(() => (savedAll.data.value ?? []).map((saved) => saved.name));
const name = computed(() => customName.value ?? nameFromGoal(props.alert.name, taken.value));

const renaming = ref(false);
const nameDraft = ref("");
const nameError = ref<I18nText | null>(null);
const nameField = ref<{ focus: () => void } | null>(null);

const startRename = async () => {
  nameDraft.value = name.value;
  renaming.value = true;
  await nextTick();
  nameField.value?.focus();
};

const keepName = () => {
  if (!renaming.value) return;
  renaming.value = false;
  const kept = nameDraft.value.trim();
  if (!kept || kept === name.value) return;
  customName.value = kept;
  nameError.value = null;
};

const onNameKeydown = (event: KeyboardEvent) => {
  if (event.isComposing) return;
  if (event.key === "Enter") {
    // Enter keeps the name; it must not also submit a form the box sits in.
    event.preventDefault();
    keepName();
  } else if (event.key === "Escape") {
    // Escape belongs to the field, so the drawer around it stays open.
    event.preventDefault();
    event.stopPropagation();
    renaming.value = false;
  }
};

const create = useMutation(() => createAutoResolveSavedMutation(orgId.value));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));
const busy = computed(() => create.isPending.value || remove.isPending.value);
const refusal = ref<I18nText | null>(null);

// DR-7: an alert that opens incidents runs one AutoResolve, so a second one can only replace it.
const runner = computed(() => incidentRunner(attached.data.value ?? [], props.alert));
const ready = computed(
  () =>
    !blocked.value &&
    typed.value &&
    connectionIds.value.length > 0 &&
    connectionIds.value.length <= maxConnections.value,
);
const canAdd = computed(() => ready.value && !runner.value && !busy.value);

const reset = () => {
  goal.value = "";
  customName.value = null;
  renaming.value = false;
  nameError.value = null;
  refusal.value = null;
};

const createAttached = async () => {
  try {
    const view = await create.mutateAsync({
      name: name.value,
      goal: goal.value.trim(),
      connection_ids: [...connectionIds.value],
      triggers: [{ alert_id: props.alert.id, kind: "alert" }],
      from_run_id: null,
    });
    productAnalytics.track("autoresolve_saved", { from_run: false });
    reset();
    emit("added", view);
  } catch (err) {
    // On an alert that opens no incidents, the only 409 a new AutoResolve gets is its name.
    if (autoresolveErrorStatus(err) === 409 && !props.alert.creates_incident) {
      nameError.value = savedRefusal(err, t);
    } else refusal.value = savedRefusal(err, t);
  }
};

const add = async () => {
  if (!canAdd.value) return;
  keepName();
  refusal.value = null;
  nameError.value = null;
  if (customName.value !== null && taken.value.includes(customName.value)) {
    nameError.value = t("alerts.autoresolve.add.nameTaken");
    return;
  }
  await createAttached();
};

const swapInstead = async () => {
  const old = runner.value;
  const link = old ? linkForAlert(old, props.alert.id) : null;
  if (!old || !link || !ready.value || busy.value) return;
  refusal.value = null;
  try {
    await remove.mutateAsync({ id: old.id, triggerId: link.id });
  } catch (err) {
    refusal.value = savedRefusal(err, t);
    return;
  }
  await createAttached();
};

const openAutoResolve = () =>
  void router.push({ name: "autoresolve", query: { org_identifier: orgId.value } });
const openToolsets = () => void router.push(toolsetsRoute(orgId.value));

defineExpose({ add, canAdd, adding: busy });
</script>
