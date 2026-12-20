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
import { computed, ref, watch } from "vue";
import { useMutation, useMutationState, useQuery } from "@tanstack/vue-query";
import McpRevokeAll from "./McpRevokeAll.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import { queryClient } from "@/composables/query/queryClient";
import { mcpOAuthKeys } from "@/services/mcp_oauth.querykeys";
import { policyQuery, putPolicySwitchMutation } from "@/services/mcp_oauth.queries";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { McpPolicySwitch } from "@/types/mcpOAuth";
import { POLICY_COPY, POLICY_SWITCHES } from "@/utils/mcpOAuth";

const props = defineProps<{ org: string; orgName: string }>();

const { t } = useI18nTyped();

const policy = useQuery(() => Object.assign(policyQuery(props.org), { enabled: !!props.org }));
const save = useMutation(() => putPolicySwitchMutation(props.org));

const status = computed<number | undefined>(
  () => (policy.error.value as { response?: { status?: number } } | null)?.response?.status,
);

// Two PUTs for one org can apply at the server in either order, so an org has one in flight at most.
const inFlight = useMutationState(() => ({
  filters: { mutationKey: mcpOAuthKeys.policySave(props.org), status: "pending" as const },
  select: (mutation) => mutation.state.variables as { name: McpPolicySwitch; on: boolean },
}));
const failed = ref<Partial<Record<McpPolicySwitch, boolean>>>({});
const revokeAllFailed = ref<I18nText | null>(null);

const busy = computed<boolean>(() => inFlight.value.length > 0);

const isOn = (name: McpPolicySwitch): boolean => {
  const saving = inFlight.value.find((vars) => vars?.name === name);
  return saving ? saving.on : !!policy.data.value?.[name];
};

watch(
  () => props.org,
  () => {
    failed.value = {};
    revokeAllFailed.value = null;
  },
);

const toggle = async (name: McpPolicySwitch, on: boolean): Promise<void> => {
  const org = props.org;
  if (queryClient.isMutating({ mutationKey: mcpOAuthKeys.policySave(org) }) > 0) return;
  const { [name]: _cleared, ...stillFailed } = failed.value;
  failed.value = stillFailed;
  try {
    await save.mutateAsync({ name, on });
  } catch {
    if (org === props.org) failed.value = { ...failed.value, [name]: on };
  }
};

const noteFor = (name: McpPolicySwitch): "failed" | "off" | "line" => {
  if (failed.value[name] !== undefined) return "failed";
  return policy.isSuccess.value && !isOn(name) ? "off" : "line";
};

const failedLine = (name: McpPolicySwitch): I18nText => {
  const label = t(POLICY_COPY[name].label);
  return failed.value[name]
    ? t("mcpOAuth.policy.toggleOnFailed", { switch: label })
    : t("mcpOAuth.policy.toggleOffFailed", { switch: label });
};
</script>

<template>
  <OEmptyState
    v-if="status === 403"
    illustration="lock"
    variant="neutral"
    :title="t('mcpOAuth.admin.forbiddenTitle')"
    :description="t('mcpOAuth.admin.forbiddenDetail', { org: orgName })"
    :backdrop="false"
    data-test="mcp-policy-forbidden"
  />
  <OEmptyState
    v-else-if="policy.isError.value"
    preset="load-error"
    size="compact"
    :backdrop="false"
    data-test="mcp-policy-error"
    @action="policy.refetch()"
  />
  <div v-else class="flex max-w-3xl flex-col gap-4" data-test="mcp-policy">
    <OCard variant="outlined" class="divide-border-subtle flex flex-col divide-y">
      <div
        v-for="name in POLICY_SWITCHES"
        :key="name"
        class="flex items-start gap-3 p-4"
        :data-test="`mcp-policy-${name}`"
      >
        <OSkeleton v-if="policy.isPending.value" class="h-5 w-9" />
        <OSwitch
          v-else
          :model-value="isOn(name)"
          :disabled="busy"
          off-tone="neutral"
          :aria-label="t(POLICY_COPY[name].label)"
          :data-test="`mcp-policy-${name}-switch`"
          @update:model-value="(on) => toggle(name, !!on)"
        />
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="text-text-heading text-sm font-medium">
            {{ t(POLICY_COPY[name].label) }}
          </span>
          <!-- Every note shares one cell, sized by the tallest, so a toggle never moves the rows below. -->
          <div class="grid [&>*]:col-start-1 [&>*]:row-start-1">
            <p
              :class="{ invisible: noteFor(name) !== 'line' }"
              class="text-text-secondary text-sm"
              :aria-hidden="noteFor(name) !== 'line'"
            >
              {{ t(POLICY_COPY[name].off) }}
            </p>
            <OBanner
              variant="warning"
              icon="warning"
              dense
              :class="{ invisible: noteFor(name) !== 'off' }"
              :aria-hidden="noteFor(name) !== 'off'"
              :data-test="noteFor(name) === 'off' ? `mcp-policy-${name}-off` : undefined"
            >
              {{ t(POLICY_COPY[name].isOff) }} {{ t("mcpOAuth.policy.offTail") }}
            </OBanner>
            <p
              v-if="noteFor(name) === 'failed'"
              class="text-status-error-text flex items-start gap-1 text-sm"
              role="alert"
              :data-test="`mcp-policy-${name}-failed`"
            >
              <OIcon name="error" size="sm" class="mt-0.5" />
              {{ failedLine(name) }}
            </p>
          </div>
        </div>
      </div>
    </OCard>
    <div class="flex items-center gap-3 max-md:flex-col max-md:items-start">
      <p class="text-text-secondary flex-1 text-sm">
        {{ t("mcpOAuth.revokeAllHint", { org: orgName }) }}
      </p>
      <McpRevokeAll
        :org="org"
        :org-name="orgName"
        @failed="revokeAllFailed = t('mcpOAuth.revokeAllFailed')"
        @done="revokeAllFailed = null"
      />
    </div>
    <OBanner
      v-if="revokeAllFailed"
      variant="error-soft"
      icon="error"
      dense
      :content="revokeAllFailed"
      data-test="mcp-policy-revoke-all-failed"
    />
  </div>
</template>
