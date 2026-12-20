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

<!--
  What an incident touches in the AI Factory: blast radius, per-workload
  throughput against the hour before (a comparison, not a loss), the energy in
  throttled and fault minutes (an upper bound), and the SLA exposure of the
  affected tenants (not attributed to the incident). Renders only when the
  feature is licensed and the incident names factory racks or hosts.
-->
<template>
  <section
    v-if="licensed && (query.isPending.value || touchesFactory)"
    class="border-border-default rounded-default flex flex-col gap-3 border p-3"
    data-test="ai-factory-impact-card"
  >
    <div class="flex items-center gap-2">
      <h3 class="text-text-heading text-sm font-semibold">{{ t("aiFactory.impact.title") }}</h3>
      <span class="text-text-secondary text-xs tabular-nums">
        {{ t("aiFactory.common.dataTo", { time: formatDataTo(impact?.freshness) }) }}
      </span>
      <OButton variant="ghost-primary" size="xs" class="ms-auto" @click="openFactory">{{
        t("aiFactory.impact.openFactory")
      }}</OButton>
    </div>

    <OSpinner v-if="query.isPending.value" />
    <template v-else-if="impact">
      <AiFactoryMissing :missing="impact.missing" hide-link />
      <dl
        class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4"
        data-test="ai-factory-impact-blast"
      >
        <div class="flex flex-col">
          <dt class="text-text-secondary text-xs">{{ t("aiFactory.impact.racks") }}</dt>
          <dd class="text-text-heading">{{ impact.racks.join(", ") || NOT_MEASURED }}</dd>
        </div>
        <div class="flex flex-col">
          <dt class="text-text-secondary text-xs">{{ t("aiFactory.impact.hosts") }}</dt>
          <dd class="text-text-heading break-all">{{ impact.hosts.join(", ") || NOT_MEASURED }}</dd>
        </div>
        <div class="flex flex-col">
          <dt class="text-text-secondary text-xs">{{ t("aiFactory.impact.gpusAffected") }}</dt>
          <dd class="text-text-heading tabular-nums">{{ formatCount(impact.gpus_affected) }}</dd>
        </div>
        <div class="flex flex-col" data-test="ai-factory-impact-energy">
          <dt class="text-text-secondary text-xs">
            {{ t("aiFactory.impact.energy") }} ({{ t("aiFactory.impact.energyBound") }})
          </dt>
          <dd class="text-text-heading tabular-nums">
            {{ formatMwh(impact.throttled_fault_energy_mwh) }}
          </dd>
        </div>
      </dl>

      <div v-if="impact.workloads.length" data-test="ai-factory-impact-workloads">
        <h4 class="text-text-secondary text-xs font-semibold">
          {{ t("aiFactory.impact.workloads") }}
        </h4>
        <p class="text-text-secondary mb-1 text-xs">{{ t("aiFactory.impact.workloadsNote") }}</p>
        <table class="w-full text-xs">
          <thead>
            <tr class="text-text-secondary text-start">
              <th class="py-1 text-start font-medium">
                {{ t("aiFactory.impact.columns.workload") }}
              </th>
              <th class="py-1 text-start font-medium">
                {{ t("aiFactory.impact.columns.tenant") }}
              </th>
              <th class="py-1 text-end font-medium">
                {{ t("aiFactory.impact.columns.baseline") }}
              </th>
              <th class="py-1 text-end font-medium">{{ t("aiFactory.impact.columns.during") }}</th>
              <th class="py-1 text-end font-medium">{{ t("aiFactory.impact.columns.deficit") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="w in impact.workloads" :key="w.id" class="border-border-default border-t">
              <td class="py-1">
                {{ w.hpc_job ?? w.id }}
                <span v-if="w.cluster" class="text-text-secondary text-xs">{{ w.cluster }}</span>
              </td>
              <td class="py-1">{{ w.tenant ?? NOT_MEASURED }}</td>
              <td class="py-1 text-end tabular-nums">
                {{ formatTokensPerSecond(w.baseline_tokens_per_s) }}
              </td>
              <td class="py-1 text-end tabular-nums">
                {{ formatTokensPerSecond(w.during_tokens_per_s) }}
              </td>
              <td class="py-1 text-end tabular-nums">{{ formatPct(w.deficit_pct) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="impact.tenants.length" data-test="ai-factory-impact-tenants">
        <h4 class="text-text-secondary text-xs font-semibold">
          {{ t("aiFactory.impact.tenants") }}
        </h4>
        <p class="text-text-secondary mb-1 text-xs">{{ t("aiFactory.impact.tenantsNote") }}</p>
        <ul class="flex flex-col gap-0.5 text-xs">
          <li v-for="tn in impact.tenants" :key="tn.id" class="flex items-center gap-2">
            <span class="text-text-heading">{{ tn.display_name }}</span>
            <span class="text-text-heading ms-auto tabular-nums">{{
              formatMoney(tn.sla_exposure)
            }}</span>
          </li>
        </ul>
      </div>

      <ul class="text-text-secondary list-disc ps-5 text-xs" data-test="ai-factory-impact-notes">
        <li v-for="note in knownNotes" :key="note" :data-test="`ai-factory-impact-note-${note}`">
          {{ t(IMPACT_NOTE_KEYS[note]) }}
        </li>
      </ul>
    </template>
  </section>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { aiFactoryImpactQuery } from "@/services/ai_factory.queries";
import { useI18nTyped } from "@/types/i18n";
import { isAiFactoryLicensed } from "@/utils/aiFactory/licence";
import {
  formatCount,
  formatDataTo,
  formatMoney,
  formatMwh,
  formatPct,
  formatTokensPerSecond,
  IMPACT_NOTE_KEYS,
  NOT_MEASURED,
} from "@/utils/aiFactory/format";

const props = defineProps<{
  incidentId: string;
}>();

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const orgId = useOrgId();

const licensed = computed(() => isAiFactoryLicensed(store.state.zoConfig?.features));

const query = useQuery(() => ({
  ...aiFactoryImpactQuery(orgId.value, props.incidentId),
  enabled: licensed.value && !!orgId.value && !!props.incidentId,
}));
const impact = computed(() => query.data.value);
const touchesFactory = computed(() => !!impact.value?.racks.length || !!impact.value?.hosts.length);

const knownNotes = computed(() =>
  (impact.value?.notes ?? []).filter(
    (note): note is keyof typeof IMPACT_NOTE_KEYS => note in IMPACT_NOTE_KEYS,
  ),
);

const openFactory = () => {
  const window = impact.value?.window;
  if (!window) return;
  router.push({
    name: "aiFactoryFleet",
    query: { from: String(window.start), to: String(window.end) },
  });
};
</script>
