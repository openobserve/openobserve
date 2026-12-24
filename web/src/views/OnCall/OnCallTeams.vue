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
    bleed
    data-test="oncall-teams-page"
    :title="t('oncall.teamsTitle')"
    icon="group-work"
  >
    <template #title-trail>
      <BetaBadge class="shrink-0" />
    </template>
    <template #actions>
      <OButton
        v-if="canConfigure"
        variant="primary"
        size="sm"
        icon-left="add"
        data-test="oncall-teams-add-btn"
        @click="openCreate"
      >
        {{ t("oncall.newTeam") }}
      </OButton>
    </template>

    <!-- With no team the empty state below is already the next step, so the bar would only repeat it. -->
    <OnCallSetupBanner
      v-if="teams.length && !notAvailable"
      class="px-page-edge shrink-0 pt-2"
      @create-team="openCreate"
    />
    <OnCallRelayBanner v-if="!notAvailable" class="px-page-edge shrink-0 pt-2" />

    <OTable
      ref="oTableRef"
      :error="loadError"
      :forbidden="forbidden"
      :frame="false"
      :data="filteredTeams"
      :columns="columns"
      row-key="id"
      :loading="loading"
      pagination="client"
      show-index
      table-id="oncall-teams-list"
      :persist-columns="showToolbar"
      :show-global-filter="false"
      :enable-column-resize="true"
      data-test="oncall-teams-table"
      :page-size="pageSize"
      :current-page="currentPage"
      :sort-by="sortBy"
      :sort-order="sortOrder"
      @row-click="openTeam"
      @update:current-page="currentPage = $event"
      @update:page-size="pageSize = $event"
      @update:sort-by="sortBy = $event"
      @update:sort-order="sortOrder = $event"
    >
      <!-- Search, columns and refresh have nothing to act on until a team exists. -->
      <template v-if="showToolbar" #toolbar>
        <div class="flex flex-1 items-center gap-2 max-md:contents">
          <OSearchInput
            v-model="search"
            class="flex-1"
            clearable
            :placeholder="t('oncall.searchTeamsPeople')"
            data-test="oncall-teams-search"
          />
        </div>
      </template>

      <template v-if="showToolbar" #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="lastUpdatedAt"
          :loading="loading"
          data-test="oncall-teams-refresh"
          @click="refreshTeams"
        />
      </template>

      <!-- The routing screen is the only place this fact lived, so a reader
           had to leave the list to learn who catches everything it can't
           place. -->
      <template #cell-name="{ row }">
        <span class="flex min-w-0 items-center gap-2">
          <OTruncatedText>{{ row.name }}</OTruncatedText>
          <EditorDraftDot
            v-if="teamDraftTimes.has(row.id)"
            :saved-at="teamDraftTimes.get(row.id) ?? null"
            :data-test="`oncall-teams-${row.id}-draft-dot`"
          />
          <OTag
            v-if="row.id === defaultTeamId"
            variant="primary-soft"
            size="sm"
            :data-test="`oncall-team-default-badge-${row.id}`"
          >
            {{ t("oncall.defaultTeamBadge") }}
            <OTooltip side="bottom" :content="t('oncall.defaultTeamBadgeTip')" />
          </OTag>
        </span>
      </template>

      <!-- The question this page is really asked: if something breaks now, who
           wakes up? Two columns rather than one stacked cell — a primary and a
           secondary in one box read as one long address, and neither could be
           sorted or scanned down the page on its own. -->
      <template #cell-primary="{ row }">
        <span v-if="onCallByTeam[row.id] === undefined" class="text-text-muted">
          {{ t("oncall.loadingShort") }}
        </span>
        <!-- Nobody in the primary pool is this page's one alarm, and it was
             invisible while a staffed secondary filled the cell they shared. -->
        <OTag
          v-else-if="!positionsByTeam[row.id]?.first"
          type="oncallCoverage"
          value="gap"
          size="sm"
          :data-test="`oncall-teams-primary-gap-${row.id}`"
        />
        <OnCallPersonName
          v-else
          truncate
          :email="positionsByTeam[row.id]!.first!.user_email"
          :data-test="`oncall-teams-primary-${row.id}`"
        />
      </template>

      <template #cell-secondary="{ row }">
        <span v-if="onCallByTeam[row.id] === undefined" class="text-text-muted">
          {{ t("oncall.loadingShort") }}
        </span>
        <!-- A team with no second pool is ordinary, not a gap: a muted dash,
             not the alarm colour the primary column spends. -->
        <span v-else-if="!(positionsByTeam[row.id]?.rest.length ?? 0)" class="text-text-muted">
          {{ raw("—") }}
        </span>
        <span v-else class="flex flex-col gap-0.5">
          <span
            v-for="position in positionsByTeam[row.id]?.rest ?? []"
            :key="position.rotation_id"
            class="flex flex-wrap items-center gap-1.5"
          >
            <OnCallPersonName
              truncate
              :email="position.user_email"
              :data-test="`oncall-teams-secondary-${row.id}-${position.rotation_id}`"
            />
            <!-- The header already says "secondary". Only a rotation the header
                 does not name has to announce itself. -->
            <OTag
              v-if="position.rotation_name.toLowerCase() !== 'secondary'"
              variant="default-soft"
              size="sm"
              :data-test="`oncall-teams-rotation-${row.id}-${position.rotation_id}`"
            >
              {{ raw(position.rotation_name) }}
            </OTag>
          </span>
        </span>
      </template>

      <!-- The default is set from the Edit drawer, so the row offers no action of its own for it. -->
      <template #cell-actions="{ row }">
        <div v-if="canConfigure" class="flex items-center justify-center gap-1">
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="edit"
            class="max-md:hidden"
            :aria-label="t('oncall.editTeam')"
            :data-test="`oncall-team-edit-${row.id}`"
            @click.stop="openEdit(row)"
          >
            <OTooltip side="bottom" :content="t('oncall.editTeam')" />
          </OButton>
          <!-- The server refuses to delete the default team, so its Delete stays in its slot and says why it is off. -->
          <OTooltip
            v-if="row.id === defaultTeamId"
            side="bottom"
            :content="t('oncall.deleteDefaultTeamBlocked')"
          >
            <OButton
              variant="ghost-destructive"
              size="icon-sm"
              icon-left="delete-outline"
              class="max-md:hidden"
              disabled
              focusable-unavailable
              :aria-label="t('oncall.deleteTeam')"
              :data-test="`oncall-team-delete-${row.id}`"
              @click.stop
            >
              <template #unavailable-reason>{{ t("oncall.deleteDefaultTeamBlocked") }}</template>
            </OButton>
          </OTooltip>
          <OButton
            v-else
            variant="ghost-destructive"
            size="icon-sm"
            icon-left="delete-outline"
            class="max-md:hidden"
            :aria-label="t('oncall.deleteTeam')"
            :data-test="`oncall-team-delete-${row.id}`"
            @click.stop="teamToDelete = row"
          >
            <OTooltip side="bottom" :content="t('oncall.deleteTeam')" />
          </OButton>
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                icon-left="more-vert"
                variant="ghost"
                size="icon-xs-sq"
                class="md:hidden"
                :aria-label="t('oncall.moreActions')"
                :data-test="`oncall-team-more-${row.id}`"
                @click.stop
              />
            </template>
            <ODropdownItem
              icon-left="edit"
              class="md:hidden"
              :data-test="`oncall-team-edit-${row.id}-menu`"
              @select="openEdit(row)"
            >
              <span>{{ t("oncall.editTeam") }}</span>
            </ODropdownItem>
            <ODropdownItem
              icon-left="delete-outline"
              variant="destructive"
              class="md:hidden"
              :disabled="row.id === defaultTeamId"
              :focusable-unavailable="row.id === defaultTeamId"
              :description="
                row.id === defaultTeamId ? t('oncall.deleteDefaultTeamBlocked') : undefined
              "
              :data-test="`oncall-team-delete-${row.id}-menu`"
              @select="teamToDelete = row"
            >
              <span>{{ t("oncall.deleteTeam") }}</span>
            </ODropdownItem>
          </ODropdown>
        </div>
      </template>

      <template #error>
        <OEmptyState
          size="hero"
          variant="error"
          illustration="broken-panel"
          :title="t('oncall.loadTeamsFailed')"
          :description="loadError ? raw(loadError) : undefined"
          :action-label="t('oncall.retry')"
          data-test="oncall-teams-error"
          @action="refreshTeams"
        />
      </template>

      <!-- One `#empty` template, branching inside it: two templates bound to
           the same slot is a lint error and only one of them was ever
           rendered. The capability answer wins — a deployment without on-call
           has no empty org to describe. -->
      <template #empty>
        <OEmptyState
          v-if="notAvailable"
          size="hero"
          icon="cloud-off"
          :title="t('oncall.notAvailableTitle')"
          :description="t('oncall.notAvailableDescription')"
          data-test="oncall-teams-not-available"
        />
        <OEmptyState
          v-else-if="!loading && search"
          size="hero"
          preset="no-oncall-teams"
          filtered
          data-test="oncall-teams-empty"
          @action="onEmptyAction"
        />
        <!-- The title and the card already say what to do; the preset's explainer lines are left out. -->
        <OEmptyState
          v-else-if="!loading"
          size="hero"
          illustration="users"
          variant="create"
          :title="t('emptyState.noOncallTeams.title')"
          :actions="NO_TEAMS_ACTIONS"
          data-test="oncall-teams-empty"
          @action="onEmptyAction"
        />
      </template>
    </OTable>

    <OnCallTeamForm
      v-model:open="formOpen"
      :team="editingTeam"
      offer-default
      :is-default="!!editingTeam && editingTeam.id === defaultTeamId"
      @saved="onSaved"
    />

    <!-- Named in the prompt: deleting the wrong rotation silently stops
         paging, and the team name is the only thing that distinguishes two
         otherwise identical rows. -->
    <ConfirmDialog
      :model-value="!!teamToDelete"
      :title="t('oncall.deleteTeamTitle')"
      :message-keypath="deleteTeamKeypath"
      :message-name="teamToDelete?.name"
      :ok-label="t('oncall.deleteTeam')"
      ok-variant="destructive"
      focus-cancel
      @update:ok="deleteTeam"
      @update:cancel="teamToDelete = null"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";

import BetaBadge from "@/components/common/BetaBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import type { EmptyStateAction } from "@/lib/core/EmptyState/presets";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";

import ConfirmDialog from "@/components/ConfirmDialog.vue";
import OnCallSetupBanner from "@/components/oncall/OnCallSetupBanner.vue";
import OnCallRelayBanner from "@/components/oncall/OnCallRelayBanner.vue";
import OnCallTeamForm from "@/components/oncall/OnCallTeamForm.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OnCallPersonName from "@/components/oncall/OnCallPersonName.vue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { useListViewState } from "@/composables/useListViewState";
import { useOnCallPermissions } from "@/composables/useOnCallPermissions";
import { useOnCallRoutingConfig } from "@/composables/useOnCallRoutingConfig";
import { useOnCallDefaultTeam } from "@/composables/useOnCallDefaultTeam";
import { queryClient } from "@/composables/query/queryClient";
import { deleteTeamMutation, oncallTeamsQuery, whoIsOnCallQuery } from "@/services/oncall.queries";
import { userKeys } from "@/services/users.querykeys";
import { useMutation } from "@tanstack/vue-query";
import type { OnCallPosition, OnCallTeam } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";
import { isOnCallUnavailable } from "@/utils/oncall";
import { licenseDeniedFeatures, type ForbiddenState } from "@/utils/featureGate";
import { toast } from "@/lib/feedback/Toast/useToast";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { dropScheduleDrafts, useScheduleDraftTimes } from "@/components/oncall/scheduleDrafts";
import { serverMessageOf, statusOf } from "@/utils/slackLink";

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const { canConfigure, noteConfigurationDenied } = useOnCallPermissions();
const { nameOf } = useOrgUserNames();
const { config: routingConfig, load: loadRoutingConfig } = useOnCallRoutingConfig();

const teams = ref<OnCallTeam[]>([]);
const loading = ref(false);
const lastUpdatedAt = ref<number | null>(null);
const loadError = ref<string | null>(null);
const forbidden = ref<ForbiddenState>(false);
const notAvailable = ref(false);
const savedView = useListViewState("oncall-teams", {
  search: "",
  currentPage: 1,
  pageSize: 20,
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
});
const search = ref(savedView.search);
const currentPage = ref(savedView.currentPage);
const pageSize = ref(savedView.pageSize);
const sortBy = ref(savedView.sortBy);
const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
const oTableRef = ref<any>(null);
const formOpen = ref(false);
const editingTeam = ref<OnCallTeam | null>(null);
const teamToDelete = ref<OnCallTeam | null>(null);
// Which row's test page is in flight — a page-wide flag would spin every row.
// Undefined = not fetched yet, so a team in flight reads as loading rather
// than as an empty rotation.
const onCallByTeam = ref<Record<string, OnCallPosition[]>>({});

const orgId = computed(() => store.state.selectedOrganization.identifier);
const defaultTeamId = computed(() => routingConfig.value?.default_team_id ?? "");

/// Where the deleted team's routed alerts land next: the default team if one is set, else the Unrouted queue.
const deleteTeamKeypath = computed<I18nKey>(() =>
  defaultTeamId.value ? "oncall.deleteTeamMessageToDefault" : "oncall.deleteTeamMessageToUnrouted",
);

const deleteTeamWrite = useMutation(() => deleteTeamMutation(orgId.value));

const scheduleDraftAt = useScheduleDraftTimes();
const policyDrafts = useEditorDraftIds("oncall_policy");

/// A team's schedule and its policy are both edited from the team, so one dot carries the newer draft.
const teamDraftTimes = computed(() => {
  const times = new Map<string, number>();
  for (const team of teams.value) {
    const newest = Math.max(scheduleDraftAt(team.id) ?? 0, policyDrafts.savedAt(team.id) ?? 0);
    if (newest > 0) times.set(team.id, newest);
  }
  return times;
});
const { setDefaultTeam } = useOnCallDefaultTeam(orgId);

// Named handler: `@click="fetchTeams"` would hand the MouseEvent to `force`.
const refreshTeams = () => fetchTeams(true);

/// The first rotation, and everything else.
///
/// Split by POSITION in the response rather than by a slot named "primary":
/// there is no keyword left to resolve, and every entry is an ordinary
/// rotation. A third rotation keeps its name and stays on the page rather than
/// being dropped by a column that only knows two.
///
/// A rotation that resolves to nobody is absent from the response, so `first`
/// being undefined IS the coverage gap — nothing has to check for a null holder.
const positionsByTeam = computed<
  Record<string, { first: OnCallPosition | undefined; rest: OnCallPosition[] }>
>(() =>
  Object.fromEntries(
    Object.entries(onCallByTeam.value).map(([teamId, held]) => [
      teamId,
      { first: held[0], rest: held.slice(1) },
    ]),
  ),
);

const columns = computed<OTableColumnDef<OnCallTeam>[]>(() => {
  // Read the split HERE rather than inside the accessor: the sort key has to
  // change with the rotations, and a closure that reads the ref lazily leaves
  // the table ordered on what it knew before the rotations landed.
  const held = positionsByTeam.value;
  const holders = (teamId: string, which: "first" | "rest") => {
    const entry = held[teamId];
    if (!entry) return "";
    const list = which === "first" ? (entry.first ? [entry.first] : []) : entry.rest;
    return list.map((position) => position.user_email).join(", ");
  };

  return [
    {
      id: "name",
      header: t("oncall.teamName"),
      accessorKey: "name",
      sortable: true,
      size: COL.name,
      minSize: 160,
      meta: { isName: true },
    },
    {
      // Sorted ascending an unstaffed pool has no holder to sort by, so the
      // gaps float to the top — the rows worth finding first.
      id: "primary",
      header: t("oncall.rolePrimary"),
      size: 220,
      minSize: 180,
      sortable: true,
      accessorFn: (row: OnCallTeam) => holders(row.id, "first"),
    },
    {
      id: "secondary",
      header: t("oncall.roleSecondary"),
      size: 220,
      minSize: 180,
      sortable: true,
      hideable: true,
      accessorFn: (row: OnCallTeam) => holders(row.id, "rest"),
    },
    {
      id: "timezone",
      header: t("oncall.timezone"),
      accessorKey: "timezone",
      sortable: true,
      hideable: true,
      size: 170,
    },
    {
      id: "description",
      header: t("oncall.description"),
      accessorFn: (row: OnCallTeam) => row.description || "—",
      sortable: true,
      hideable: true,
      size: COL.description,
      minSize: 200,
      // Free text and the widest value in the row, so it absorbs the leftover
      // width instead of every fixed column being stretched to fill it.
      meta: { flex: true },
    },
    {
      // Declared last because it renders last — OTable pins an action column to
      // the right edge. No `size`: OTable derives the exact width from the icon
      // count, and any number we pass can only make it wider than the buttons.
      id: "actions",
      header: t("oncall.actions"),
      isAction: true,
      sortable: false,
      pinned: "right",
      meta: { align: "center", actionCount: 2 },
    },
  ];
});

const showToolbar = computed(() => loading.value || teams.value.length > 0 || !!loadError.value);

const filteredTeams = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return teams.value;
  return teams.value.filter((team) =>
    [
      team.name,
      team.description ?? "",
      team.timezone,
      // "Which team would page Priya right now" is a question this list can
      // answer in one keystroke; without the holders it costs a drill-in per
      // team, which is the same search done by hand.
      ...(onCallByTeam.value[team.id] ?? []).flatMap((slot) => [
        slot.user_email,
        nameOf(slot.user_email),
      ]),
    ].some((field) => field.toLowerCase().includes(q)),
  );
});

watch(search, () => {
  currentPage.value = 1;
});
watch([search, currentPage, pageSize, sortBy, sortOrder], () => {
  Object.assign(savedView, {
    search: search.value,
    currentPage: currentPage.value,
    pageSize: pageSize.value,
    sortBy: sortBy.value,
    sortOrder: sortOrder.value,
  });
});
// The first load lands after mount and TanStack resets to page 0 on its own deferred queue; setTimeout(0) runs after it so the restored page wins.
let pageRestored = false;
watch(loading, (isLoading) => {
  if (isLoading || pageRestored) return;
  pageRestored = true;
  setTimeout(() => oTableRef.value?.restorePage?.(currentPage.value), 0);
});

async function fetchTeams(force = false) {
  loading.value = true;
  try {
    const options = oncallTeamsQuery(orgId.value);
    // A user refresh must reach the server; mount and post-write reads take the cache,
    // which the write's own invalidation has already expired.
    if (force) {
      await queryClient.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
        refetchType: "none",
      });
      // The New team drawer's member picker is this page's too; expired, its next open reads the server.
      await queryClient.invalidateQueries({
        queryKey: userKeys.users(orgId.value),
        exact: true,
        refetchType: "none",
      });
    }
    teams.value = await queryClient.fetchQuery(options);
    lastUpdatedAt.value = queryClient.getQueryState(options.queryKey)?.dataUpdatedAt ?? null;
    await fetchOnCallNow(force);
    loadError.value = null;
    notAvailable.value = false;
    forbidden.value = false;
  } catch (err: unknown) {
    // Feature-off (404) and OSS (403 "Not Supported") are the same calm fact,
    // not an error: nothing failed and there is nothing to retry. §G.8.1 —
    // the teams list IS the capability probe.
    if (isOnCallUnavailable(err)) {
      notAvailable.value = true;
      return;
    }
    // A license denial is not a failed read: the table shows the license copy, with no retry.
    const denied = licenseDeniedFeatures(err);
    if (denied) {
      forbidden.value = denied;
      return;
    }
    // The state, not a toast: a toast evaporates and leaves "no teams" on
    // screen, which reads as an unconfigured org rather than a failed read.
    loadError.value = serverMessageOf(err) ?? (err instanceof Error ? err.message : "");
  } finally {
    loading.value = false;
  }
}

// One request per team, in parallel. A team whose rotation fails to load is
// left out of the map rather than shown as unstaffed — claiming nobody is on
// call when we simply do not know would send someone chasing a phantom gap.
async function fetchOnCallNow(force = false) {
  const results = await Promise.all(
    teams.value.map(async (team) => {
      try {
        const options = whoIsOnCallQuery(orgId.value, team.id);
        if (force) {
          await queryClient.invalidateQueries({
            queryKey: options.queryKey,
            exact: true,
            refetchType: "none",
          });
        }
        return [team.id, await queryClient.fetchQuery(options)] as const;
      } catch {
        return null;
      }
    }),
  );
  onCallByTeam.value = Object.fromEntries(results.filter((r) => r !== null));
}

async function deleteTeam() {
  const team = teamToDelete.value;
  teamToDelete.value = null;
  if (!team) return;
  try {
    await deleteTeamWrite.mutateAsync(team.id);
    deleteEditorDraftsFor({ kind: "oncall_policy", org: orgId.value, entityId: team.id });
    dropScheduleDrafts({ org: orgId.value, teamId: team.id });
    toast({ variant: "success", message: t("oncall.teamDeleted") });
    // Unforced: the mutation expired the scope, so this read reaches the server
    // and repaints the rows this page holds in its own ref.
    await fetchTeams();
  } catch (err: unknown) {
    noteConfigurationDenied(err);
    toast({
      variant: "error",
      message:
        statusOf(err) === 403
          ? t("oncall.configDenied")
          : raw(serverMessageOf(err)) || t("oncall.deleteTeamFailed"),
    });
  }
}

// Mirrors the routing screen's own check: nominating a team is the one
// moment "nobody is on call" is still avoidable, so an unstaffed pick warns
// before it starts silently swallowing unrouted signals.
function openCreate() {
  editingTeam.value = null;
  formOpen.value = true;
}

function openEdit(team: OnCallTeam) {
  editingTeam.value = team;
  formOpen.value = true;
}

function openTeam(team: Pick<OnCallTeam, "id">) {
  router.push({
    name: "onCallTeamDetail",
    params: { teamId: team.id },
    query: { org_identifier: orgId.value },
  });
}

const NO_TEAMS_ACTIONS: EmptyStateAction[] = [
  { id: "create", icon: "add", titleKey: "emptyState.noOncallTeams.action" },
];

function onEmptyAction(id?: string) {
  if (id === "clear-filters") {
    search.value = "";
    return;
  }
  openCreate();
}

// A created team opens straight away: its members, schedule and ladder are set up there, not on this list.
async function onSaved(teamId: string, makeDefault = false) {
  const edited = editingTeam.value;
  formOpen.value = false;
  if (!edited && teamId) {
    openTeam({ id: teamId });
    return;
  }
  if (makeDefault && edited) await setDefaultTeam(edited);
  fetchTeams();
}

/// `?action=add` — somebody arrived here already meaning to create a team, and
/// making them find the button again is the same click twice. Sent by the setup
/// checklist's first step, which is the one place that knows the visitor has no
/// team at all.
///
/// The parameter is consumed rather than left in the URL: it describes an
/// intent that has now been acted on, and a refresh or a Back into this page
/// would otherwise reopen a form the reader had deliberately closed.
function syncFromRoute() {
  if (route.query.action !== "add") return;

  if (canConfigure.value) openCreate();

  const { action: _action, ...rest } = route.query;
  router.replace({ name: route.name ?? undefined, params: route.params, query: rest });
}

// Watched as well as read on mount: arriving with the intent a second time is a
// query change on a route that is already mounted.
watch(() => route.query.action, syncFromRoute);

onMounted(() => {
  fetchTeams();
  loadRoutingConfig(orgId.value);
  syncFromRoute();
});
</script>
