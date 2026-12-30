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

<!-- Who was paged and what came of it; absent where on-call is not available. -->
<template>
  <OverviewCard
    v-if="onCall.status !== 'off'"
    :title="t('alerts.incidents.onCall')"
    data-test="incident-oncall-panel"
  >
    <OSkeleton v-if="onCall.status === 'loading'" class="h-16 w-full" />
    <OverviewRetry
      v-else-if="onCall.status === 'failed'"
      :text="t('alerts.incidents.v8.overview.onCall.failed')"
      @retry="onCall.reload()"
    />
    <p v-else-if="!response" class="text-text-secondary text-sm" data-test="incident-oncall-nobody">
      {{ t("alerts.incidents.v8.overview.onCall.nobodyPaged") }}
    </p>
    <div v-else class="flex flex-col gap-3">
      <dl class="grid gap-x-4 gap-y-3 @sm:grid-cols-2">
        <div class="flex min-w-0 flex-col items-start gap-1">
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallTeam") }}</dt>
          <dd class="max-w-full min-w-0">
            <router-link
              v-if="response.team_id"
              :to="teamRoute(response.team_id)"
              class="text-accent block text-sm hover:underline"
              data-test="incident-oncall-team"
              ><OTruncatedText>{{ raw(onCall.teamNameFor(response.team_id)) }}</OTruncatedText>
            </router-link>
            <OTruncatedText v-else class="text-text-body text-sm">{{
              raw(onCall.teamNameFor(response.team_id))
            }}</OTruncatedText>
          </dd>
        </div>
        <div class="flex min-w-0 flex-col items-start gap-1">
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallState") }}</dt>
          <dd><OTag type="oncallResponseState" :value="state" size="sm" /></dd>
        </div>
        <div class="flex min-w-0 flex-col items-start gap-1">
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallOpened") }}</dt>
          <dd>
            <OTimeCell :value="response.opened_at" unit="us" :timezone="store.state.timezone" />
          </dd>
        </div>
        <!-- An unanswered page is still climbing, which is worth a colour. -->
        <div class="flex min-w-0 flex-col items-start gap-1">
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallAckedBy") }}</dt>
          <dd class="max-w-full min-w-0">
            <OUserCell
              v-if="response.acked_by"
              :value="response.acked_by"
              :name="nameOf(response.acked_by)"
            />
            <span v-else class="text-status-warning-text text-sm">{{
              t("alerts.incidents.onCallUnanswered")
            }}</span>
          </dd>
        </div>
        <div class="flex min-w-0 flex-col items-start gap-1">
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallPriority") }}</dt>
          <dd><OTag type="alertPriority" :value="`p${response.priority}`" size="sm" /></dd>
        </div>
        <!-- A snoozed page looks like a quiet one, and that gets an incident forgotten. -->
        <div
          v-if="response.snoozed_until"
          class="flex min-w-0 flex-col items-start gap-1"
          data-test="incident-oncall-snoozed"
        >
          <dt class="text-text-secondary text-xs">
            {{ t("alerts.incidents.onCallSnoozedUntil") }}
          </dt>
          <dd>
            <OTimeCell :value="response.snoozed_until" unit="us" :timezone="store.state.timezone" />
          </dd>
        </div>
        <div v-if="response.closed_at" class="flex min-w-0 flex-col items-start gap-1">
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallResolved") }}</dt>
          <dd>
            <OTimeCell :value="response.closed_at" unit="us" :timezone="store.state.timezone" />
          </dd>
        </div>
        <!-- A second ladder run means the record changed hands, not one very long escalation. -->
        <div
          v-if="(response.ladder_run ?? 1) > 1"
          class="flex min-w-0 flex-col items-start gap-1"
          data-test="incident-oncall-ladder-run"
        >
          <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallLadderRun") }}</dt>
          <dd class="text-text-body text-sm">{{ raw(String(response.ladder_run)) }}</dd>
        </div>
      </dl>

      <!-- Impacted teams are paged alongside the owner to contain the blast radius. -->
      <div
        v-if="onCall.liaisons.length"
        class="border-border-default flex flex-col gap-1 border-t pt-2"
        data-test="incident-oncall-liaisons"
      >
        <span class="text-text-secondary text-xs">{{ t("alerts.incidents.onCallAlsoPaged") }}</span>
        <span
          v-for="liaison in onCall.liaisons"
          :key="liaison.id"
          class="flex items-center justify-between gap-2"
        >
          <OTruncatedText class="text-text-body text-sm">{{
            raw(onCall.teamNameFor(liaison.team_id))
          }}</OTruncatedText>
          <OTag type="oncallResponseState" :value="liaison.state" size="sm" />
        </span>
      </div>

      <router-link
        class="text-accent self-start text-xs hover:underline"
        :to="{
          name: 'onCallResponseDetail',
          params: { responseId: response.id },
          query: { org_identifier: store.state.selectedOrganization.identifier },
        }"
        data-test="incident-oncall-link"
      >
        {{ t("alerts.incidents.openPage") }}
      </router-link>
    </div>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { raw, useI18nTyped } from "@/types/i18n";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import OverviewCard from "./OverviewCard.vue";
import OverviewRetry from "./OverviewRetry.vue";

const props = defineProps<{ onCall: IncidentOnCallView }>();

const { t } = useI18nTyped();
const { nameOf } = useOrgUserNames();
const store = useStore();

const response = computed(() => props.onCall.response);
/** The ladder ran out with nobody answering, which the stored state does not say. */
const state = computed(() => {
  const page = response.value;
  return page?.state === "triggered" && page.exhausted_at && !page.acked_by
    ? "exhausted"
    : page?.state;
});

const teamRoute = (teamId: string) => ({
  name: "onCallTeamDetail",
  params: { teamId },
  query: { org_identifier: store.state.selectedOrganization.identifier },
});
</script>
