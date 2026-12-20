<template>
  <div class="flex h-full w-full flex-col gap-3" data-test="oncall-members">
    <OTable
      :data="filteredRows"
      :columns="columns"
      row-key="id"
      :frame="false"
      :pagination="filteredRows.length ? 'client' : 'none'"
      :show-global-filter="false"
      :row-class="rowClass"
      table-id="oncall-team-members"
      class="h-full min-h-0"
      data-test="oncall-members-table"
    >
      <template #toolbar>
        <div class="flex flex-1 flex-wrap items-center gap-2">
          <OSearchInput
            v-model="memberFilter"
            clearable
            class="min-w-0 flex-1 max-md:min-w-40"
            :placeholder="t('oncall.memberSearchShort')"
            data-test="oncall-members-search"
          />
          <OButton
            v-if="canConfigure"
            variant="primary"
            size="sm"
            icon-left="person-add"
            data-test="oncall-members-add-open"
            @click="openAddDialog"
          >
            {{ t("oncall.membersAddOpen") }}
          </OButton>
        </div>
      </template>

      <!-- The state badges are mutually exclusive on purpose: a person has one headline. -->
      <template #cell-person="{ row }">
        <span class="flex min-w-0 flex-col gap-0.5 py-1">
          <span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <OTruncatedText class="text-text-heading text-sm font-medium">
              {{ raw(row.name) }}
            </OTruncatedText>
            <OTag v-if="row.state === 'on_call'" variant="success-soft" size="sm">
              {{ t("oncall.badgeOnCallNow") }}
            </OTag>
            <OTag v-else-if="row.state === 'next'" variant="primary-soft" size="sm">
              {{ t("oncall.badgeNextUp") }}
            </OTag>
            <span v-else-if="row.away" class="flex items-center gap-1">
              <OTag variant="warning-soft" size="sm" :data-test="`oncall-members-away-${row.id}`">
                {{ awayLabel(row.away) }}
              </OTag>
            </span>
            <OTag v-if="row.unreachable" variant="error-soft" size="sm">
              {{ t("oncall.contactUnreachable") }}
            </OTag>
          </span>
          <OTruncatedText class="text-text-secondary text-xs">{{
            raw(row.user_email)
          }}</OTruncatedText>
        </span>
      </template>

      <template #cell-reach="{ row }">
        <span class="flex min-w-0 flex-col gap-0.5">
          <OnCallChannelChips
            :email="row.user_email"
            :channels="row.reach?.channels ?? []"
            :would-land="row.reach?.would_a_page_land ?? true"
            :own="row.user_email.toLowerCase() === selfEmail"
          />
          <OTruncatedText
            v-if="pushOn && pushFlag(row.reach?.push, nowMicros, t)"
            class="text-text-secondary text-xs"
            :data-test="`oncall-members-push-flag-${row.id}`"
          >
            {{ pushFlag(row.reach?.push, nowMicros, t) }}
          </OTruncatedText>
        </span>
      </template>

      <template #cell-pages="{ row, value }">
        <ODataBarCell
          :value="row.pages"
          :max="pagesMax"
          :display="String(value)"
          :variant="row.pages > 0 && row.pages >= heavyLoad ? 'warning' : 'default'"
        />
      </template>

      <template #cell-nextShift="{ row }">
        <span class="flex flex-col gap-0.5">
          <OTruncatedText
            :class="row.rotation ? 'text-text-body text-sm' : 'text-text-muted text-sm'"
            :data-test="`oncall-members-shift-${row.id}`"
          >
            {{ shiftLine(row) }}
          </OTruncatedText>
          <OTruncatedText
            v-if="row.rotation"
            class="text-text-secondary text-xs"
            :data-test="`oncall-members-shift-rotation-${row.id}`"
          >
            {{ row.away ? t("oncall.shiftSkippedWhileAway") : raw(shiftRotation(row)) }}
          </OTruncatedText>
        </span>
      </template>

      <template #cell-actions="{ row }">
        <div class="flex items-center justify-end">
          <OButton
            v-if="mayMarkAway(row.user_email) && row.away"
            variant="ghost"
            size="icon-sm"
            icon-left="event-available"
            class="max-md:hidden"
            :aria-label="t('oncall.awayClear')"
            :data-test="`oncall-members-clear-away-${row.id}`"
            @click.stop="removeAbsence(row.away)"
          >
            <OTooltip side="bottom" :content="t('oncall.awayClear')" />
          </OButton>
          <OButton
            v-else-if="mayMarkAway(row.user_email)"
            variant="ghost"
            size="icon-sm"
            icon-left="event-busy"
            class="max-md:hidden"
            :aria-label="t('oncall.awayMark')"
            :data-test="`oncall-members-mark-away-${row.id}`"
            @click.stop="openAway(row.user_email)"
          >
            <OTooltip side="bottom" :content="t('oncall.awayMark')" />
          </OButton>
          <span v-else class="size-8 shrink-0 max-md:hidden" aria-hidden="true" />
          <OButton
            v-if="phonesOffered"
            variant="ghost"
            size="icon-sm"
            icon-left="phone-iphone"
            class="max-md:hidden"
            :aria-label="t('oncall.memberPhones')"
            :data-test="`oncall-members-phones-${row.id}`"
            @click.stop="phonesOf = row"
          >
            <OTooltip side="bottom" :content="t('oncall.memberPhones')" />
          </OButton>
          <OButton
            v-if="canConfigure"
            variant="ghost-destructive"
            size="icon-sm"
            icon-left="delete-outline"
            class="max-md:hidden"
            :aria-label="t('oncall.removeMember')"
            :data-test="`oncall-members-remove-${row.id}`"
            @click.stop="askToRemove(row)"
          >
            <OTooltip side="bottom" :content="t('oncall.removeMember')" />
          </OButton>
          <ODropdown
            v-if="canConfigure || phonesOffered || mayMarkAway(row.user_email)"
            side="bottom"
            align="end"
          >
            <template #trigger>
              <OButton
                icon-left="more-vert"
                variant="ghost"
                size="icon-xs-sq"
                class="md:hidden"
                :aria-label="t('oncall.moreActions')"
                data-test="oncall-members-row-more-actions"
                @click.stop
              />
            </template>
            <ODropdownItem
              v-if="mayMarkAway(row.user_email) && row.away"
              icon-left="event-available"
              class="md:hidden"
              :data-test="`oncall-members-clear-away-${row.id}-menu`"
              @select="removeAbsence(row.away)"
            >
              <span>{{ t("oncall.awayClear") }}</span>
            </ODropdownItem>
            <ODropdownItem
              v-else-if="mayMarkAway(row.user_email)"
              icon-left="event-busy"
              class="md:hidden"
              :data-test="`oncall-members-mark-away-${row.id}-menu`"
              @select="openAway(row.user_email)"
            >
              <span>{{ t("oncall.awayMark") }}</span>
            </ODropdownItem>
            <ODropdownItem
              v-if="phonesOffered"
              icon-left="phone-iphone"
              class="md:hidden"
              :data-test="`oncall-members-phones-${row.id}-menu`"
              @select="phonesOf = row"
            >
              <span>{{ t("oncall.memberPhones") }}</span>
            </ODropdownItem>
            <ODropdownItem
              v-if="canConfigure"
              icon-left="delete-outline"
              variant="destructive"
              class="md:hidden"
              :data-test="`oncall-members-remove-${row.id}-menu`"
              @select="askToRemove(row)"
            >
              <span>{{ t("oncall.removeMember") }}</span>
            </ODropdownItem>
          </ODropdown>
        </div>
      </template>

      <template #empty>
        <OEmptyState
          size="hero"
          preset="no-oncall-members"
          :filtered="!!memberFilter"
          :hide-action="!canConfigure && !memberFilter"
          data-test="oncall-members-empty"
          @action="(id) => (id === 'clear-filters' ? (memberFilter = '') : focusMemberPicker())"
        />
      </template>
    </OTable>

    <ODialog
      v-model:open="addOpen"
      size="md"
      :title="t('oncall.membersAddOpen')"
      :primary-button-label="
        pendingEmails.length
          ? t('oncall.membersAddCta', { count: pendingEmails.length }, pendingEmails.length)
          : t('oncall.membersAddOpen')
      "
      :secondary-button-label="t('oncall.cancel')"
      :primary-button-disabled="!pendingEmails.length"
      :primary-button-loading="adding"
      primary-button-data-test="oncall-members-add-btn"
      data-test="oncall-members-add-dialog"
      @click:primary="addMembers"
      @click:secondary="addOpen = false"
    >
      <div class="flex flex-col gap-3">
        <OSelect
          v-if="!userLookupFailed"
          ref="memberPickerRef"
          v-model="selected"
          multiple
          searchable
          :label="t('oncall.membersPickerLabel')"
          :placeholder="t('oncall.memberPickPlaceholder')"
          :options="userOptions"
          :loading="loadingUsers"
          data-test="oncall-members-user-select"
        >
          <!-- The picked people are listed once, below; chips here would say it twice. -->
          <template #trigger>
            <span class="text-select-placeholder flex-1 truncate text-start text-sm">
              {{ t("oncall.memberPickPlaceholder") }}
            </span>
          </template>
        </OSelect>
        <OInput
          v-else
          ref="memberPickerRef"
          v-model="fallbackEmails"
          :label="t('oncall.membersPickerLabel')"
          :placeholder="t('oncall.memberEmailPlaceholder')"
          :help-text="t('oncall.memberEmailFallbackHint')"
          data-test="oncall-members-email-input"
        />

        <ul
          v-if="selected.length"
          class="flex flex-col gap-1"
          data-test="oncall-members-add-staged"
        >
          <li
            v-for="email in selected"
            :key="email"
            class="flex items-center justify-between gap-2"
            :data-test="`oncall-members-add-staged-${email}`"
          >
            <span class="flex min-w-0 flex-col">
              <OTruncatedText class="text-text-heading text-sm">{{
                raw(nameOf(email))
              }}</OTruncatedText>
              <OTruncatedText v-if="nameOf(email) !== email" class="text-text-secondary text-xs">{{
                raw(email)
              }}</OTruncatedText>
            </span>
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="close"
              :aria-label="t('oncall.membersAddUnstage', { name: raw(nameOf(email)) })"
              :data-test="`oncall-members-add-unstage-${email}`"
              @click="selected = selected.filter((one) => one !== email)"
            >
              <OTooltip
                side="bottom"
                :content="t('oncall.membersAddUnstage', { name: raw(nameOf(email)) })"
              />
            </OButton>
          </li>
        </ul>

        <!-- What the server will do with them, worked out the way it places a new member. -->
        <OText v-if="pendingEmails.length" variant="meta" data-test="oncall-members-add-outcome">
          {{ addOutcome }}
        </OText>
      </div>
    </ODialog>

    <OnCallMemberDevicesDrawer
      v-if="phonesOffered"
      :open="!!phonesOf"
      :user-email="phonesOf?.user_email ?? ''"
      :name="phonesOf?.name ?? ''"
      @update:open="(value: boolean) => !value && (phonesOf = null)"
    />

    <OnCallAwayDialog
      v-model:open="awayOpen"
      :email="awayEmail"
      :timezone="timezone"
      @saved="onAwaySaved"
    />

    <ConfirmDialog
      :model-value="!!memberToRemove && removeBlocker === null"
      :title="removeTitle"
      :message="removeMessage"
      :ok-label="
        isLastMember(memberToRemove)
          ? t('oncall.removeLastMemberConfirm')
          : t('oncall.removeMemberConfirm')
      "
      ok-variant="destructive"
      focus-cancel
      @update:ok="confirmRemoveMember"
      @update:cancel="memberToRemove = null"
    />

    <ODialog
      :open="!!memberToRemove && removeBlocker !== null"
      size="sm"
      :title="removeTitle"
      :primary-button-label="t('common.close')"
      data-test="oncall-members-remove-blocked-dialog"
      @update:open="(open: boolean) => !open && (memberToRemove = null)"
      @click:primary="memberToRemove = null"
    >
      <div class="flex flex-col gap-2">
        <OText variant="body">
          {{
            t("oncall.removeLastMemberBlocked", {
              email: raw(memberToRemove?.user_email ?? ""),
              team: raw(teamName),
            })
          }}
        </OText>
        <OText variant="meta" data-test="oncall-members-remove-blocked-reason">
          {{ removeBlocker }}
        </OText>
      </div>
    </ODialog>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { useStore } from "vuex";

import ConfirmDialog from "@/components/ConfirmDialog.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODataBarCell from "@/lib/core/Table/cells/ODataBarCell.vue";
import OnCallAwayDialog from "@/components/oncall/OnCallAwayDialog.vue";
import OnCallChannelChips from "@/components/oncall/OnCallChannelChips.vue";
import OnCallMemberDevicesDrawer from "@/components/oncall/OnCallMemberDevicesDrawer.vue";
import { useOnCallClock } from "@/composables/useOnCallClock";
import { queryClient } from "@/composables/query/queryClient";
import { useOnCallPermissions } from "@/composables/useOnCallPermissions";
import {
  addTeamMembersMutation,
  deleteUnavailabilityMutation,
  removeTeamMemberMutation,
  resolvedScheduleQuery,
  teamScheduleQuery,
  unavailabilityQuery,
  whoIsOnCallQuery,
} from "@/services/oncall.queries";
import { useMutation } from "@tanstack/vue-query";
import { orgUsersQuery } from "@/services/users.queries";
import type {
  MemberReachability,
  OnCallPosition,
  OnCallTeamMember,
  ResolvedSegment,
  Rotation,
  TeamLoad,
  TeamReachability,
  Unavailability,
} from "@/ts/interfaces/oncall";
import { MICROS_PER_DAY } from "@/ts/interfaces/oncall";
import oncallService from "@/services/oncall";
import { licenseDeniedFeatures } from "@/utils/featureGate";
import { formatInZone, listInLocale, pushFlag, rotationMembers } from "@/utils/oncall";
import { isOrgAdmin } from "@/utils/orgAdmin";
import { serverMessageOf, statusOf } from "@/utils/slackLink";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OText from "@/lib/core/Typography/OText.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { I18nText } from "@/types/i18n";
import { raw, useI18nTyped } from "@/types/i18n";

const props = withDefaults(
  defineProps<{
    teamId: string;
    /** Named in the remove confirm's title. */
    teamName?: string;
    members: OnCallTeamMember[];
    rotations?: Rotation[];
    timezone: string;
    /**
     * Who holds the pager right now, one entry per rotation — the badge and the
     * row rail. A rotation with a gap is absent rather than null-held.
     */
    onCallNow?: OnCallPosition[];
    /** Would a page land, per person. The verdicts are the server's. */
    reachability?: TeamReachability | null;
    /** Pages carried per person, for the magnitude bars. */
    load?: TeamLoad | null;
    /** May change on-call configuration; off hides adding, removing and booking somebody else's absence. */
    canConfigure?: boolean;
  }>(),
  {
    rotations: () => [],
    onCallNow: () => [],
    reachability: null,
    load: null,
    canConfigure: true,
  },
);
const emit = defineEmits<{
  changed: [];
  /** The last member was removed, and the team with them. */
  "team-deleted": [];
  "open-schedule": [];
  licenseDenied: [features: string[]];
}>();

function noteDenial(err: unknown) {
  const denied = licenseDeniedFeatures(err);
  if (denied) emit("licenseDenied", denied);
}

const { t, locale } = useI18nTyped();
const { noteConfigurationDenied } = useOnCallPermissions();

const store = useStore();
const orgId = computed(() => store.state.selectedOrganization.identifier);
const nowMicros = useOnCallClock();
/// Only an org admin may read another member's phones; the server's 403 is the real check.
const orgAdmin = computed(() => isOrgAdmin(store.state));
const pushOn = computed(() => store.state.zoConfig?.oncall_push_on === true);
/// Phones are offered only to an org admin, and only while this deployment sends push.
const phonesOffered = computed(() => pushOn.value && orgAdmin.value);

// Getter form: the tab outlives a team switch, and a bound id would write to the one it opened on.
const addMembersWrite = useMutation(() => addTeamMembersMutation(orgId.value, props.teamId));
const removeMemberWrite = useMutation(() => removeTeamMemberMutation(orgId.value, props.teamId));
const deleteAbsenceWrite = useMutation(() => deleteUnavailabilityMutation(orgId.value));

/// Which rotation, if any, actually pages this person. Adding somebody to a
/// team does not put them in the paging order, and that gap is where "why
/// wasn't I paged" comes from.
///
/// Searched through the shift RULES: a rotation is a named position and holds
/// no roster of its own, so a person is on one when any of its rules names
/// them.
function rotationOf(email: string): string | null {
  return (
    props.rotations?.find((rotation) =>
      rotationMembers(rotation).some((m) => m.toLowerCase() === email.toLowerCase()),
    )?.name ?? null
  );
}

/// The window worth marking: an absence sixty days out is real but not this
/// table's news. Fetched org-wide and filtered to this team's emails.
const ABSENCE_WINDOW_DAYS = 60;
/// Far enough to name the next handover for a weekly rota, short enough that
/// the answer is still "soon" rather than a calendar.
const SHIFT_HORIZON_DAYS = 14;

const absences = ref<Unavailability[]>([]);
const segments = ref<ResolvedSegment[]>([]);
const awayOpen = ref(false);
const awayEmail = ref("");

async function fetchAbsences() {
  try {
    const now = Date.now() * 1000;
    absences.value = await queryClient.fetchQuery(
      unavailabilityQuery(orgId.value, undefined, now, now + ABSENCE_WINDOW_DAYS * MICROS_PER_DAY),
    );
  } catch (err) {
    noteDenial(err);
    absences.value = [];
  }
}

/// The engine's own next fortnight, one read per rotation; on failure the column falls back to naming the rotation.
async function fetchSegments() {
  try {
    const now = Date.now() * 1000;
    const rotations = props.rotations ?? [];
    const answers = await Promise.all(
      rotations.map((rotation) =>
        queryClient.fetchQuery(
          resolvedScheduleQuery(
            orgId.value,
            props.teamId,
            now,
            now + SHIFT_HORIZON_DAYS * MICROS_PER_DAY,
            rotation.id,
          ),
        ),
      ),
    );
    // The primary may answer without echoing its own id.
    segments.value = answers.flatMap((lane, index) =>
      lane.map((segment) => ({
        ...segment,
        rotation_id: segment.rotation_id || rotations[index].id,
      })),
    );
  } catch (err) {
    noteDenial(err);
    segments.value = [];
  }
}

/// The absence worth a chip: current first, else the next upcoming one.
function awayOf(email: string): Unavailability | null {
  const mine = absences.value
    .filter((a) => a.user_email.toLowerCase() === email.toLowerCase())
    .sort((a, b) => a.start_at - b.start_at);
  return mine[0] ?? null;
}

// The team's clock, the same one the absence was entered on.
function awayLabel(absence: Unavailability): I18nText {
  const fmt = (micros: number) =>
    formatInZone(micros, props.timezone, { day: "numeric", month: "short" });
  return Date.now() * 1000 >= absence.start_at
    ? t("oncall.awayUntil", { date: raw(fmt(absence.end_at)) })
    : t("oncall.awayWindow", { from: raw(fmt(absence.start_at)), to: raw(fmt(absence.end_at)) });
}

/// Anybody may book their own absence; booking somebody else's is a configuration write.
function mayMarkAway(email: string): boolean {
  return props.canConfigure || email.toLowerCase() === selfEmail.value;
}

function openAway(email: string) {
  awayEmail.value = email;
  awayOpen.value = true;
}

async function onAwaySaved() {
  // Unforced: the write expired both scopes, so these repaint the refs from one server read.
  await Promise.all([fetchAbsences(), fetchSegments()]);
  // The rota moves the away person's turn, so the schedule tab's answer just changed too.
  emit("changed");
}

async function removeAbsence(absence: Unavailability) {
  try {
    await deleteAbsenceWrite.mutateAsync(absence.id);
    toast({ variant: "success", message: t("oncall.awayRemoved") });
    // Unforced: the write expired both scopes, so these repaint the refs from one server read.
    await Promise.all([fetchAbsences(), fetchSegments()]);
    emit("changed");
  } catch (err: unknown) {
    noteConfigurationDenied(err);
    toast({
      variant: "error",
      message:
        statusOf(err) === 403
          ? t("oncall.configDenied")
          : raw(serverMessageOf(err)) || t("oncall.awayRemoveFailed"),
    });
  }
}

// ── The row ───────────────────────────────────────────────────────
// One person, and the four things the tab exists to answer about them: can we
// reach them, how much have they carried, when are they on next, and are they
// in the paging order at all.

type MemberState = "on_call" | "next" | "rostered" | "idle";

interface MemberRow extends OnCallTeamMember {
  /** Display name, or the email when the org has no name on file. */
  name: string;
  state: MemberState;
  rotation: string | null;
  away: Unavailability | null;
  reach: MemberReachability | null;
  pages: number;
  unreachable: boolean;
}

const STATE_RANK: Record<MemberState, number> = { on_call: 0, next: 1, rostered: 2, idle: 3 };

const selfEmail = computed(() => String(store.state.userInfo?.email ?? "").toLowerCase());
const holders = computed(() => new Set(props.onCallNow.map((s) => s.user_email.toLowerCase())));
const nextHolders = computed(
  () =>
    new Set(
      props.onCallNow
        .map((s) => s.next_user_email?.toLowerCase())
        .filter((e): e is string => Boolean(e)),
    ),
);

function lookup<T extends { user_email: string }>(list: T[] | undefined, email: string) {
  const key = email.toLowerCase();
  return list?.find((x) => x.user_email.toLowerCase() === key) ?? null;
}

/// On call, then next, then merely rostered, then the people no rotation
/// pages. Alphabetical inside each band: the tab's first question is "who is
/// holding it", not "whose name starts with A".
const rows = computed<MemberRow[]>(() => {
  const enriched = props.members.map((m) => {
    const email = m.user_email;
    const name = nameOf(email);
    const reach = lookup(props.reachability?.members, email);
    const rotation = rotationOf(email);
    const state: MemberState = holders.value.has(email.toLowerCase())
      ? "on_call"
      : nextHolders.value.has(email.toLowerCase())
        ? "next"
        : rotation
          ? "rostered"
          : "idle";
    return {
      ...m,
      name,
      state,
      rotation,
      away: awayOf(email),
      reach,
      pages: lookup(props.load?.members, email)?.pages ?? 0,
      unreachable: reach ? !reach.would_a_page_land : false,
    };
  });
  return enriched.sort(
    (a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || a.name.localeCompare(b.name),
  );
});

const memberFilter = ref("");

/// Filters the roster only — pagesMax/heavyLoad below keep reading `rows`.
const filteredRows = computed(() => {
  const q = memberFilter.value.trim().toLowerCase();
  if (!q) return rows.value;
  return rows.value.filter(
    (row) => row.name.toLowerCase().includes(q) || row.user_email.toLowerCase().includes(q),
  );
});

/// The bar's 100% reference. Computed over every member, not the visible page,
/// so paging cannot rescale the comparison mid-read.
const pagesMax = computed(() => Math.max(0, ...rows.value.map((r) => r.pages)));

/// Colour the bar only once somebody is carrying appreciably more than the
/// middle of the team — a rota is allowed to be slightly uneven.
const UNEVEN_FACTOR = 1.5;
const medianPages = computed(() => {
  const counted = rows.value.map((r) => r.pages).sort((a, b) => a - b);
  if (!counted.length) return 0;
  const mid = Math.floor(counted.length / 2);
  return counted.length % 2 ? counted[mid] : (counted[mid - 1] + counted[mid]) / 2;
});
const heavyLoad = computed(() => medianPages.value * UNEVEN_FACTOR);

/// Only the person actually holding the pager is tinted. Tinting every state
/// turns the table into a legend nobody reads.
const rowClass = (row: MemberRow) => (row.state === "on_call" ? "bg-status-success-bg" : "");

// ── Next shift ────────────────────────────────────────────────────

function segmentsFor(email: string): ResolvedSegment[] {
  const key = email.toLowerCase();
  return segments.value
    .filter((s) => s.user_email?.toLowerCase() === key)
    .sort((a, b) => a.from - b.from);
}

/// Weekday and time inside the week, a date beyond it — the two questions a
/// handover actually raises, and never both at once.
function whenLabel(micros: number): string {
  const withinWeek = micros - Date.now() * 1000 < 7 * MICROS_PER_DAY;
  return formatInZone(
    micros,
    props.timezone,
    withinWeek
      ? { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }
      : { weekday: "short", day: "numeric", month: "short" },
  );
}

/// Their current shift, else their earliest next one, across every rotation.
function shiftOf(email: string): ResolvedSegment | null {
  const now = Date.now() * 1000;
  const mine = segmentsFor(email).filter((s) => s.to > now);
  return mine.find((s) => s.from <= now) ?? mine[0] ?? null;
}

/// The rotation of the shift the line names, so the two lines of the cell never disagree.
function shiftRotation(row: MemberRow): string {
  const shift = shiftOf(row.user_email);
  const named = props.rotations?.find((rotation) => rotation.id === shift?.rotation_id)?.name;
  return named ?? row.rotation ?? "";
}

function shiftLine(row: MemberRow): I18nText {
  const shift = shiftOf(row.user_email);
  const now = Date.now() * 1000;
  if (shift && shift.from <= now) {
    return t("oncall.shiftNowUntil", { until: raw(whenLabel(shift.to)) });
  }
  if (shift) return t("oncall.shiftStartsAt", { at: raw(whenLabel(shift.from)) });
  // No resolved span for them — either the horizon is too short, or the
  // schedule never reaches them. The rotation tells us which.
  if (row.rotation) {
    return segments.value.length
      ? t("oncall.shiftNoneInHorizon", { days: SHIFT_HORIZON_DAYS })
      : t("oncall.shiftInRotation");
  }
  return t("oncall.notInRotation");
}

// ── Columns ───────────────────────────────────────────────────────

const columns = computed<OTableColumnDef<MemberRow>[]>(() => [
  {
    id: "person",
    header: t("oncall.person"),
    accessorFn: (row) => row.name,
    sortable: true,
    meta: { isName: true, autoWidth: true, fillRemaining: true },
  },
  {
    id: "reach",
    header: t("oncall.reachableVia"),
    accessorFn: (row) => row.reach?.deliverable_channels.length ?? 0,
    sortable: true,
    size: 150,
  },
  {
    id: "pages",
    header: t("oncall.pagesCarriedHeader", { days: props.load?.days ?? 30 }),
    accessorFn: (row) => row.pages,
    sortable: true,
    size: 190,
    meta: { align: "right" },
  },
  {
    id: "nextShift",
    header: t("oncall.nextShift"),
    accessorFn: (row) => STATE_RANK[row.state],
    sortable: true,
    size: 190,
  },
  {
    id: "actions",
    header: t("oncall.actions"),
    isAction: true,
    sortable: false,
    pinned: "right",
    size: 100,
    meta: { align: "center", actionCount: 2 },
  },
]);

// ── Adding people ─────────────────────────────────────────────────

const selected = ref<string[]>([]);
const fallbackEmails = ref("");
const adding = ref(false);
const addOpen = ref(false);

function openAddDialog() {
  selected.value = [];
  fallbackEmails.value = "";
  addOpen.value = true;
}
const memberPickerRef = ref<{ focus: () => void; $el?: HTMLElement } | null>(null);
// Every road into the add dialog passes here, so a reader who cannot write members never reaches a form that 403s.
function focusMemberPicker() {
  if (!props.canConfigure) return;
  openAddDialog();
  void nextTick(() => memberPickerRef.value?.focus());
}
// Exposed so the attention banner's "Add members" can land the cursor here even when this tab is already open.
defineExpose({ focusMemberPicker });
const orgUsers = ref<{ email: string; first_name?: string; last_name?: string }[]>([]);
const loadingUsers = ref(false);
// Losing the picker must not lose the ability to add anybody.
const userLookupFailed = ref(false);

const memberEmails = computed(() => new Set(props.members.map((m) => m.user_email.toLowerCase())));

/** Every org user; those already on the team are listed but cannot be picked twice. */
const userOptions = computed(() =>
  orgUsers.value.map((u) => {
    const name = nameOf(u.email);
    const option = {
      label: raw(name),
      value: u.email,
      subLabel: name === u.email ? undefined : raw(u.email),
      subLabelInline: true,
      searchText: `${name} ${u.email}`.toLowerCase(),
    };
    // The inline row draws no badge, so "on team" rides beside the email that tells two namesakes apart.
    return memberEmails.value.has(u.email.toLowerCase())
      ? {
          ...option,
          subLabel: t("oncall.membersOnTeamEmail", { email: raw(u.email) }),
          disabled: true,
        }
      : option;
  }),
);

/// Mirrors the server's `place_member`: simple rotations get the newcomer appended, layered ones need placing by hand.
const addOutcome = computed<I18nText>(() => {
  const rotations = props.rotations ?? [];
  const count = pendingEmails.value.length;
  if (!rotations.length) return t("oncall.membersAddOutcomeNew", { count }, count);
  const simple = rotations.every((rotation) => {
    const rules = rotation.shift_rules ?? [];
    return rules.length === 1 && !rules[0].restrictions?.length && !rules[0].priority;
  });
  if (!simple) return t("oncall.membersAddOutcomeManual", { count }, count);
  return t(
    "oncall.membersAddOutcomeAppend",
    {
      rotations: raw(
        listInLocale(
          rotations.map((r) => r.name),
          locale.value,
        ),
      ),
    },
    count,
  );
});

/** Comma/space/newline separated, so a pasted list works in the fallback. */
const pendingEmails = computed(() => {
  if (!userLookupFailed.value) return selected.value;
  return fallbackEmails.value
    .split(/[\s,;]+/)
    .map((e) => e.trim())
    .filter(Boolean);
});

/** The display name, or the email when the org has none on file. */
function nameOf(email: string): string {
  const user = orgUsers.value.find((u) => u.email.toLowerCase() === email.toLowerCase());
  const name = [user?.first_name, user?.last_name].filter(Boolean).join(" ").trim();
  return name || email;
}

async function fetchOrgUsers() {
  loadingUsers.value = true;
  try {
    orgUsers.value = await queryClient.fetchQuery(orgUsersQuery(orgId.value));
    userLookupFailed.value = false;
  } catch {
    // Not a toast: the form still works, and an error banner over a
    // degraded-but-usable control is noise.
    userLookupFailed.value = true;
  } finally {
    loadingUsers.value = false;
  }
}

/// Takes the list explicitly rather than defaulting to the picker: `@click`
/// hands its own event to the handler, so an optional parameter here would be
/// filled with a MouseEvent and quietly add nobody.
function addMembers() {
  void commitMembers(pendingEmails.value);
}

async function commitMembers(emails: string[]) {
  if (!emails.length) return;
  adding.value = true;
  const before = props.rotations ?? [];
  try {
    await addMembersWrite.mutateAsync(emails);
    selected.value = [];
    fallbackEmails.value = "";
    addOpen.value = false;
    emit("changed");
    await reportPlacement(emails, before);
  } catch (err: unknown) {
    noteConfigurationDenied(err);
    toast({
      variant: "error",
      message: raw(serverMessageOf(err)) || t("oncall.addMemberFailed"),
    });
  } finally {
    adding.value = false;
  }
}

/// Tells where the added people went, read from the schedule the add rewrote.
async function reportPlacement(emails: string[], before: Rotation[]) {
  let after: Rotation[] | null;
  try {
    after =
      (await queryClient.fetchQuery(teamScheduleQuery(orgId.value, props.teamId)))?.rotations ?? [];
  } catch (err) {
    noteDenial(err);
    after = null;
  }
  toast({
    ...placementMessage(emails, before, after),
    action: { label: t("oncall.openSchedule"), handler: () => emit("open-schedule") },
  });
}

/// A schedule that could not be re-read makes no claim; a person on no rotation is paged by nobody, so that is a warning.
function placementMessage(emails: string[], before: Rotation[], after: Rotation[] | null) {
  const names = (list: string[]) => raw(listInLocale(list.map(nameOf), locale.value));
  if (!after) {
    return {
      variant: "success" as const,
      message: t("oncall.membersAddedCount", { count: emails.length }, emails.length),
    };
  }
  const onRotation = (email: string, rotation: Rotation) =>
    rotationMembers(rotation).some((m) => m.toLowerCase() === email.toLowerCase());
  const unplaced = emails.filter((email) => !after.some((rotation) => onRotation(email, rotation)));
  if (unplaced.length) {
    return {
      variant: "warning" as const,
      message: t("oncall.membersNotPlaced", { names: names(unplaced) }, unplaced.length),
    };
  }
  const staffedBefore = new Set(
    before.filter((rotation) => rotationMembers(rotation).length).map((rotation) => rotation.id),
  );
  const joined = after
    .filter((rotation) => staffedBefore.has(rotation.id))
    .filter((rotation) => emails.some((email) => onRotation(email, rotation)))
    .map((rotation) => rotation.name);
  return {
    variant: "success" as const,
    message: joined.length
      ? t(
          "oncall.membersJoinEnd",
          { names: names(emails), rotations: raw(listInLocale(joined, locale.value)) },
          emails.length,
        )
      : t("oncall.membersAddedCount", { count: emails.length }, emails.length),
  };
}

const memberToRemove = ref<OnCallTeamMember | null>(null);
/** Why the team must stay, when removing its only member would have to delete it; null opens the usual confirm. */
const removeBlocker = ref<string | null>(null);

/// Opens the remove dialog; for the only member it first asks whether the team may go, so a refusal is said before the click.
async function askToRemove(member: OnCallTeamMember) {
  removeBlocker.value = null;
  if (isLastMember(member)) {
    try {
      const res = await oncallService.teamDeleteBlocker({
        org_identifier: orgId.value,
        team_id: props.teamId,
      });
      if (res.data?.blocked) removeBlocker.value = res.data.reason ?? "";
    } catch (err: unknown) {
      // The usual confirm still opens; the server refuses the remove with the reason if it must.
      console.warn("on-call delete-blocker read failed", err);
    }
  }
  memberToRemove.value = member;
}
const phonesOf = ref<MemberRow | null>(null);

// The title names who and from where, so the body can spend its words on what happens next.
const removeTitle = computed<I18nText>(() => {
  const name = raw(nameOf(memberToRemove.value?.user_email ?? ""));
  return props.teamName
    ? t("oncall.removeMemberTitleNamed", { name, team: raw(props.teamName) })
    : t("oncall.removeMemberTitlePerson", { name });
});

/// Whether the loaded roster says removing `member` empties the team; only the confirm's warning reads it.
function isLastMember(member: OnCallTeamMember | null): boolean {
  const email = member?.user_email.toLowerCase();
  return !!email && props.members.every((m) => m.user_email.toLowerCase() === email);
}

/// Who takes the removed person's current shifts (a cover is not the roster handing over), and which rotations reorder.
const removeMessage = computed<I18nText>(() => {
  if (isLastMember(memberToRemove.value)) {
    return t("oncall.removeLastMemberDeletesTeam", {
      email: raw(memberToRemove.value?.user_email ?? ""),
      team: raw(props.teamName),
    });
  }
  const email = memberToRemove.value?.user_email.toLowerCase() ?? "";
  const leaving = raw(nameOf(memberToRemove.value?.user_email ?? ""));
  const held = props.onCallNow.filter(
    (position) => position.user_email.toLowerCase() === email && !position.override_id,
  );
  const handovers = held.map((position) => {
    const next = position.next_user_email;
    const rotation = raw(position.rotation_name);
    return next && next.toLowerCase() !== email
      ? t("oncall.removeMemberHandsOver", { name: raw(nameOf(next)), leaving, rotation })
      : t("oncall.removeMemberLeavesGap", { leaving, rotation });
  });
  // Who these rotations put on call next is the server's shift maths, so the dialog names them without guessing.
  const reordered = (props.rotations ?? [])
    .filter((rotation) => !held.some((position) => position.rotation_id === rotation.id))
    .filter((rotation) => rotationMembers(rotation).some((m) => m.toLowerCase() === email))
    .map((rotation) => rotation.name);
  const reshuffle = reordered.length
    ? [
        t("oncall.removeMemberReorders", {
          rotations: raw(listInLocale(reordered, locale.value)),
        }),
      ]
    : [];
  return raw([t("oncall.removeMemberBody"), ...handovers, ...reshuffle].join(" "));
});

async function confirmRemoveMember() {
  const member = memberToRemove.value;
  memberToRemove.value = null;
  if (!member) return;
  try {
    const res = await removeMemberWrite.mutateAsync(member.user_email);
    // The server's answer, not the roster: someone may have joined since it loaded.
    if (res.data?.team_deleted) {
      toast({
        variant: "success",
        message: t("oncall.teamDeletedWithLastMember", { team: raw(props.teamName) }),
      });
      emit("team-deleted");
      return;
    }
    emit("changed");
    await reportOnCallAfterRemove(member.user_email);
  } catch (err: unknown) {
    noteConfigurationDenied(err);
    toast({
      variant: "error",
      message: raw(serverMessageOf(err)) || t("oncall.removeMemberFailed"),
    });
  }
}

/// Who holds each rotation now, read back after the remove: the confirm's prediction cannot see a second rotation's handover.
async function reportOnCallAfterRemove(email: string) {
  const name = raw(nameOf(email));
  let positions: OnCallPosition[];
  try {
    positions = await queryClient.fetchQuery(whoIsOnCallQuery(orgId.value, props.teamId));
  } catch (err) {
    noteDenial(err);
    toast({ variant: "success", message: t("oncall.memberRemoved", { name }) });
    return;
  }
  if (!positions.length) {
    toast({ variant: "warning", message: t("oncall.memberRemovedNobody", { name }) });
    return;
  }
  const holders = positions
    .map((position) => `${nameOf(position.user_email)} (${position.rotation_name})`)
    .join(", ");
  const held = new Set(positions.map((position) => position.rotation_id));
  const empty = (props.rotations ?? [])
    .filter((rotation) => !held.has(rotation.id))
    .map((rotation) => rotation.name);
  const onCall = t("oncall.memberRemovedOnCall", { name, holders: raw(holders) });
  if (!empty.length) {
    toast({ variant: "success", message: onCall });
    return;
  }
  // A rotation the remove left empty pages nobody, which is the part worth a warning.
  const gap = t("oncall.memberRemovedGap", { rotations: raw(listInLocale(empty, locale.value)) });
  toast({ variant: "warning", message: raw(`${onCall} ${gap}`) });
}

// A team switched under the tab is a different roster and a different schedule.
watch(() => props.teamId, fetchSegments);
// Contents, not ids: a roster edit keeps every id and still moves who is next.
watch(() => JSON.stringify(props.rotations ?? []), fetchSegments);

onMounted(() => {
  fetchOrgUsers();
  fetchAbsences();
  fetchSegments();
});
</script>
