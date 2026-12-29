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

<!-- One case's response: its live run, where each entity stands, and its earlier runs. -->
<template>
  <div class="flex min-w-0 flex-col gap-3" data-test="autoresolve-response">
    <OBanner
      v-if="elsewhere.length"
      variant="default"
      icon="task-alt"
      data-test="autoresolve-response-elsewhere"
    >
      <template v-if="elsewhere.length === 1">
        <p class="text-text-heading m-0 text-sm font-semibold">
          {{ t("autoresolve.response.elsewhereOne", { value: raw(elsewhere[0].value) }) }}
        </p>
        <i18n-t
          keypath="autoresolve.response.elsewhereWhy"
          tag="p"
          scope="global"
          class="text-text-body m-0 text-sm"
        >
          <template #time>{{ blockedAt(elsewhere[0].at_us) }}</template>
          <template #case>
            <RouterLink
              v-if="elsewhere[0].home_incident_id"
              :to="caseLink(elsewhere[0].home_incident_id)"
              class="text-text-link hover:underline"
              data-test="autoresolve-response-elsewhere-case"
              >{{
                elsewhere[0].home_title || t("alerts.incidents.rcaRun.fromCase.theCase")
              }}</RouterLink
            >
            <template v-else>{{ t("alerts.incidents.rcaRun.fromCase.theCase") }}</template>
          </template>
        </i18n-t>
      </template>
      <template v-else>
        <p class="text-text-heading m-0 text-sm font-semibold">
          {{
            t(
              "autoresolve.response.elsewhereMany",
              {
                n: elsewhere.length,
                nouns: entityNoun(sharedKind(elsewhere), elsewhere.length, t),
              },
              elsewhere.length,
            )
          }}
        </p>
        <p class="text-text-body m-0 text-sm">{{ t("autoresolve.response.elsewhereManyWhy") }}</p>
      </template>
    </OBanner>

    <OBanner
      v-if="skippedText"
      variant="default"
      icon="remove-circle-outline"
      inline-actions
      data-test="autoresolve-response-skipped"
    >
      <p class="text-text-heading m-0 text-sm font-semibold">{{ skippedText }}</p>
      <p class="text-text-body m-0 text-sm">
        {{ t("autoresolve.response.skippedWhy", skipped.length) }}
      </p>
      <template #actions>
        <OButton
          variant="outline"
          size="sm"
          icon-left="checklist"
          data-test="autoresolve-response-open-allowlists"
          @click="router.push(allowlists)"
        >
          {{ t("autoresolve.response.openAllowlists") }}
        </OButton>
      </template>
    </OBanner>

    <AutoResolveLiveRun
      v-for="r in liveRuns"
      :key="r.run_id"
      :summary="r"
      :wrap-header="wrapHeader"
      :alert-names="alertNames"
    />

    <section v-if="entities.length" class="flex min-w-0 flex-col gap-1.5">
      <h4
        :id="entitiesId"
        class="text-text-secondary m-0 text-xs font-semibold tracking-wide uppercase"
      >
        {{ t("autoresolve.response.entitiesTitle") }}
      </h4>
      <ul
        :aria-labelledby="entitiesId"
        class="rounded-surface border-border-default bg-surface-base divide-border-subtle m-0 flex list-none flex-col divide-y border p-0"
        data-test="autoresolve-response-entities"
      >
        <li
          v-for="e in entities"
          :key="`${e.kind}-${e.value}`"
          class="flex min-w-0 items-center gap-3 px-3 py-2"
          data-test="autoresolve-response-entity"
          :data-test-value="e.value"
        >
          <span
            class="text-text-heading w-36 shrink-0 truncate font-mono text-xs"
            :title="e.value"
            >{{ e.value }}</span
          >
          <AutoResolveEntityStatus
            :entity="e"
            class="min-w-0 flex-1"
            @unblock="unblocking = $event"
          />
          <span
            v-if="e.status === 'skipped'"
            class="text-text-secondary shrink-0 text-xs"
            data-test="autoresolve-response-entity-no-run"
            >{{ t("autoresolve.response.noRun") }}</span
          >
          <RouterLink
            v-else-if="e.run_id && runName(e.run_id)"
            :to="runLink(e.run_id)"
            class="text-text-link shrink-0 truncate text-xs hover:underline"
            data-test="autoresolve-response-entity-run"
            >{{ runName(e.run_id) }}</RouterLink
          >
        </li>
      </ul>
      <p
        v-if="notInResponse > 0"
        class="text-text-secondary m-0 text-xs"
        data-test="autoresolve-response-unhandled"
      >
        {{ t("autoresolve.response.notInResponse", { n: notInResponse }, notInResponse) }}
      </p>
    </section>

    <OCollapsible
      v-if="earlierRuns.length"
      trigger-class="!px-0 !py-1"
      data-test="autoresolve-response-earlier"
    >
      <template #trigger>
        <span class="text-text-heading text-sm font-semibold">
          {{ t("autoresolve.response.earlierRuns") }}
        </span>
        <span class="text-text-secondary ms-1 text-xs">{{ earlierRuns.length }}</span>
      </template>
      <ol
        class="rounded-surface border-border-default bg-surface-base divide-border-subtle m-0 mt-1 flex list-none flex-col divide-y border p-0"
      >
        <li
          v-for="r in earlierRuns"
          :key="r.run_id"
          class="flex min-w-0 items-center gap-2 px-3 py-2"
          data-test="autoresolve-response-earlier-run"
        >
          <OTag type="autoresolveRunState" :value="r.state" size="xs" />
          <span class="text-text-heading min-w-0 flex-1 truncate text-sm">{{ runLabel(r) }}</span>
          <OTimeCell :value="r.ended_at_us ?? r.created_at_us" unit="us" class="shrink-0 text-xs" />
          <RouterLink
            :to="runLink(r.run_id)"
            class="text-text-link shrink-0 text-xs hover:underline"
            >{{ t("autoresolve.incident.openRun") }}</RouterLink
          >
        </li>
      </ol>
    </OCollapsible>

    <AutoResolveUnblockDialog
      v-if="unblocking?.run_id"
      :open="!!unblocking"
      :org-id="orgId"
      :run-id="unblocking.run_id"
      :value="unblocking.value"
      nested
      @update:open="(open) => !open && (unblocking = null)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { RouterLink, useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import AutoResolveEntityStatus from "@/components/autoresolve/AutoResolveEntityStatus.vue";
import AutoResolveLiveRun from "@/components/autoresolve/AutoResolveLiveRun.vue";
import AutoResolveUnblockDialog from "@/components/autoresolve/AutoResolveUnblockDialog.vue";
import type { AutoResolveResponseEntity, AutoResolveResponseRun } from "@/services/autoresolve";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  entityNoun,
  heldBlocked,
  responseState,
  sharedKind,
} from "@/utils/autoresolve/responseText";
import { securityClock, securityTime } from "@/utils/security/time";

const props = withDefaults(
  defineProps<{
    orgId: string;
    runs: readonly AutoResolveResponseRun[];
    entities: readonly AutoResolveResponseEntity[];
    /** How many entities the case holds, so the rest can be counted; null when unknown. */
    entityCount?: number | null;
    /** Passed to each live run: its header wraps instead of cutting who started it. */
    wrapHeader?: boolean;
    /** Passed to each live run: display names by alert id for who started it. */
    alertNames?: ReadonlyMap<string, string>;
  }>(),
  { entityCount: null, wrapHeader: false, alertNames: undefined },
);

const { t } = useI18nTyped();
const router = useRouter();
const entitiesId = useId();
const allowlists = computed(() => ({
  name: "securityDetections",
  query: { org_identifier: props.orgId, tuning: "allowlists" },
}));

// A failed newest run stays open with its error, as the header chip says "Response failed".
const liveRuns = computed(() => {
  const live = props.runs.filter((r) => r.live);
  return live.length || responseState(props.runs) !== "failed" ? live : props.runs.slice(0, 1);
});
const earlierRuns = computed(() => props.runs.filter((r) => !liveRuns.value.includes(r)));
const notInResponse = computed(() =>
  props.entityCount === null ? 0 : Math.max(0, props.entityCount - props.entities.length),
);

const skipped = computed(() => props.entities.filter((e) => e.status === "skipped"));
// Only a confirmed block elsewhere needs no response; a run still handling it may not block it.
const elsewhere = computed(() => props.entities.filter(heldBlocked));
// Today's block reads as a time of day, an older one with its date.
const blockedAt = (us: number) =>
  new Date(us / 1000).toDateString() === new Date().toDateString()
    ? securityClock(us / 1000)
    : securityTime(us / 1000);
const caseLink = (id: string) => ({
  name: "securityCases",
  query: { org_identifier: props.orgId, case: id },
});
const skippedText = computed(() => {
  const list = skipped.value;
  if (!list.length) return null;
  if (list.length === 1) {
    return t("autoresolve.response.skippedOne", {
      value: raw(list[0].value),
      list: raw(list[0].allowlist ?? ""),
    });
  }
  return t("autoresolve.response.skippedMany", { n: list.length }, list.length);
});

const byId = computed(() => new Map(props.runs.map((r) => [r.run_id, r])));
const runName = (id: string) => {
  const r = byId.value.get(id);
  return r ? r.name || r.goal : null;
};
const runLabel = (r: AutoResolveResponseRun) => {
  const values = r.entities.map((e) => e.value).join(", ");
  return values ? raw(`${r.name || r.goal} · ${values}`) : raw(r.name || r.goal);
};
const runLink = (id: string) => ({
  name: "autoresolveRun",
  params: { id },
  query: { org_identifier: props.orgId },
});

const unblocking = ref<AutoResolveResponseEntity | null>(null);
</script>
