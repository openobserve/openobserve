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
  <OPageLayout
    :title="detail?.label || t('synthetics.privateLocations.detail.title')"
    icon="location-on"
    :back="{
      label: t('synthetics.privateLocations.detail.back'),
      to: backTo,
    }"
    bleed
  >
    <template #title-trail>
      <!-- "unknown" is the limit of what this region can see, not a state of
           the location, so it carries the explanation with it. -->
      <OTooltip
        v-if="detail && liveStatus(detail) === 'unknown'"
        :content="t('synthetics.privateLocations.status.unknownHint')"
      >
        <OBadge variant="default-outline" :dot="true" size="sm">
          {{ t("synthetics.privateLocations.status.unknown") }}
        </OBadge>
      </OTooltip>
      <OBadge v-else-if="detail" :variant="statusVariant(detail.status)" :dot="true" size="sm">
        {{ t(`synthetics.privateLocations.status.${detail.status}`) }}
      </OBadge>
    </template>
    <template #actions>
      <OButton
        variant="outline"
        size="sm"
        icon-left="content-copy"
        :disabled="!detail"
        data-test="synthetics-private-location-detail-setup-btn"
        @click="openSetup()"
      >
        {{ t("synthetics.privateLocations.copySetupCmd") }}
      </OButton>
      <OButton
        variant="outline"
        size="icon-sm"
        icon-left="refresh"
        :loading="loading"
        :title="t('common.refresh')"
        data-test="synthetics-private-location-detail-refresh-btn"
        @click="load"
      />
    </template>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <div v-if="detail" class="flex flex-col gap-6 p-6">
        <!-- Summary strip -->
        <div
          class="rounded-default border-border-default bg-surface-subtle flex flex-wrap items-center gap-6 border px-4 py-3 text-sm"
        >
          <div class="flex flex-col">
            <span class="text-text-muted text-xs">{{
              t("synthetics.privateLocations.table.agents")
            }}</span>
            <!-- 0/0 would read as "no agents installed"; this region simply has
                 no count to give. -->
            <span v-if="liveStatus(detail) === 'unknown'" class="text-text-muted">—</span>
            <span v-else class="font-medium"
              >{{ detail.live_agents }}/{{ detail.agents_total }}</span
            >
          </div>
          <div class="flex flex-col">
            <span class="text-text-muted text-xs">{{
              t("synthetics.privateLocations.table.checks")
            }}</span>
            <span class="font-medium">{{ detail.checks_count ?? detail.monitors_count ?? 0 }}</span>
          </div>
          <div class="flex flex-col">
            <span class="text-text-muted text-xs">{{
              t("synthetics.privateLocations.table.checksPerMin")
            }}</span>
            <span class="font-medium">{{ "~" + detail.checks_per_min }}</span>
          </div>
          <div v-if="detail.version" class="flex flex-col">
            <span class="text-text-muted text-xs">{{
              t("synthetics.privateLocations.detail.version")
            }}</span>
            <span class="font-medium">{{ t("synthetics.versionPrefix") + detail.version }}</span>
          </div>
          <div class="flex flex-col">
            <span class="text-text-muted text-xs">{{
              t("synthetics.privateLocations.detail.pool")
            }}</span>
            <span class="font-mono text-xs">{{ detail.pool }}</span>
          </div>
          <div v-if="detail.last_seen_at" class="flex flex-col">
            <span class="text-text-muted text-xs">{{
              t("synthetics.privateLocations.table.lastSeen")
            }}</span>
            <span class="font-medium">{{ formatTimeAgoUs(detail.last_seen_at) }}</span>
          </div>
        </div>

        <!-- Agents (read-only, self-registered) -->
        <div class="flex flex-col gap-2">
          <h3 class="text-text-heading text-sm font-medium">
            {{ t("synthetics.privateLocations.detail.agentsTitle") }}
          </h3>
          <p class="text-text-muted text-xs">
            {{ t("synthetics.privateLocations.detail.agentsSubtitle") }}
          </p>
          <OTable
            :data="detail.agents"
            :columns="agentColumns"
            row-key="id"
            pagination="client"
            :page-size="10"
            :show-global-filter="false"
            :empty-message="agentsEmptyMessage"
            data-test="synthetics-private-location-agents-table"
          >
            <template #cell-live="{ row }">
              <OBadge :variant="(row as any).live ? 'success' : 'error'" :dot="true" size="sm">
                {{
                  (row as any).live
                    ? t("synthetics.privateLocations.status.online")
                    : t("synthetics.privateLocations.status.offline")
                }}
              </OBadge>
            </template>
            <template #cell-capabilities="{ row }">
              <div class="flex flex-wrap gap-1">
                <OTag
                  v-for="ty in (row as any).capabilities?.types ?? []"
                  :key="ty"
                  size="xs"
                  shape="rounded"
                  variant="default-soft"
                >
                  {{ String(ty).toUpperCase() }}
                </OTag>
              </div>
            </template>
            <template #cell-scripts="{ row }">
              <div class="flex flex-wrap items-center gap-1.5">
                <OSwitch
                  v-if="detail.can_approve_scripts && agentCanBeApproved(row as any)"
                  :model-value="!!(row as any).scripts_approved"
                  :aria-label="t('synthetics.script.agents.approve')"
                  :disabled="approving.has((row as any).id)"
                  size="sm"
                  :data-test="`synthetics-location-agent-scripts-approve-${(row as any).id}`"
                  @update:model-value="(v: unknown) => setScriptsApproval(row as any, !!v)"
                />
                <OBadge
                  :variant="agentScriptsBadge(row as any).variant"
                  size="xs"
                  :data-test="`synthetics-location-agent-scripts-state-${(row as any).id}`"
                >
                  {{ agentScriptsBadge(row as any).label }}
                </OBadge>
                <OTooltip
                  v-if="detail.can_approve_scripts && !agentCanBeApproved(row as any)"
                  :content="
                    (row as any).token_kind === 'probe'
                      ? t('synthetics.script.agents.probeToken')
                      : t('synthetics.script.agents.sharedToken')
                  "
                >
                  <OIcon name="info" size="xs" class="text-text-secondary" />
                </OTooltip>
              </div>
            </template>
            <template #cell-lastSeen="{ row }">
              {{ formatTimeAgoUs((row as any).last_seen_at) }}
            </template>
            <template #cell-actions="{ row }">
              <div class="flex items-center gap-1" @click.stop>
                <OButton
                  variant="ghost"
                  size="icon-sm"
                  icon-left="content-copy"
                  :title="t('synthetics.privateLocations.detail.restartConfig')"
                  :data-test="`synthetics-private-location-agent-recover-btn-${(row as any).id}`"
                  @click="openSetup((row as any).name)"
                />
              </div>
            </template>
          </OTable>
        </div>

        <!-- Assigned checks -->
        <div class="flex flex-col gap-2">
          <h3 class="text-text-heading text-sm font-medium">
            {{ t("synthetics.privateLocations.detail.checksTitle") }}
          </h3>
          <OTable
            :data="detail.checks"
            :columns="checkColumns"
            row-key="id"
            pagination="client"
            :page-size="10"
            :show-global-filter="false"
            :empty-message="t('synthetics.privateLocations.detail.noChecks')"
            data-test="synthetics-private-location-checks-table"
            @row-click="openMonitor"
          >
            <template #cell-type="{ row }">
              <OTag size="xs" shape="rounded" variant="default-soft">
                {{ String((row as any).type).toUpperCase() }}
              </OTag>
            </template>
            <template #cell-interval="{ row }">
              {{ formatIntervalSecs((row as any).interval_secs) }}
            </template>
            <template #cell-lastStatus="{ row }">
              <OBadge
                :variant="resolveBadge('serviceStatus', (row as any).last_check_status).variant"
                :dot="true"
                size="sm"
              >
                {{ resolveBadgeLabel("serviceStatus", (row as any).last_check_status) }}
              </OBadge>
            </template>
          </OTable>
        </div>
      </div>

      <div
        v-else-if="!loading && loadError"
        class="flex flex-col items-center gap-3 p-6"
        data-test="synthetics-private-location-detail-error"
      >
        <p class="text-status-error-text text-sm">
          {{ t("synthetics.privateLocations.detail.loadFailed") }}
        </p>
        <OButton
          variant="outline"
          size="sm"
          icon-left="refresh"
          data-test="synthetics-private-location-detail-retry-btn"
          @click="load"
        >
          {{ t("synthetics.privateLocations.detail.retry") }}
        </OButton>
      </div>

      <div v-else-if="!loading" class="p-6">
        <OEmptyState
          size="block"
          :title="t('synthetics.privateLocations.detail.notFound')"
          data-test="synthetics-private-location-detail-empty"
        />
      </div>
    </div>

    <AgentSetupDrawer
      v-model:open="showSetup"
      :install="detail?.install"
      :location-name="detail?.label"
      :location-id="detail?.id"
      :agent-name="setupAgentName"
      :token="agentSetup?.token"
      :org="agentSetup?.org"
      :o2-url="agentSetup?.o2_url"
      :script-url="agentSetup?.script_url"
      :agents="detail?.agents"
      :min-runner-version="agentSetup?.min_runner_version"
      :lease-deadline-us="agentSetup?.lease_deadline_us"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import {
  agentCanBeApproved,
  agentScriptsState,
  type AgentScriptsState,
} from "@/utils/synthetics/playwrightScript";
import { resolveBadge, resolveBadgeLabel } from "@/lib/core/Badge/badgeGroups";
import AgentSetupDrawer from "@/components/synthetic-monitoring/AgentSetupDrawer.vue";
import syntheticsService from "@/services/synthetics";
import type { AgentSetup, SyntheticLocationDetail } from "@/types/synthetics";
import { formatTimeAgoUs, formatIntervalSecs } from "@/utils/synthetics/format";
import { locationLiveStatus as liveStatus } from "@/utils/synthetics/locationLiveStatus";
import { syntheticsListRoute, syntheticsResultsRoute } from "@/utils/synthetics/routes";

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const store = useStore();

/**
 * Ambient params to forward on the way out. Prefers the store over the URL —
 * the inbound link used to omit `org_identifier`, which made the URL-only read
 * that used to live here permanently empty.
 */
const navContext = computed(() => ({
  orgIdentifier:
    store.state.selectedOrganization?.identifier ||
    (typeof route.query.org_identifier === "string" ? route.query.org_identifier : ""),
}));

/** Back to the Private Locations tab, not the Checks tab. */
const backTo = computed(() => syntheticsListRoute(navContext.value, { section: "private" }));

const detail = ref<SyntheticLocationDetail | null>(null);
const loading = ref(false);
/** True after a retryable failure (network error, timeout, 5xx). 403/404 keep
 *  the not-found/forbidden handling instead. */
const loadError = ref(false);
const showSetup = ref(false);
const agentSetup = ref<AgentSetup | null>(null);
const setupAgentName = ref<string | null>(null);

/** Opens the setup drawer. With an explicit agentName (from a specific
 *  Agents-table row's "Recover" action), the drawer pre-fills --agent-name
 *  so recovering a known — possibly offline — agent is a straight
 *  copy-paste. Without one (the page-level button), default to this
 *  location's sole agent when there's exactly one — the common case, and
 *  restarting it should keep the same identity. Ambiguous with 0 or 2+
 *  agents, so leave it blank (auto-generate) there. */
async function openSetup(agentName?: string) {
  const agents = detail.value?.agents ?? [];
  setupAgentName.value = agentName ?? (agents.length === 1 ? agents[0].name : null);
  showSetup.value = true;
  if (agentSetup.value) return;
  try {
    const res = await syntheticsService.getAgentSetup(orgIdentifier.value);
    agentSetup.value = (res.data ?? null) as AgentSetup | null;
  } catch (err) {
    console.error("[synthetics] failed to load agent setup", err);
  }
}

const orgIdentifier = computed(() => store.state.selectedOrganization.identifier);

const statusVariant = (status: string) =>
  status === "online" ? "success" : status === "offline" ? "error" : "default";

/** "No agents registered" is only true where agents would have registered —
 *  elsewhere the table is empty because the rows live in another region. */
const agentsEmptyMessage = computed(() =>
  detail.value && liveStatus(detail.value) === "unknown"
    ? t("synthetics.privateLocations.detail.agentsUnavailable")
    : t("synthetics.privateLocations.detail.noAgents"),
);

async function load() {
  loading.value = true;
  loadError.value = false;
  try {
    const res = await syntheticsService.getLocation(orgIdentifier.value, String(route.params.id));
    detail.value = res.data as SyntheticLocationDetail;
  } catch (err) {
    detail.value = null;
    const status = (err as { response?: { status?: number } })?.response?.status;
    // No response (network/timeout) or 5xx is retryable; 403/404/other 4xx are not.
    loadError.value = status === undefined || status >= 500;
    console.error("[synthetics] failed to load location detail", err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

const openMonitor = (row: { id: string; name: string }) => {
  // No folder to forward: this list is location-scoped, so the results page
  // resolves the check's folder itself rather than inheriting a wrong one.
  router.push(syntheticsResultsRoute(navContext.value, row.id, { name: row.name }));
};

// ── Playwright script approval (org admin only) ─────────────────────────────
const approving = ref<Set<string>>(new Set());

const SCRIPTS_BADGE: Record<
  AgentScriptsState,
  "success-outline" | "warning-outline" | "default-outline"
> = {
  approved: "success-outline",
  waiting: "warning-outline",
  notApproved: "default-outline",
};
function agentScriptsBadge(agent: {
  scripts_approved?: boolean;
  capabilities?: { types?: string[] };
}) {
  const state = agentScriptsState(agent);
  const label =
    state === "approved"
      ? t("synthetics.script.agents.approved")
      : state === "waiting"
        ? t("synthetics.script.agents.waiting")
        : t("synthetics.script.agents.notApproved");
  return { variant: SCRIPTS_BADGE[state], label };
}

async function setScriptsApproval(
  agent: { id: string; scripts_approved?: boolean },
  approved: boolean,
) {
  const id = agent.id;
  approving.value = new Set(approving.value).add(id);
  try {
    await syntheticsService.setAgentScriptsApproval(
      orgIdentifier.value,
      String(route.params.id),
      id,
      approved,
    );
    toast({
      variant: "success",
      message: approved
        ? t("synthetics.script.agents.approvedToast")
        : t("synthetics.script.agents.revokedToast"),
    });
    await load();
  } catch (err) {
    console.error("[synthetics] scripts approval failed", err);
    toast({ variant: "error", message: t("synthetics.script.agents.approveError") });
  } finally {
    const next = new Set(approving.value);
    next.delete(id);
    approving.value = next;
  }
}

const agentColumns = computed<OTableColumnDef[]>(() => [
  {
    id: "live",
    header: t("synthetics.table.status"),
    accessorKey: "live",
    size: 110,
    minSize: 90,
    sortable: true,
  },
  {
    id: "name",
    header: t("synthetics.privateLocations.detail.agentName"),
    accessorKey: "name",
    size: 220,
    minSize: 140,
    sortable: true,
    meta: { isName: true, flex: true },
  },
  {
    id: "version",
    header: t("synthetics.privateLocations.detail.version"),
    accessorKey: "version",
    size: 100,
    minSize: 80,
    sortable: true,
  },
  {
    id: "capabilities",
    header: t("synthetics.privateLocations.table.types"),
    accessorKey: "capabilities",
    size: 200,
    minSize: 120,
    sortable: false,
  },
  {
    id: "scripts",
    header: t("synthetics.script.agents.column"),
    accessorKey: "scripts_approved",
    size: 200,
    minSize: 140,
    sortable: false,
  },
  {
    id: "lastSeen",
    header: t("synthetics.privateLocations.table.lastSeen"),
    accessorKey: "last_seen_at",
    size: 110,
    minSize: 90,
    sortable: true,
  },
  {
    id: "actions",
    header: raw(""),
    accessorKey: "id",
    size: 60,
    minSize: 60,
    sortable: false,
    isAction: true,
  },
]);

const checkColumns = computed<OTableColumnDef[]>(() => [
  {
    id: "name",
    header: t("synthetics.privateLocations.detail.checkName"),
    accessorKey: "name",
    size: 240,
    minSize: 140,
    sortable: true,
    meta: { isName: true, flex: true },
  },
  {
    id: "type",
    header: t("synthetics.table.type"),
    accessorKey: "type",
    size: 90,
    minSize: 70,
    sortable: true,
  },
  {
    id: "interval",
    header: t("synthetics.table.interval"),
    accessorKey: "interval_secs",
    size: 90,
    minSize: 70,
    sortable: true,
  },
  {
    id: "lastStatus",
    header: t("synthetics.table.lastCheck"),
    accessorKey: "last_check_status",
    size: 120,
    minSize: 90,
    sortable: true,
  },
]);
</script>
