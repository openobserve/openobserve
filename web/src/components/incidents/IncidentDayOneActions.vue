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
  <OButton
    v-if="isAdmin"
    as="a"
    variant="outline"
    size="icon-sm"
    class="max-[47.5rem]:size-11!"
    href="#incident-setup"
    :aria-label="t('alerts.incidents.v2.dayOne.setupLabel')"
    icon-left="settings"
  />
  <OButton
    v-if="canDeclare"
    variant="primary"
    size="sm"
    class="text-compact! h-8! max-[47.5rem]:min-h-11"
    @click="open = true"
  >
    {{ t("alerts.incidents.v2.dayOne.declare") }}
  </OButton>
  <ODialog
    v-if="canDeclare"
    v-model:open="open"
    :title="t('alerts.incidents.v2.dayOne.declare')"
    :primary-button-label="t('alerts.incidents.v2.dayOne.declare')"
    :secondary-button-label="t('common.cancel')"
    :primary-button-disabled="!title.trim() || !severity"
    :primary-button-loading="declaration.isPending.value"
    @click:primary="declareIncident"
    @click:secondary="open = false"
  >
    <div class="flex flex-col gap-3">
      <OInput
        :model-value="title"
        :label="t('alerts.incidents.title_field')"
        :maxlength="255"
        :disabled="declaration.isPending.value"
        @update:model-value="title = String($event)"
      />
      <OSelect
        :model-value="severity"
        :options="severityOptions"
        :label="t('alerts.incidents.v2.dayOne.severity')"
        :disabled="declaration.isPending.value"
        @update:model-value="severity = severities.find((item) => item === $event)"
      />
      <p v-if="paging" class="text-text-secondary text-sm">
        {{ t("alerts.incidents.v2.dayOne.declarePaging") }}
      </p>
      <OSelect
        v-if="paging && teamOptions.length"
        :model-value="pageTeam"
        :options="teamOptions"
        :label="t('alerts.incidents.v2.dayOne.declareTeam')"
        :disabled="declaration.isPending.value"
        clearable
        @update:model-value="pageTeam = typeof $event === 'string' ? $event : undefined"
      />
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { useOrgId } from "@/composables/query/useOrgId";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { declareIncidentMutation } from "@/services/incidents.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { getUUID } from "@/utils/uuid";

defineProps<{ isAdmin: boolean }>();
const { t } = useI18nTyped();
const store = useStore();
const org = useOrgId();
const router = useRouter();
const canDeclare = config.isEnterprise === "true" || config.isCloud === "true";
const open = ref(false);
const title = ref("");
const priorities = ["P1", "P2", "P3", "P4"] as const;
const severity = ref<(typeof priorities)[number] | undefined>("P3");
const onCallEnabled = computed(() => store.state.zoConfig?.oncall_enabled === true);
const severities = computed(() => (onCallEnabled.value ? priorities : priorities.slice(2)));
const severityOptions = computed(() =>
  severities.value.map((value) => ({ value, label: raw(value) })),
);
const paging = computed(() => severity.value === "P1" || severity.value === "P2");
const pageTeam = ref<string>();
const teams = useQuery(() => ({
  ...oncallTeamsQuery(org.value),
  enabled: Boolean(org.value && open.value && paging.value && onCallEnabled.value),
}));
const teamOptions = computed(() =>
  (teams.data.value ?? []).map((team) => ({ value: team.id, label: raw(team.name) })),
);
const declaration = useMutation(() => declareIncidentMutation(org.value));
let lastRequest: { payload: string; key: string } | undefined;

async function declareIncident() {
  const orgId = org.value;
  const origin = router.currentRoute.value;
  const name = title.value.trim();
  const priority = severity.value;
  if (!orgId || !name || !priority || declaration.isPending.value) return;
  const team = paging.value ? pageTeam.value : undefined;
  const payload = JSON.stringify([orgId, name, priority, team]);
  const request = lastRequest?.payload === payload ? lastRequest : { payload, key: getUUID() };
  lastRequest = request;
  try {
    const result = await declaration.mutateAsync({
      title: name,
      severity: priority,
      page_team_id: team,
      requestKey: request.key,
    });
    lastRequest = undefined;
    title.value = "";
    open.value = false;
    if (org.value !== orgId || router.currentRoute.value !== origin) return;
    await router.push({
      name: "incidentDetail",
      params: { id: result.data.incident_id },
      query: { org_identifier: orgId },
    });
  } catch (error) {
    const message =
      isAxiosError(error) &&
      error.response?.status === 422 &&
      (priority === "P1" || priority === "P2")
        ? t("alerts.incidents.v2.dayOne.declareNoTeam")
        : t("alerts.incidents.v2.dayOne.declareFailed");
    toast({ variant: "error", message });
  }
}
</script>
