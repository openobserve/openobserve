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

<!-- Where one entity's latest response stands, with the way on: the run, the case or the allowlist. -->
<template>
  <span
    class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
    data-test="autoresolve-entity-status"
    :data-test-value="entity.status"
  >
    <span class="flex min-w-0 items-center gap-1" :class="TONE_CLASS[status.tone]">
      <OIcon :name="status.icon" size="xs" class="shrink-0" />
      <i18n-t
        v-if="entity.status === 'elsewhere' && entity.home_incident_id"
        :keypath="elsewhereKey"
        tag="span"
        scope="global"
      >
        <template #state>{{ held?.text }}</template>
        <template #title>
          <RouterLink
            :to="caseLink(entity.home_incident_id)"
            class="text-text-link hover:underline"
            data-test="autoresolve-entity-status-case"
            >{{ entity.home_title || t("alerts.incidents.rcaRun.fromCase.theCase") }}</RouterLink
          >
        </template>
      </i18n-t>
      <i18n-t
        v-else-if="entity.status === 'skipped' && entity.allowlist"
        keypath="autoresolve.response.status.skipped"
        tag="span"
        scope="global"
      >
        <template #list>
          <RouterLink
            :to="allowlists"
            class="text-text-link hover:underline"
            data-test="autoresolve-entity-status-allowlists"
            >{{ entity.allowlist }}</RouterLink
          >
        </template>
      </i18n-t>
      <span v-else class="wrap-anywhere">{{ status.text }}</span>
    </span>
    <template v-if="showRun && entity.run_id && entity.status !== 'elsewhere'">
      <span aria-hidden="true" class="text-text-secondary">·</span>
      <RouterLink
        :to="runLink(entity.run_id)"
        class="text-text-link hover:underline"
        data-test="autoresolve-entity-status-run"
        >{{ t("autoresolve.response.status.viewRun") }}</RouterLink
      >
    </template>
    <template v-if="unblockable">
      <span aria-hidden="true" class="text-text-secondary">·</span>
      <button
        type="button"
        class="text-text-link focus-visible:ring-accent rounded-default hover:underline focus-visible:ring-2 focus-visible:outline-none"
        data-test="autoresolve-entity-status-unblock"
        @click="emit('unblock', entity)"
      >
        {{ t("autoresolve.response.status.unblock") }}
      </button>
    </template>
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { useNow } from "@/composables/useNow";
import type { AutoResolveResponseEntity } from "@/services/autoresolve";
import { useI18nTyped } from "@/types/i18n";
import {
  entityStatus,
  heldBlocked,
  heldStage,
  type EntityTone,
} from "@/utils/autoresolve/responseText";

const TONE_CLASS: Record<EntityTone, string> = {
  warning: "text-status-warning-text",
  error: "text-status-error-text",
  neutral: "text-text-body",
};

const props = withDefaults(
  defineProps<{
    entity: AutoResolveResponseEntity;
    /** Adds "View run" where no other column names the run. */
    showRun?: boolean;
    /** The viewer may start an unblock from here. */
    canUnblock?: boolean;
  }>(),
  { showRun: false, canUnblock: true },
);

const emit = defineEmits<{ unblock: [entity: AutoResolveResponseEntity] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const now = useNow();

const status = computed(() => entityStatus(props.entity, t, now.value));
const held = computed(() => (heldBlocked(props.entity) ? null : heldStage(props.entity, t)));
const elsewhereKey = computed(() => {
  if (heldBlocked(props.entity)) return "autoresolve.response.status.elsewhere";
  return held.value
    ? "autoresolve.response.status.elsewhereHeld"
    : "autoresolve.response.status.elsewhereHandled";
});
const unblockable = computed(
  () => props.canUnblock && props.entity.status === "blocked" && !!props.entity.run_id,
);

const runLink = (id: string) => ({
  name: "autoresolveRun",
  params: { id },
  query: { org_identifier: orgId.value },
});
const caseLink = (id: string) => ({
  name: "securityCases",
  query: { org_identifier: orgId.value, case: id },
});
const allowlists = computed(() => ({
  name: "securityDetections",
  query: { org_identifier: orgId.value, tuning: "allowlists" },
}));
</script>
