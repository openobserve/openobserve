<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { securityTime } from "@/utils/security/time";
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import { useStore } from "vuex";
import { RouterLink, useRoute, useRouter, type LocationQuery } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import SecurityAccessLock from "@/components/security/SecurityAccessLock.vue";
import { failedRequests, viewDenial, type AccessDenial } from "@/composables/useAccessStore";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTimeline from "@/lib/data/Timeline/OTimeline.vue";
import OTimelineItem from "@/lib/data/Timeline/OTimelineItem.vue";
import type { TimelineItemVariant } from "@/lib/data/Timeline/OTimelineItem.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import SecurityRecordDrawer, {
  type RecordFact,
  type RecordTab,
} from "@/components/security/SecurityRecordDrawer.vue";
import SecurityKeyValues from "@/components/security/SecurityKeyValues.vue";
import SecurityCaseCloseDialog, {
  type CloseResultRow,
  type HighPriorityCase,
} from "@/components/security/SecurityCaseCloseDialog.vue";
import {
  suppressOf,
  type CaseCloseForm,
} from "@/components/security/SecurityCaseCloseDialog.schema";
import SecurityCaseFiringEvidence from "@/components/security/SecurityCaseFiringEvidence.vue";
import SecurityCaseHuntEvidence from "@/components/security/hunts/SecurityCaseHuntEvidence.vue";
import SecurityCaseSettingsDialog from "@/components/security/SecurityCaseSettingsDialog.vue";
import SecurityCaseEscalateDialog from "@/components/security/SecurityCaseEscalateDialog.vue";
import LinkedRecordTag from "@/components/shared/LinkedRecordTag.vue";
import SecuritySuppressions from "@/components/security/SecuritySuppressions.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import SecurityCaseBulkBar, {
  type BulkAssignee,
} from "@/components/security/SecurityCaseBulkBar.vue";
import SecurityCaseMergeDialog from "@/components/security/SecurityCaseMergeDialog.vue";
import SecurityCaseSlaBadge from "@/components/security/SecurityCaseSlaBadge.vue";
import SecurityCaseQueueBar from "@/components/security/SecurityCaseQueueBar.vue";
import SecurityCaseHandoffDialog from "@/components/security/SecurityCaseHandoffDialog.vue";
import SecurityCaseBulkHandoffDialog from "@/components/security/SecurityCaseBulkHandoffDialog.vue";
import { handsOff } from "@/components/security/SecurityCaseHandoffDialog.schema";
import SecurityTeamsDialog from "@/components/security/SecurityTeamsDialog.vue";
import SecurityCaseSuppressDialog from "@/components/security/SecurityCaseSuppressDialog.vue";
import type {
  CaseSuppressForm,
  SuppressDuration,
} from "@/components/security/SecurityCaseSuppressDialog.schema";
import securityCases, {
  MAX_BULK_IDS,
  MAX_MERGE_SOURCES,
  type BulkCaseResult,
  type BulkCaseUpdate,
  type CasePriority,
  type CaseAssignee,
  type CaseRow,
  type CaseSearchFilters,
  type CaseHandoff,
  type DurationSummary,
  type QueueFilters,
  type QueueSort,
  type QueueView,
  type SecurityCaseStats,
  type SlaState,
  type StatsWindow,
} from "@/services/securityCases";
import {
  bulkUpdateCasesMutation,
  caseAssigneesQuery,
  caseMatchIdsQuery,
  caseSearchQuery,
  caseSettingsQuery,
  caseStatsQuery,
  deleteQueueViewMutation,
  handoffCaseMutation,
  mergeCasesMutation,
  queueViewsQuery,
  saveQueueViewMutation,
  securityCaseKeys,
  securityTeamsQuery,
  suppressFromCaseMutation,
} from "@/services/securityCases.queries";
import {
  SLA_STATES,
  activeView,
  handedToSince,
  sameFilters,
  spanText,
  teamLabel,
} from "@/utils/security/caseQueue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import incidentsService, { type IncidentWithAlerts } from "@/services/incidents";
import { readableAlertName } from "@/utils/security/detection";
import { useRcaTrigger } from "@/composables/useRcaTrigger";
import config from "@/aws-exports";
import IncidentAutoResolve from "@/components/alerts/IncidentAutoResolve.vue";
import AutoResolveEntityStatus from "@/components/autoresolve/AutoResolveEntityStatus.vue";
import AutoResolveUnblockDialog from "@/components/autoresolve/AutoResolveUnblockDialog.vue";
import SecurityCaseAnalysis from "@/components/security/SecurityCaseAnalysis.vue";
import SecurityCaseRiskReasons from "@/components/security/SecurityCaseRiskReasons.vue";
import SecurityIntelMatchPanel from "@/components/security/SecurityIntelMatchPanel.vue";
import { autoresolveIncidentQuery } from "@/services/autoresolve.queries";
import { isForbidden, type AutoResolveResponseEntity } from "@/services/autoresolve";
import {
  caseStateChip,
  entityNoun,
  responseState,
  sharedKind,
  type CaseStateChip,
  type ResponseState,
} from "@/utils/autoresolve/responseText";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import {
  rcaPageRecommendation,
  rcaVerdictDetails,
  type RcaVerdictView,
} from "@/utils/incidents/rcaSummary";
import type { RcaFiringScope } from "@/components/alerts/rca/rcaLight";
import { useSiemDetections } from "@/composables/security/useSiemDetections";
import { runPool } from "@/composables/security/useSecurityStreamPlans";
import { isForbiddenError, useSecurityAccess } from "@/composables/security/useSecurityAccess";
import {
  CASE_STATUSES,
  ENTITY_ICON,
  STATUS_VARIANT,
  TRANSITIONS,
  activitySpan,
  caseDetectionId,
  caseDetections,
  caseEntities,
  caseFirings,
  firingRange,
  groupValueRows,
  splitCaseTriggers,
  timeToClose,
  toTimeline,
  toneOfPriority,
  type CaseStatus,
  type IncidentEventRaw,
  type TimelineEntry,
} from "@/utils/security/cases";
import {
  severityRailColor,
  severityTagValue,
  toneLabelKey,
  toneOfSigmaLevel,
} from "@/utils/security/severity";
import { formatElapsed, formatEventCount, formatRelativeCompact } from "@/utils/formatters";
import { shortList } from "@/utils/shortList";
import { useNow } from "@/composables/useNow";
import {
  DEFAULT_QUIET_AFTER_HOURS,
  MAX_LISTED_ENTITIES,
  MAX_RELATED_CASES,
  MAX_SPLIT_LINKS,
  caseLinksOf,
  collapseRuns,
  decisionsFirst,
  entitySummary,
  isQuiet,
  linkText,
  linkedName,
  previewSize,
  sharedEntitiesText,
  type CaseLinks,
  type EntitySummary,
  type LinkKey,
} from "@/utils/security/caseGrouping";
import { caseReason, caseWhy } from "@/utils/security/caseWhy";
import {
  isCaseUnread,
  markCaseSeen,
  readCaseSeen,
  unreadFirst,
  type CaseSeenMap,
} from "@/utils/security/caseSeen";

const { t, locale } = useI18nTyped();
const store = useStore();
const { canTriage, canAuthor, canAdmin, canOpenIncident, canLinkIncident } = useSecurityAccess();
/** Escalating opens a new incident or links an existing one; with neither grant it would only 403. */
const canEscalate = computed(() => canOpenIncident.value || canLinkIncident.value);
const route = useRoute();
const router = useRouter();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");
// The gate of the incident page's AutoResolve section: licence and deployment flag.
const autoresolveOn = computed(
  () => config.isEnterprise == "true" && store.state.zoConfig?.autoresolve_enabled === true,
);

const { byName, byId, listedIds, load: loadDetections } = useSiemDetections();

const PRIORITIES: CasePriority[] = ["P1", "P2", "P3", "P4"];
/** `null` is the working queue (New and Investigating); `all` adds Closed. */
type StatusFilter = CaseStatus | "all" | null;
const ALL_STATUSES = "all";
const NEEDS_APPROVAL = "needs_approval" as const;
const DRAWER_TABS = ["overview", "alerts", "timeline", "analysis", "response"];
const WORKING_STATUSES: CaseStatus[] = ["open", "acknowledged"];
const one = (v: unknown) => (typeof v === "string" ? v : "");
/** The page state a URL names; the URL is its source of truth. */
function urlState(query: LocationQuery) {
  const status = one(query.status);
  const response = one(query.response) === NEEDS_APPROVAL ? NEEDS_APPROVAL : null;
  return {
    // "Needs approval" spans every working status, so a link carrying both keeps only it.
    status: (!response && (CASE_STATUSES.includes(status as CaseStatus) || status === ALL_STATUSES)
      ? status
      : null) as StatusFilter,
    priority: one(query.priority)
      .split(",")
      .filter((p): p is CasePriority => PRIORITIES.includes(p as CasePriority)),
    detection: one(query.detection).split(",").filter(Boolean),
    assignee: one(query.assignee) || null,
    team: one(query.team).split(",").filter(Boolean),
    sla: one(query.sla)
      .split(",")
      .filter((s): s is SlaState => SLA_STATES.includes(s as SlaState)),
    sort: (one(query.sort) === "sla" ? "sla" : "activity") as QueueSort,
    entity: one(query.entity).trim(),
    q: one(query.q).trim(),
    case: one(query.case) || null,
    response,
    // Read on arrival only, so a link can open the case on its Response tab.
    tab: DRAWER_TABS.includes(one(query.tab)) ? one(query.tab) : null,
  };
}
const initial = urlState(route.query);
const statusFilter = ref<StatusFilter>(initial.status);
const priorityFilter = ref<CasePriority[]>(initial.priority);
const detectionFilter = ref<string[]>(initial.detection);
const assigneeFilter = ref<string | null>(initial.assignee);
const teamFilter = ref<string[]>(initial.team);
const slaFilter = ref<SlaState[]>(initial.sla);
const sortOrder = ref<QueueSort>(initial.sort);
const entityFilter = ref(initial.entity);
const search = ref(initial.q);
const selectedId = ref<string | null>(initial.case);
const responseFilter = ref<typeof NEEDS_APPROVAL | null>(initial.response);
const currentPage = ref(1);
const pageSize = ref(50);

// Typing must not fire a server search per keystroke, nor write the URL per keystroke.
const SEARCH_DEBOUNCE_MS = 300;
const debouncedSearch = ref(search.value.trim());
const debouncedEntity = ref(entityFilter.value.trim());
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

const pageRoute = route.name;
let holdWrites = false;
/** Tag of the page's latest URL write not yet landed; a landing without it came from outside. */
let ownWrite: string | null = null;
let writeSeq = 0;
// History entries outlive this instance, so tags carry an instance id an older page can't have written.
const instanceId = Math.random().toString(36).slice(2);
function syncUrl() {
  if (holdWrites) return;
  const query: Record<string, string> = { org_identifier: orgId.value };
  if (statusFilter.value) query.status = statusFilter.value;
  if (priorityFilter.value.length) query.priority = priorityFilter.value.join(",");
  if (detectionFilter.value.length) query.detection = detectionFilter.value.join(",");
  if (assigneeFilter.value) query.assignee = assigneeFilter.value;
  if (teamFilter.value.length) query.team = teamFilter.value.join(",");
  if (slaFilter.value.length) query.sla = slaFilter.value.join(",");
  if (sortOrder.value !== "activity") query.sort = sortOrder.value;
  if (debouncedEntity.value) query.entity = debouncedEntity.value;
  if (debouncedSearch.value) query.q = debouncedSearch.value;
  if (responseFilter.value) query.response = responseFilter.value;
  if (selectedId.value) query.case = selectedId.value;
  // The router skips a replace equal to the current URL, and any replace cancels an older pending one.
  ownWrite = `${instanceId}:${++writeSeq}`;
  void router.replace({ query, state: { casesWrite: ownWrite } });
}
/** Applies several state changes as one: a single URL write after them, or none. */
function batched(change: () => void, write: boolean) {
  holdWrites = true;
  try {
    change();
  } finally {
    holdWrites = false;
  }
  if (write) syncUrl();
}
// Sync, so a page write starts (and cancels any older one) before a stale write can land.
watch(
  [
    statusFilter,
    priorityFilter,
    detectionFilter,
    assigneeFilter,
    teamFilter,
    slaFilter,
    sortOrder,
    debouncedEntity,
    debouncedSearch,
    responseFilter,
    selectedId,
  ],
  syncUrl,
  { flush: "sync" },
);
/** Applies the boxes' text once typing stops: one list fetch and one URL write. */
function armDebounce() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    const [q, entity] = [search.value.trim(), entityFilter.value.trim()];
    if (q === debouncedSearch.value && entity === debouncedEntity.value) return;
    batched(() => {
      debouncedSearch.value = q;
      debouncedEntity.value = entity;
    }, true);
  }, SEARCH_DEBOUNCE_MS);
}
watch([search, entityFilter], armDebounce);
/** Takes every landed URL's filters and case as the page state, writing nothing back. */
function adoptUrl(resetTyping: boolean) {
  const next = urlState(route.query);
  batched(() => {
    if (next.status !== statusFilter.value) statusFilter.value = next.status;
    if (next.priority.join() !== priorityFilter.value.join()) priorityFilter.value = next.priority;
    if (next.detection.join() !== detectionFilter.value.join())
      detectionFilter.value = next.detection;
    if (next.assignee !== assigneeFilter.value) assigneeFilter.value = next.assignee;
    if (next.team.join() !== teamFilter.value.join()) teamFilter.value = next.team;
    if (next.sla.join() !== slaFilter.value.join()) slaFilter.value = next.sla;
    if (next.sort !== sortOrder.value) sortOrder.value = next.sort;
    if (next.response !== responseFilter.value) responseFilter.value = next.response;
    if (next.tab) tab.value = next.tab;
    if (resetTyping) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      if (next.q !== search.value.trim()) search.value = next.q;
      if (next.entity !== entityFilter.value.trim()) entityFilter.value = next.entity;
    }
    if (next.q !== debouncedSearch.value) debouncedSearch.value = next.q;
    if (next.entity !== debouncedEntity.value) debouncedEntity.value = next.entity;
    // Kept text whose write this URL cancelled goes out again after the debounce, as typing does.
    const kept = search.value.trim() !== next.q || entityFilter.value.trim() !== next.entity;
    if (!resetTyping && kept && !debounceTimer) armDebounce();
    if (next.case !== selectedId.value) selectedId.value = next.case;
  }, false);
}
/** The last URL that landed on this page, as page state. */
let landed = initial;
// Every landed URL of this page, including one that cancelled a pending page write, sets the state.
watch(
  () => route.fullPath,
  () => {
    if (route.name !== pageRoute) return;
    // Paths can't tell a held page write from an outside URL to the same query; each write's tag can.
    const own = !!ownWrite && router.options.history.state?.casesWrite === ownWrite;
    if (own) ownWrite = null;
    const [prev, next] = [landed, urlState(route.query)];
    landed = next;
    // Only an outside change to the search text drops what is being typed; a case link keeps it.
    adoptUrl(!own && (next.q !== prev.q || next.entity !== prev.entity));
  },
  { flush: "sync" },
);

const statusesOf = (f: StatusFilter): CaseStatus[] | undefined =>
  f === ALL_STATUSES ? undefined : f ? [f] : [...WORKING_STATUSES];
const filters = computed<CaseSearchFilters>(() => ({
  ...(statusesOf(statusFilter.value) ? { status: statusesOf(statusFilter.value) } : {}),
  ...(priorityFilter.value.length ? { priority: [...priorityFilter.value] } : {}),
  ...(detectionFilter.value.length ? { alert_id: [...detectionFilter.value] } : {}),
  ...(assigneeFilter.value ? { assignee: assigneeFilter.value } : {}),
  ...(teamFilter.value.length ? { team: [...teamFilter.value] } : {}),
  ...(slaFilter.value.length ? { sla: [...slaFilter.value] } : {}),
  ...(sortOrder.value !== "activity" ? { sort: sortOrder.value } : {}),
  ...(debouncedEntity.value ? { entity: debouncedEntity.value } : {}),
  ...(debouncedSearch.value ? { q: debouncedSearch.value } : {}),
  ...(responseFilter.value ? { response: responseFilter.value } : {}),
}));
const filtersKey = computed(() => JSON.stringify(filters.value));

const list = useQuery(() => ({
  ...caseSearchQuery(orgId.value, {
    ...filters.value,
    limit: pageSize.value,
    offset: (currentPage.value - 1) * pageSize.value,
  }),
  enabled: !!orgId.value,
}));
const caseSettings = useQuery(() => ({
  ...caseSettingsQuery(orgId.value),
  enabled: !!orgId.value,
}));
const settingsFailed = computed(() => caseSettings.isError.value);
// Unknown until the settings load, so no case reads quiet on a guessed period.
const quietAfterHours = computed(() =>
  caseSettings.data.value
    ? (caseSettings.data.value.quiet_after_hours ?? DEFAULT_QUIET_AFTER_HOURS)
    : null,
);
const now = useNow();
/** "No new alerts · 2 d" once an open case went quiet, else null. */
function quietLabel(c: { status?: string; last_alert_at?: number }) {
  const hours = quietAfterHours.value;
  if (hours === null || !isQuiet(c, now.value, hours)) return null;
  return t("siem.cases.noNewAlerts", {
    age: raw(formatRelativeCompact(Number(c.last_alert_at) / 1000, now.value)),
  });
}
const entitiesOf = (c: CaseRow) => entitySummary(caseEntities(c), debouncedEntity.value);
/** "3 users", or "25+ source IPs" once the list is at the server's cap. */
function entityCountText(summary: EntitySummary) {
  const n = summary.capped
    ? t("siem.cases.entityCountAtLeast", { n: summary.count })
    : summary.count;
  return t(`siem.cases.entityCount.${summary.kind ?? "mixed"}`, { n }, summary.count);
}
const userEmail = computed(() => String(store.state.userInfo?.email ?? ""));
/** When this analyst last opened each case; per browser, so "updated" means since I looked. */
const seen = ref<CaseSeenMap>({});
watch(
  [orgId, userEmail],
  ([org, user]) => {
    seen.value = org && user ? readCaseSeen(org, user) : {};
  },
  { immediate: true },
);
const unread = (c: CaseRow) => isCaseUnread(c, seen.value);
function markSeen(c: { id: string; last_detection_at?: number | null }) {
  if (!orgId.value || !userEmail.value) return;
  const at = Math.max(Date.now() * 1000, Number(c.last_detection_at ?? 0));
  seen.value = markCaseSeen(orgId.value, userEmail.value, c.id, at, seen.value);
}
// Unread order is fixed when a page loads, so opening a case does not reshuffle the rows under the cursor.
const pageOrder = ref<string[]>([]);
watch(
  () => list.data.value?.incidents,
  (rows) => {
    pageOrder.value = unreadFirst(rows ?? [], seen.value).map((c) => c.id);
  },
  { immediate: true },
);
const cases = computed<CaseRow[]>(() => {
  const rows = list.data.value?.incidents ?? [];
  // A queue sorted by due time keeps the server's order; unread first would break it.
  if (sortOrder.value === "sla") return rows;
  const rank = new Map(pageOrder.value.map((id, i) => [id, i]));
  return [...rows].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
});
const total = computed(() => Number(list.data.value?.total ?? cases.value.length));
/** Each row's reason line; a normal case has none. */
const reasons = computed(() => new Map(cases.value.map((c) => [c.id, caseReason(t, c)])));
const loading = computed(() => list.isFetching.value);
// The tiles count under every active filter except status, which the tiles themselves pick.
const tileFilters = computed<CaseSearchFilters>(() => {
  const { status: _status, ...rest } = filters.value;
  return rest;
});
const totalQueries = CASE_STATUSES.map((status) =>
  useQuery(() => ({
    ...caseSearchQuery(orgId.value, { ...tileFilters.value, status: [status], limit: 1 }),
    enabled: !!orgId.value,
  })),
);
const totals = computed(
  () =>
    Object.fromEntries(
      CASE_STATUSES.map((status, i) => {
        const data = totalQueries[i].data.value;
        return [status, data ? Number(data.total ?? 0) : null];
      }),
    ) as Record<CaseStatus, number | null>,
);
// A 403 body is plain text, so it would read "Request failed with status code 403"; the table locks instead.
const caseDenials = computed<AccessDenial[]>(() =>
  list.error.value && isForbiddenError(list.error.value)
    ? [viewDenial("incidents", "list", failedRequests(list.error.value))]
    : [],
);
const error = computed(() => {
  const e = list.error.value as any;
  if (!e || isForbiddenError(e)) return "";
  return e?.response?.data?.message ?? e?.message ?? t("siem.cases.loadError");
});

const notices = computed<SecurityNotice[]>(() => [
  ...(error.value
    ? [
        {
          key: "error",
          tone: "error" as const,
          text: error.value,
          dataTest: "security-cases-error",
        },
      ]
    : []),
  ...(responseTotal.isError.value
    ? [
        {
          key: "response-total",
          tone: "error" as const,
          text: t("siem.cases.response.countFailed"),
          actionLabel: t("common.retry"),
          onAction: () => void responseTotal.refetch(),
          dataTest: "security-cases-response-total-error",
        },
      ]
    : []),
  ...selectionNotices.value,
]);

function fetchTotals() {
  totalQueries.forEach((query) => void query.refetch());
  if (autoresolveOn.value) void responseTotal.refetch();
}

// The org's people are listed only to those who may assign a case.
const assignees = useQuery(() =>
  Object.assign(caseAssigneesQuery(orgId.value), {
    enabled: !!orgId.value && canTriage.value,
  }),
);
const assigneeList = computed<CaseAssignee[]>(() => assignees.data.value ?? []);
const { optionOf } = useOrgUserNames();
/** A person by the name the assignee list carries; the org user list may not know them. */
function assigneeOption(u: CaseAssignee) {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
  if (!name) return optionOf(u.email);
  return {
    label: raw(name),
    value: u.email,
    subLabel: raw(u.email),
    searchText: `${name} ${u.email}`.toLowerCase(),
  };
}

function refetchCases() {
  void list.refetch();
  statsChanged();
}

// Any triage, close or verdict moves MTTA, MTTR or a detection's rate, in every window.
function statsChanged() {
  void queryClient.invalidateQueries({ queryKey: securityCaseKeys.allStats(orgId.value) });
}

function refresh() {
  refetchCases();
  fetchTotals();
  if (canTriage.value) void assignees.refetch();
  if (caseSettings.isError.value) void caseSettings.refetch();
}

watch([filtersKey, orgId], () => {
  currentPage.value = 1;
  selectAllGeneration++;
  selectingAll.value = false;
  clearSelection();
});

const STATUS_TILE: Record<CaseStatus, Pick<StatItem, "icon" | "tone">> = {
  open: { icon: "inbox", tone: "error" },
  acknowledged: { icon: "visibility", tone: "warning" },
  resolved: { icon: "task-alt", tone: "success" },
};
const stats = computed<StatItem[]>(() =>
  CASE_STATUSES.map((status) => ({
    key: status,
    label: t(`siem.caseStatus.${status}`),
    value: totals.value[status] ?? "—",
    icon: STATUS_TILE[status].icon,
    tone: STATUS_TILE[status].tone,
    dataTest: `security-cases-stat-${status}`,
  })),
);
const METRICS_WINDOW: StatsWindow = "7d";
const caseStats = useQuery(() => ({
  ...caseStatsQuery(orgId.value, METRICS_WINDOW),
  enabled: !!orgId.value,
}));
function seconds(value: number | null | undefined): string {
  return value == null ? "—" : formatElapsed(value * 1000);
}
function metricTile(key: "mtta" | "mttr", summary: DurationSummary | undefined): StatItem {
  const detail = summary?.count
    ? t(
        "siem.cases.metrics.detail",
        {
          p90: seconds(summary.p90_seconds),
          mean: seconds(summary.mean_seconds),
          n: summary.count,
        },
        summary.count,
      )
    : "";
  return {
    key,
    label: t(`siem.cases.metrics.${key}`),
    value: seconds(summary?.median_seconds),
    sub: t("siem.cases.metrics.median"),
    subIcon: "info-outline",
    // Sentences already translated, joined for one tooltip.
    subTooltip: raw(
      [t(`siem.cases.metrics.${key}Hint`), detail, t("siem.cases.metrics.excluded")]
        .filter(Boolean)
        .join(" "),
    ),
    icon: key === "mtta" ? "hourglass-empty" : "task-alt",
    tone: "neutral",
    selectable: false,
    dataTest: `security-cases-stat-${key}`,
  };
}
const metricStats = computed<StatItem[]>(() => [
  metricTile("mtta", caseStats.data.value?.mtta),
  metricTile("mttr", caseStats.data.value?.mttr),
  slaTile(caseStats.data.value?.sla),
]);
/** Open cases past a response target; the tooltip names each priority's next breach. */
function slaTile(sla: SecurityCaseStats["sla"]): StatItem {
  const next = Object.entries(sla?.by_severity ?? {})
    .filter(([, p]) => p.next_breach_seconds !== null)
    .map(([priority, p]) =>
      t("siem.queue.stats.nextBreach", {
        priority: raw(priority),
        age: raw(spanText((p.next_breach_seconds ?? 0) / 60)),
      }),
    );
  return {
    key: "sla_breached",
    label: t("siem.queue.stats.breached"),
    value: sla ? sla.breached : "—",
    sub: sla?.due_soon
      ? t("siem.queue.stats.dueSoon", { n: sla.due_soon }, sla.due_soon)
      : undefined,
    subIcon: "info-outline",
    subTooltip: raw([t("siem.queue.stats.breachedHint"), ...next].join(" ")),
    icon: "timer",
    tone: sla?.breached ? "error" : "neutral",
    selectable: false,
    dataTest: "security-cases-stat-sla",
  };
}
// One more read for the tile's count, only where AutoResolve runs.
const responseTotal = useQuery(() => ({
  ...caseSearchQuery(orgId.value, { ...tileFilters.value, response: NEEDS_APPROVAL, limit: 1 }),
  enabled: !!orgId.value && autoresolveOn.value,
}));
const responseStats = computed<StatItem[]>(() => [
  {
    key: NEEDS_APPROVAL,
    label: t("siem.cases.response.needsApproval"),
    value: responseTotal.data.value ? Number(responseTotal.data.value.total ?? 0) : "—",
    icon: responseTotal.isError.value ? "error-outline" : "hourglass-empty",
    tone: responseTotal.isError.value ? "error" : "warning",
    clearable: true,
    dataTest: "security-cases-stat-needs-approval",
  },
]);
// One tile is picked at a time: "Needs approval" spans every working status, and a status tile drops it.
function onResponseTile() {
  responseFilter.value = responseFilter.value ? null : NEEDS_APPROVAL;
  if (responseFilter.value) statusFilter.value = null;
}
function onStatusTile(key: string) {
  statusFilter.value = statusFilter.value === key ? null : (key as CaseStatus);
  responseFilter.value = null;
}
const showingClosed = computed(
  () => statusFilter.value === ALL_STATUSES || statusFilter.value === "resolved",
);
function toggleClosed() {
  statusFilter.value = showingClosed.value ? null : ALL_STATUSES;
}

const columns = computed<OTableColumnDef<CaseRow>[]>(() => [
  { id: "severity", header: t("siem.cases.column.priority"), accessorKey: "severity", size: 90 },
  {
    id: "title",
    header: t("siem.cases.column.title"),
    accessorFn: (c) => c.title || c.id,
    meta: { isName: true, autoWidth: true, fillRemaining: true },
  },
  {
    id: "entity",
    header: t("siem.cases.column.entities"),
    accessorFn: (c) => caseEntities(c)[0]?.value ?? "",
    size: 220,
    hideable: true,
  },
  { id: "status", header: t("siem.cases.column.status"), accessorKey: "status", size: 130 },
  {
    id: "sla",
    header: t("siem.queue.column.sla"),
    accessorFn: (c) => c.sla?.due_at ?? null,
    size: 150,
    hideable: true,
  },
  {
    id: "team",
    header: t("siem.queue.column.team"),
    accessorKey: "team",
    size: 140,
    hideable: true,
  },
  {
    id: "alert_count",
    header: t("siem.cases.column.alerts"),
    accessorKey: "alert_count",
    size: 90,
    meta: { align: "right" },
  },
  {
    id: "assigned_to",
    header: t("siem.cases.column.assignee"),
    accessorKey: "assigned_to",
    size: 170,
    hideable: true,
  },
  {
    id: "first_alert_at",
    header: t("siem.cases.column.firstSeen"),
    accessorKey: "first_alert_at",
    size: 120,
    hideable: true,
  },
  {
    id: "last_alert_at",
    header: t("siem.cases.column.lastSeen"),
    accessorKey: "last_alert_at",
    size: 160,
  },
]);
const rowRail = (c: CaseRow) => severityRailColor(toneOfPriority(c.severity));
const rowClass = (c: CaseRow) => {
  if (c.id === selectedId.value) return "!bg-table-row-selected-bg";
  return c.status === "resolved" ? "!bg-surface-panel" : "";
};

const filtersActive = computed(
  () =>
    statusFilter.value !== null ||
    priorityFilter.value.length > 0 ||
    detectionFilter.value.length > 0 ||
    !!assigneeFilter.value ||
    teamFilter.value.length > 0 ||
    slaFilter.value.length > 0 ||
    !!entityFilter.value.trim() ||
    !!search.value.trim() ||
    !!responseFilter.value,
);
function onEmptyAction(id?: string) {
  if (id === "clear-filters") {
    statusFilter.value = null;
    priorityFilter.value = [];
    detectionFilter.value = [];
    assigneeFilter.value = null;
    teamFilter.value = [];
    slaFilter.value = [];
    sortOrder.value = "activity";
    entityFilter.value = "";
    search.value = "";
    responseFilter.value = null;
  }
}

const priorityFilterOptions = computed(() => PRIORITIES.map((p) => ({ label: raw(p), value: p })));
// Facets are counted without the detection filter, so picking one never hides the others.
const detectionlessFilters = computed<CaseSearchFilters>(() => {
  const { alert_id: _alertId, ...rest } = filters.value;
  return rest;
});
const facetQuery = useQuery(() => ({
  ...caseSearchQuery(orgId.value, { ...detectionlessFilters.value, limit: 1 }),
  enabled: !!orgId.value && detectionFilter.value.length > 0,
}));
const detectionOptions = computed(() => {
  const facets = detectionFilter.value.length
    ? (facetQuery.data.value ?? list.data.value)?.detection_facets
    : list.data.value?.detection_facets;
  const nameOf = (id: string, fallback: string) => {
    const row = byId.value.get(id);
    return row ? row.meta.title || String(row.alert.name) : fallback;
  };
  if (facets) {
    const options = facets.map((f) => ({
      label: t(
        "siem.cases.filter.detectionCount",
        { name: raw(nameOf(f.alert_id, f.title || readableAlertName(f.alert_name))), n: f.count },
        f.count,
      ),
      value: f.alert_id,
      count: f.count,
    }));
    // A detection still picked keeps its option even after its cases leave the filter.
    for (const id of detectionFilter.value) {
      if (!options.some((o) => o.value === id)) {
        options.push({ label: raw(nameOf(id, id)), value: id, count: 0 });
      }
    }
    return options
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .map(({ label, value }) => ({ label, value }));
  }
  return [...byId.value.entries()]
    .map(([id, row]) => ({ label: raw(row.meta.title || row.alert.name), value: id }))
    .sort((a, b) => a.label.localeCompare(b.label));
});
// A reader cannot list the org's people, so the filter offers the owners the loaded cases name.
const assigneeFilterOptions = computed(() => {
  const owners = [
    ...new Set(
      [...cases.value.map((c) => c.assigned_to), assigneeFilter.value]
        .filter((email): email is string => !!email && email !== "none" && email !== "me")
        .sort(),
    ),
  ];
  return [
    { label: t("siem.queue.filter.me"), value: "me" },
    { label: t("siem.cases.unassigned"), value: "none" },
    ...(canTriage.value ? assigneeList.value.map(assigneeOption) : owners.map((e) => optionOf(e))),
  ];
});

/** Cases seen on any loaded page, so the dialogs can name selections from other pages. */
const seenCases = reactive(new Map<string, CaseRow>());
watch(cases, (rows) => rows.forEach((c) => seenCases.set(c.id, c)), { immediate: true });

/** Selected case ids; a selection can span pages and survives paging, but not a filter change. */
const selectedIds = ref<string[]>([]);
/** The analyst a bulk assign waits on a handoff note for; it goes with the selection it was for. */
const bulkHandoffTo = ref<string | null>(null);
/** Set by "select all matching" and kept only while the selection is still exactly that set. */
const matching = ref<{
  count: number;
  capped: boolean;
  /** P1/P2 matches; left out of the selection unless `includeHigh`. */
  high: number;
  includeHigh: boolean;
} | null>(null);
const selectingAll = ref(false);
/** Bumped by each select-all and each filter or org change; a reply from an older one is dropped. */
let selectAllGeneration = 0;
const queryClient = useQueryClient();

function clearSelection() {
  selectedIds.value = [];
  matching.value = null;
  bulkHandoffTo.value = null;
}
// A bulk request carries at most MAX_BULK_IDS ids, so a larger selection would act on fewer.
watch(selectedIds, (ids) => {
  if (ids.length > MAX_BULK_IDS) {
    selectedIds.value = ids.slice(0, MAX_BULK_IDS);
    toast({ variant: "warning", message: t("siem.cases.selection.limit", { n: MAX_BULK_IDS }) });
    return;
  }
  if (matching.value && ids.length !== matching.value.count) matching.value = null;
});

const pageFullySelected = computed(() => {
  if (!cases.value.length) return false;
  const chosen = new Set(selectedIds.value);
  return cases.value.every((c) => chosen.has(c.id));
});

const HIGH_PRIORITIES: CasePriority[] = ["P1", "P2"];
const isHigh = (p: string | null | undefined) =>
  HIGH_PRIORITIES.includes(String(p ?? "").toUpperCase() as CasePriority);
/** Most P1/P2 matches read in full, so the close dialog can name them. */
const MAX_HIGH_LISTED = 500;

/** A sweeping selection leaves P1/P2 cases out unless the analyst asks for them. */
async function selectAllMatching(includeHigh = false) {
  const generation = ++selectAllGeneration;
  selectingAll.value = true;
  const highPriorities = (
    filters.value.priority?.length ? filters.value.priority : PRIORITIES
  ).filter(isHigh);
  try {
    const [res, high] = await Promise.all([
      queryClient.fetchQuery(caseMatchIdsQuery(orgId.value, filters.value)),
      highPriorities.length
        ? securityCases
            .searchCases(orgId.value, {
              ...filters.value,
              priority: highPriorities,
              limit: MAX_HIGH_LISTED,
              select_all: true,
            })
            .then((r) => r.data)
        : null,
    ]);
    if (generation !== selectAllGeneration) return;
    for (const c of high?.incidents ?? []) seenCases.set(c.id, c);
    const highIds = new Set(high?.ids ?? high?.incidents.map((c) => c.id) ?? []);
    const highInMatch = res.ids.filter((id) => highIds.has(id)).length;
    const ids = includeHigh ? res.ids : res.ids.filter((id) => !highIds.has(id));
    selectedIds.value = ids.slice(0, MAX_BULK_IDS);
    matching.value = {
      count: selectedIds.value.length,
      capped: res.capped,
      high: highInMatch,
      includeHigh,
    };
  } catch (e: any) {
    if (generation !== selectAllGeneration) return;
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.cases.selection.selectError"),
    });
  } finally {
    if (generation === selectAllGeneration) selectingAll.value = false;
  }
}

const selectionNotices = computed<SecurityNotice[]>(() => {
  if (!canTriage.value) return [];
  if (matching.value) {
    const n = matching.value.count;
    const high = matching.value.high;
    const highNotice: SecurityNotice[] = !high
      ? []
      : matching.value.includeHigh
        ? [
            {
              key: "selection-high",
              tone: "warning",
              text: t("siem.cases.selection.highIncluded", { n: high }, high),
              actionLabel: t("siem.cases.selection.leaveOutHigh"),
              onAction: () => void selectAllMatching(false),
              dataTest: "security-cases-selection-high-included",
            },
          ]
        : [
            {
              key: "selection-high",
              tone: "info",
              text: t("siem.cases.selection.highLeftOut", { n: high }, high),
              actionLabel: t("siem.cases.selection.includeHigh", { n: high }, high),
              onAction: () => void selectAllMatching(true),
              dataTest: "security-cases-selection-high-left-out",
            },
          ];
    return [
      ...highNotice,
      matching.value.capped
        ? {
            key: "selection",
            tone: "warning",
            text: t("siem.cases.selection.capped", { n: n.toLocaleString() }),
            actionLabel: t("siem.cases.selection.clear"),
            onAction: clearSelection,
            dataTest: "security-cases-selection-capped",
          }
        : {
            key: "selection",
            tone: "info",
            text: t("siem.cases.selection.allMatching", { n: n.toLocaleString() }, n),
            actionLabel: t("siem.cases.selection.clear"),
            onAction: clearSelection,
            dataTest: "security-cases-selection-all",
          },
    ];
  }
  if (!pageFullySelected.value || total.value <= cases.value.length) return [];
  const onPage = cases.value.length;
  return [
    {
      key: "selection",
      tone: "info",
      text: t("siem.cases.selection.pageSelected", { n: onPage }, onPage),
      actionLabel: t(
        "siem.cases.selection.selectAllMatching",
        { n: total.value.toLocaleString() },
        total.value,
      ),
      onAction: () => void selectAllMatching(),
      dataTest: "security-cases-selection-page",
    },
  ];
});

const bulkMutation = useMutation(() => bulkUpdateCasesMutation(orgId.value));
const mergeMutation = useMutation(() => mergeCasesMutation(orgId.value));
const suppressMutation = useMutation(() => suppressFromCaseMutation(orgId.value));
const bulkBusy = computed(() => bulkMutation.isPending.value || selectingAll.value);
const bulkCloseOpen = ref(false);
/** The bulk close was opened as "close as benign and suppress". */
const bulkSuppressPreset = ref(false);
const bulkCloseResults = ref<CloseResultRow[] | null>(null);
const mergeOpen = ref(false);

const primaryEntity = (c: CaseRow | undefined) => caseEntities(c ?? {})[0]?.value ?? "";
const caseSummary = (id: string): HighPriorityCase => {
  const c = seenCases.get(id);
  return {
    id,
    title: c?.title || t("siem.overview.untitledCase"),
    priority: (String(c?.severity ?? "P3").toUpperCase() as CasePriority) || "P3",
    entity: primaryEntity(c),
  };
};
/** Selected cases naming no host, user or address; "suppress similar" cannot cover them. */
const selectedWithoutEntity = computed(
  () => selectedIds.value.filter((id) => !caseEntities(seenCases.get(id) ?? {}).length).length,
);
/** P1/P2 cases in the selection; a bulk close leaves them open unless the analyst includes them. */
const highSelected = computed<HighPriorityCase[]>(() =>
  selectedIds.value.filter((id) => isHigh(seenCases.get(id)?.severity)).map(caseSummary),
);

function openBulkClose(suppress: boolean) {
  bulkCloseResults.value = null;
  bulkSuppressPreset.value = suppress;
  bulkCloseOpen.value = true;
}

async function runBulk(update: Omit<BulkCaseUpdate, "ids">): Promise<boolean> {
  const ids = selectedIds.value.slice(0, MAX_BULK_IDS);
  if (!ids.length) return false;
  try {
    const res = await bulkMutation.mutateAsync({ ...update, ids });
    const failed = res?.failed ?? [];
    const updated = res?.updated?.length ?? ids.length - failed.length;
    if (failed.length) {
      toast({
        variant: "warning",
        message: t(
          "siem.cases.bulk.partial",
          { failed: failed.length, total: ids.length, error: raw(failed[0].error) },
          ids.length,
        ),
      });
      selectedIds.value = failed.map((f) => f.id);
    } else {
      toast({ variant: "success", message: t("siem.cases.bulk.updated", { n: updated }, updated) });
      clearSelection();
    }
    fetchTotals();
    if (selectedId.value && ids.includes(selectedId.value)) void loadDetail(selectedId.value);
    return true;
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.cases.bulk.error"),
    });
    return false;
  }
}

/** Every selected case's outcome, including P1/P2 cases the analyst kept out of the request. */
function closeResultsOf(all: string[], sent: string[], res: BulkCaseResult): CloseResultRow[] {
  const sentSet = new Set(sent);
  const byId = new Map((res.results ?? []).map((r) => [r.id, r]));
  const failed = new Map(res.failed.map((f) => [f.id, f.error]));
  const skipped = new Set((res.skipped ?? []).map((s) => s.id));
  return all.map((id) => {
    const base = caseSummary(id);
    const r = byId.get(id);
    if (r) return { ...base, outcome: r.outcome, ...(r.error ? { error: r.error } : {}) };
    if (!sentSet.has(id) || skipped.has(id)) return { ...base, outcome: "skipped" as const };
    if (failed.has(id)) return { ...base, outcome: "failed" as const, error: failed.get(id) };
    return { ...base, outcome: "updated" as const };
  });
}

/** Resolves false so the dialog stays open on the per-case results. */
async function bulkClose(form: CaseCloseForm): Promise<boolean> {
  const all = selectedIds.value.slice(0, MAX_BULK_IDS);
  const high = new Set(highSelected.value.map((c) => c.id));
  const ids = form.includeHigh ? all : all.filter((id) => !high.has(id));
  if (!ids.length) return false;
  const minutes = suppressOf(form);
  try {
    const res = await bulkMutation.mutateAsync({
      ids,
      action: "close",
      verdict: form.verdict,
      reason: form.reason,
      ...(form.includeHigh ? { include_high: true } : {}),
      ...(minutes ? { suppress_minutes: minutes } : {}),
    });
    const results = closeResultsOf(all, ids, res);
    bulkCloseResults.value = results;
    const left = results.filter((r) => r.outcome === "failed").map((r) => r.id);
    if (left.length) selectedIds.value = left;
    else clearSelection();
    fetchTotals();
    if (selectedId.value && ids.includes(selectedId.value)) void loadDetail(selectedId.value);
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.cases.bulk.error"),
    });
  }
  return false;
}
const bulkHandoffOpen = computed({
  get: () => bulkHandoffTo.value !== null,
  set: (open: boolean) => {
    if (!open) bulkHandoffTo.value = null;
  },
});
// A case from another page or "select all" has an owner this page never saw, so it may be a handoff.
const bulkHandsOff = (assignee: string) =>
  !!assignee &&
  selectedIds.value.slice(0, MAX_BULK_IDS).some((id) => {
    const c = seenCases.get(id);
    return !c || handsOff(c.assigned_to, assignee);
  });
function bulkAssign(assignee: string) {
  if (bulkHandsOff(assignee)) {
    bulkHandoffTo.value = assignee;
    return;
  }
  void runBulk({ action: "assign", assigned_to: assignee });
}
async function bulkHandOff(note: string): Promise<boolean> {
  const to = bulkHandoffTo.value;
  if (to === null) return false;
  return runBulk({ action: "assign", assigned_to: to, reason: note });
}
const bulkPriority = (severity: CasePriority) => void runBulk({ action: "priority", severity });

const mergeBlocked = computed(() =>
  selectedIds.value.length < 2 || selectedIds.value.length > MAX_MERGE_SOURCES + 1
    ? t("siem.cases.bulk.mergeLimit", { max: MAX_MERGE_SOURCES + 1 })
    : null,
);
const mergeCandidates = computed(() =>
  selectedIds.value.map((id) => {
    const c = seenCases.get(id);
    return {
      id,
      title: c?.title ?? undefined,
      entity: primaryEntity(c) || undefined,
      priority: c?.severity,
      status: c?.status,
      createdAt: c?.created_at,
      alertCount: c?.alert_count,
    };
  }),
);
/** Reads the selected cases no loaded page showed, so the kept case is ranked on all of them. */
async function openMerge() {
  if (mergeBlocked.value) return;
  const missing = selectedIds.value.filter((id) => !seenCases.has(id));
  const read = await runPool(missing.map((id) => () => incidentsService.get(orgId.value, id)));
  for (const r of read) {
    if (r.status === "fulfilled" && r.value.data?.id) {
      seenCases.set(r.value.data.id, r.value.data as CaseRow);
    }
  }
  mergeOpen.value = true;
}
async function mergeSelected(targetId: string, sourceIds: string[], reason: string) {
  try {
    const target = await mergeMutation.mutateAsync({
      target_id: targetId,
      source_ids: sourceIds,
      ...(reason ? { reason } : {}),
    });
    toast({
      variant: "success",
      message: t(
        "siem.cases.merge.merged",
        {
          n: sourceIds.length,
          title: raw(target?.title || seenCases.get(targetId)?.title || targetId),
        },
        sourceIds.length,
      ),
    });
    clearSelection();
    // The kept case's alert count changes, so the list and an open drawer re-read it.
    refetchCases();
    fetchTotals();
    if (selectedId.value && [targetId, ...sourceIds].includes(selectedId.value)) {
      void loadDetail(selectedId.value);
    }
    return true;
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.cases.merge.error"),
    });
    return false;
  }
}

const detail = ref<IncidentWithAlerts | null>(null);
const detailLoading = ref(false);
const detailError = ref("");
const events = ref<TimelineEntry[]>([]);
/** The server rebuilt this timeline from incident rows; notes and status changes may be missing. */
const eventsPartial = ref(false);
const eventsLoading = ref(false);
const eventsError = ref(false);
const NO_LINKS: CaseLinks = {
  continues: null,
  continuedIn: null,
  recurrenceOf: null,
  recurredAs: null,
  promotedFrom: null,
  promotedTo: [],
};
const links = ref<CaseLinks>(NO_LINKS);
/** The timeline's moved-out cases failed to load; held through a retry so the Why block keeps its place. */
const whyIncomplete = ref(false);
const escalateOpen = ref(false);
const tab = ref(initial.tab ?? "overview");
let detailSeq = 0;
/** Bumped by every timeline request, so only the newest one's result or error applies. */
let timelineSeq = 0;

const summary = computed<CaseRow | IncidentWithAlerts | null>(
  () => detail.value ?? cases.value.find((c) => c.id === selectedId.value) ?? null,
);
// A case built from attached firings spans their firing times, not their events, so it bounds
// nothing; only a span the scheduler took from the events scopes the evidence.
const caseSpan = computed<[number, number] | undefined>(() => {
  const c = summary.value;
  const span: [number, number] = [Number(c?.first_alert_at), Number(c?.last_alert_at)];
  const fired = new Set((detail.value?.triggers ?? []).map((t) => Number(t.alert_fired_at)));
  const firingTimes = span.every((at) => fired.has(at));
  return span.every((at) => at > 0) && !firingTimes ? span : undefined;
});
const selectedIndex = computed(() => {
  const i = cases.value.findIndex((c) => c.id === selectedId.value);
  return i === -1 ? null : i;
});

async function loadDetail(id: string) {
  const mine = ++detailSeq;
  const mineTimeline = ++timelineSeq;
  stopRcaPoll();
  if (rcaLoaded?.incidentId !== id) {
    rca.value = "";
    rcaVerdict.value = null;
    rcaLoaded = null;
    shownRcaRunId.value = null;
  }
  detail.value = null;
  events.value = [];
  links.value = NO_LINKS;
  eventsPartial.value = false;
  eventsError.value = false;
  whyIncomplete.value = false;
  detailError.value = "";
  detailLoading.value = true;
  eventsLoading.value = true;
  const [one, timeline] = await Promise.allSettled([
    incidentsService.get(orgId.value, id),
    incidentsService.getEvents(orgId.value, id),
  ]);
  if (mine !== detailSeq) return;
  if (one.status === "fulfilled") detail.value = one.value.data;
  else detailError.value = one.reason?.response?.data?.message ?? t("siem.cases.openError");
  if (mineTimeline === timelineSeq) {
    if (timeline.status === "fulfilled") applyTimeline(timeline.value.data);
    else eventsError.value = whyIncomplete.value = true;
    eventsLoading.value = false;
  }
  detailLoading.value = false;
  syncRca(id);
}

function applyTimeline(data?: { events?: IncidentEventRaw[]; partial_reconstruction?: boolean }) {
  events.value = collapseRuns(toTimeline(data?.events));
  links.value = caseLinksOf(data?.events);
  eventsPartial.value = !!data?.partial_reconstruction;
  eventsError.value = false;
  whyIncomplete.value = false;
}

/** Refetches the open case's timeline; `quiet` keeps the current entries on screen while it loads. */
async function reloadTimeline(opts: { quiet?: boolean } = {}) {
  const id = selectedId.value;
  if (!id) return;
  const mine = ++timelineSeq;
  if (!opts.quiet) eventsLoading.value = true;
  eventsError.value = false;
  try {
    const res = await incidentsService.getEvents(orgId.value, id);
    if (mine === timelineSeq) applyTimeline(res.data);
  } catch {
    if (mine !== timelineSeq) return;
    events.value = [];
    links.value = NO_LINKS;
    eventsError.value = whyIncomplete.value = true;
  } finally {
    if (mine === timelineSeq) eventsLoading.value = false;
  }
}

/** True while `id` is still the open case — every await re-checks before writing. */
const stillOpen = (id: string) => selectedId.value === id;

watch(selectedId, (id) => {
  if (id) void loadDetail(id);
  else {
    stopRcaPoll();
    detail.value = null;
  }
});

/** When the open case got a detection this analyst had not seen; kept while the drawer shows it. */
const drawerUpdatedAt = ref(0);
function noteOpened(c: { id: string; last_detection_at?: number | null; status?: string }) {
  if (c.id !== selectedId.value) return;
  if (isCaseUnread(c, seen.value)) drawerUpdatedAt.value = Number(c.last_detection_at);
  markSeen(c);
}
watch(selectedId, (id) => {
  drawerUpdatedAt.value = 0;
  const row = id ? (seenCases.get(id) ?? cases.value.find((c) => c.id === id)) : undefined;
  if (row) noteOpened(row);
});
watch(cases, (rows) => {
  const row = rows.find((c) => c.id === selectedId.value);
  if (row) noteOpened(row);
});
watch(detail, (d) => {
  if (d) noteOpened(d as IncidentWithAlerts & { last_detection_at?: number | null });
});

function open(c: CaseRow) {
  if (!selectedId.value) analytics.track("security_detail_opened", { view: "cases" });
  selectedId.value = c.id;
}
function close() {
  selectedId.value = null;
}
/** Where to land after a page turn made by prev/next. */
let pendingEdge: "first" | "last" | null = null;
function step(delta: number) {
  const i = selectedIndex.value;
  if (i === null) return;
  const next = cases.value[i + delta];
  if (next) {
    selectedId.value = next.id;
    return;
  }
  if (delta > 0 && currentPage.value * pageSize.value < total.value) {
    pendingEdge = "first";
    currentPage.value += 1;
  } else if (delta < 0 && currentPage.value > 1) {
    pendingEdge = "last";
    currentPage.value -= 1;
  }
}
watch(cases, (rows) => {
  if (!pendingEdge || !rows.length) return;
  selectedId.value = (pendingEdge === "first" ? rows[0] : rows[rows.length - 1]).id;
  pendingEdge = null;
});
/** Position across all server pages, so "12 of 240" means the whole queue. */
const globalIndex = computed(() =>
  selectedIndex.value === null
    ? null
    : (currentPage.value - 1) * pageSize.value + selectedIndex.value,
);
const globalTotal = computed(() => total.value);

// Built from the intended query: window.location lags router.replace.
const shareUrl = computed(() => {
  if (!selectedId.value || typeof window === "undefined") return "";
  const href = router.resolve({
    path: route.path,
    query: { ...route.query, case: selectedId.value },
  }).href;
  return new URL(href, window.location.origin).toString();
});

const tone = computed(() => toneOfPriority(summary.value?.severity));

function duration(span: number | null): string {
  if (!span) return "—";
  const mins = Math.max(1, Math.round(span / 60_000_000));
  if (mins < 60) return t("siem.cases.durationMinutes", { n: mins });
  const hours = Math.round(mins / 60);
  return hours < 48
    ? t("siem.cases.durationHours", { n: hours })
    : t("siem.cases.durationDays", { n: Math.round(hours / 24) });
}

const facts = computed<RecordFact[]>(() => {
  const c = summary.value;
  if (!c) return [];
  return [
    { label: t("siem.cases.column.alerts"), value: formatEventCount(c.alert_count) },
    {
      label: t("siem.cases.column.firstSeen"),
      value: securityTime(c.first_alert_at / 1000),
    },
    {
      label: t("siem.cases.column.lastSeen"),
      value: quietLabel(c) ?? securityTime(c.last_alert_at / 1000),
    },
    {
      label: t("siem.cases.fact.duration"),
      value: duration(activitySpan(c)),
    },
    ...(c.resolved_at
      ? [{ label: t("siem.cases.fact.timeToClose"), value: duration(timeToClose(c)) }]
      : []),
  ];
});

// A case can group security firings with operational alerts on the same host; only the former belong here.
const triggerSources = computed(() =>
  splitCaseTriggers(detail.value?.triggers, byId.value, listedIds.value),
);
// Until the alert list is known, a trigger outside the SIEM list is shown, claiming nothing about it.
const siemTriggers = computed(() => [
  ...triggerSources.value.siem,
  ...triggerSources.value.unavailable,
  ...triggerSources.value.unknown,
]);
const hiddenTriggers = computed(() => triggerSources.value.other.length);
const unavailableIds = computed(
  () => new Set(triggerSources.value.unavailable.map((t) => String(t.alert_id ?? ""))),
);
const isUnavailable = (alertId: unknown) => unavailableIds.value.has(String(alertId ?? ""));
/** Names of this case's unlisted firings, which a listed detection may have taken since. */
const unlistedNames = computed(
  () =>
    new Set(
      [...triggerSources.value.unavailable, ...triggerSources.value.unknown].map(
        (t) => t.alert_name,
      ),
    ),
);

/** A detection's title as the whole drawer shows it: by alert id, and by name only for an id-less line. */
const detectionTitle = (alertName: string, alertId?: string) => {
  const byNameRow = unlistedNames.value.has(alertName) ? undefined : byName.value.get(alertName);
  const row = alertId ? byId.value.get(alertId) : byNameRow;
  return row?.meta.title ?? readableAlertName(alertName);
};

/** The case's own detection once the server says it no longer exists, which the alert list alone can't. */
const goneDetectionId = computed(() => {
  if (!summary.value?.detection_gone) return null;
  // A case keyed by alert id carries no detection in its key; its one detection is its own.
  const ids = new Set(siemTriggers.value.map((t) => String(t.alert_id ?? "")));
  return caseDetectionId(summary.value.group_values) ?? (ids.size === 1 ? [...ids][0] : null);
});

const detections = computed(() =>
  caseDetections(siemTriggers.value).map((d) => ({
    ...d,
    name: detectionTitle(d.alertName, d.alertId),
    detection: byId.value.get(d.alertId) ?? null,
    unavailable: isUnavailable(d.alertId),
    gone: !!goneDetectionId.value && d.alertId === goneDetectionId.value,
  })),
);

// A real-time or composite detection cannot start an AutoResolve, as on the detection's own tab.
const responseDetections = computed(() =>
  detections.value.map((d) => ({
    id: d.alertId,
    name: d.name,
    gone: d.gone,
    unavailable: d.unavailable,
    unsupported: !!d.detection?.alert.is_real_time || d.detection?.alert.alert_type === "Composite",
  })),
);

const alertRows = computed(() => caseFirings(siemTriggers.value));
const caseFiringScope = computed<RcaFiringScope | null>(() => {
  const c = summary.value;
  if (!c?.alert_count) return null;
  return {
    firings: c.alert_count,
    alerts: Math.max(1, detections.value.length),
    firstAt: Number(c.first_alert_at),
    lastAt: Number(c.last_alert_at),
  };
});

/** The search row carries the server's entity list; the case read alone has only its key. */
const shownEntities = computed(() => {
  const row = selectedId.value ? seenCases.get(selectedId.value) : undefined;
  return caseEntities({
    group_values: summary.value?.group_values,
    entity: row?.entity,
    entity_kind: row?.entity_kind,
    entities: row?.entities,
  });
});

const entityRows = computed(() => {
  const detectionId = caseDetectionId(summary.value?.group_values);
  const row = detectionId ? byId.value.get(detectionId) : undefined;
  return [
    ...(row
      ? [
          {
            key: "detection",
            label: t("siem.cases.entityDetection"),
            value: row.meta.title || readableAlertName(String(row.alert.name ?? "")),
            field: null,
          },
        ]
      : []),
    ...overviewEntities.value.map((e, i) => ({
      key: `entity-${i}`,
      label: t(`siem.entities.kind.${e.kind}`),
      value: e.value,
      mono: true,
    })),
    ...groupValueRows(summary.value?.group_values).map((g) => ({
      key: g.key,
      value: g.value,
      mono: true,
    })),
  ];
});

/** The overview names a few entities and counts the rest; a case can hold hundreds. */
const ENTITY_PREVIEW = 5;
const showAllEntities = ref(false);
watch(selectedId, () => (showAllEntities.value = false));
const entityPreview = computed(() =>
  previewSize(overviewEntities.value, waitingValues.value, ENTITY_PREVIEW),
);
const hiddenEntities = computed(() => overviewEntities.value.length - entityPreview.value);
const visibleEntityRows = computed(() => {
  if (showAllEntities.value || !hiddenEntities.value) return entityRows.value;
  const from = entityPreview.value;
  const hidden = new Set(overviewEntities.value.slice(from).map((_, i) => `entity-${i + from}`));
  return entityRows.value.filter((r) => !hidden.has(r.key));
});
const allEntities = computed(() => entitySummary(shownEntities.value));

const tabs = computed<RecordTab[]>(() => [
  { name: "overview", label: t("siem.cases.tab.overview"), icon: "dashboard" },
  {
    name: "alerts",
    label: t("siem.cases.tab.alerts"),
    icon: "notifications-active",
    count: detail.value ? alertRows.value.length : null,
  },
  {
    name: "timeline",
    label: t("siem.cases.tab.timeline"),
    icon: "history",
    count: events.value.length || null,
  },
  { name: "analysis", label: t("siem.cases.tab.analysis"), icon: "psychology" },
  ...(autoresolveOn.value
    ? [
        {
          name: "response",
          label: t("siem.cases.tab.response"),
          icon: "auto-fix-high" as const,
          count: waitingRuns.value || null,
          countTip: waitingRuns.value
            ? t("siem.cases.response.waitingTip", { n: waitingRuns.value })
            : undefined,
        },
      ]
    : []),
]);

// The case's response, one read the Response tab, the chip and the entity statuses share.
const caseResponse = useQuery(() => ({
  ...autoresolveIncidentQuery(orgId.value, selectedId.value ?? ""),
  enabled: autoresolveOn.value && !!selectedId.value,
}));
const responseRuns = computed(() => caseResponse.data.value?.runs ?? []);
const waitingRuns = computed(
  () => responseRuns.value.filter((r) => r.live && r.state === "waiting_approval").length,
);
const analysisState = computed(() => {
  if (triggering.value || isLiveRca(detail.value?.rca)) return "running";
  return detail.value?.rca?.state === "failed" ? "failed" : null;
});
/** The response read failed for a reason other than access, so its state is unknown. */
const responseFailed = computed(
  () => caseResponse.isError.value && !isForbidden(caseResponse.error.value),
);
const stateChip = computed(() =>
  responseFailed.value
    ? "responseUnavailable"
    : caseStateChip(analysisState.value, responseState(responseRuns.value)),
);
const stateChipLabel = computed(() =>
  stateChip.value === "analyzing" && detail.value?.rca
    ? t("siem.cases.response.analyzingFor", {
        elapsed: raw(formatElapsed(now.value - detail.value.rca.started_at / 1000)),
      })
    : undefined,
);
function openStateChip() {
  tab.value =
    stateChip.value === "analyzing" || stateChip.value === "analysisFailed"
      ? "analysis"
      : "response";
}
/** A list row's one state line, from its search row. */
function rowStateChip(row: CaseRow): CaseStateChip | null {
  const analysis = isLiveRca(row.rca) ? "running" : row.rca?.state === "failed" ? "failed" : null;
  return caseStateChip(analysis, (row.response ?? null) as ResponseState | null);
}
const rowStateChips = computed(() => new Map(cases.value.map((c) => [c.id, rowStateChip(c)])));
const entityResponse = computed(
  () => new Map((caseResponse.data.value?.entities ?? []).map((e) => [e.value, e])),
);
/** Entities waiting for a decision lead the overview list, so its "and N more" never hides one. */
const waitingValues = computed(() => {
  const all = caseResponse.data.value?.entities ?? [];
  return new Set(all.filter((e) => e.status === "proposed").map((e) => e.value));
});
const overviewEntities = computed(() => decisionsFirst(shownEntities.value, waitingValues.value));
const entityStatusOf = (row: { key: string; value: string }) =>
  row.key.startsWith("entity-") ? (entityResponse.value.get(row.value) ?? null) : null;
const unblocking = ref<AutoResolveResponseEntity | null>(null);
// A case holds one live run, so closing says what happens to that one.
const closeResponseNote = computed(() => {
  const live = responseRuns.value.find((r) => r.live);
  if (!live) return null;
  if (live.state === "waiting_approval") return t("siem.cases.response.closeWaiting");
  return live.state === "investigating" || live.state === "waiting_analysis"
    ? t("siem.cases.response.closePlanning")
    : t("siem.cases.response.closeRunning");
});

const TIMELINE_VARIANT: Record<TimelineEntry["kind"], TimelineItemVariant> = {
  created: "info",
  alert: "destructive",
  severity: "destructive",
  status: "success",
  comment: "primary",
  title: "muted",
  assignment: "muted",
  evidence: "primary",
  analysis: "info",
  link: "primary",
  warning: "warning",
  response: "muted",
  responseDone: "info",
  other: "muted",
};

const responseRunNames = computed(
  () => new Map(responseRuns.value.flatMap((r) => (r.name ? [[r.run_id, r.name]] : []))),
);
/** A response entry names its saved AutoResolve and what it covers; its title already names the person. */
function eventSubtitle(e: TimelineEntry) {
  const time = securityTime(e.timestamp / 1000);
  if (!e.response) return raw([e.actor, time].filter(Boolean).join(" · "));
  const n = e.entities?.length ?? 0;
  const covers = n
    ? t(
        "autoresolve.response.event.covers",
        { n, nouns: entityNoun(sharedKind(e.entities ?? []), n, t) },
        n,
      )
    : null;
  const name = e.runId ? responseRunNames.value.get(e.runId) : undefined;
  return raw([name, covers, time].filter(Boolean).join(" · "));
}

/** A linked case's title when this page has loaded it; incidents aren't loaded here. */
const linkedTitle = (key: LinkKey, id: string) =>
  key.startsWith("escalated") ? null : (seenCases.get(id)?.title ?? null);

/** The open case's own detection, by the same title its detections block shows. */
const ownDetectionTitle = computed(() => {
  const id = caseDetectionId(summary.value?.group_values);
  if (!id) return null;
  return (
    detections.value.find((d) => d.alertId === id)?.name ?? byId.value.get(id)?.meta.title ?? null
  );
});

interface LinkChip {
  key: LinkKey;
  id: string;
  title: string | null;
  tip: I18nText | null;
}

/** Split links name the entity or this case's detection, so neither side needs the other case loaded. */
function linkChip(key: LinkKey, id: string, carried?: string | null): LinkChip {
  const loaded = linkedTitle(key, id);
  if (key === "promotedFrom")
    return { key, id, title: ownDetectionTitle.value ?? loaded, tip: null };
  if (key !== "promotedTo") return { key, id, title: loaded, tip: null };
  // An older server's event carries no entity, so it is read from the case once this page has it.
  const entity = carried || caseEntities(seenCases.get(id) ?? {})[0]?.value || null;
  const detection = ownDetectionTitle.value;
  const full = loaded
    ? raw(loaded)
    : detection && entity
      ? t("siem.cases.links.splitTitle", { detection, entity })
      : null;
  return { key, id, title: entity, tip: full };
}

const SPLIT_KEYS = new Set(["promotedFrom", "promotedTo"]);
/** The entity a moved-out case is about, for an older server's event that names none. */
const ownEntity = computed(
  () => summary.value?.origin?.entity?.value ?? caseEntities(summary.value ?? {})[0]?.value ?? "",
);
/** The case a split line links to, as its header chip would name it. */
const timelineLink = (e: TimelineEntry) =>
  linkChip(e.key as LinkKey, String(e.params.id), e.params.entity ? String(e.params.entity) : null);

/** A split line names the entity that moved out, or the detection it moved out of. */
function linkEventTitle(e: TimelineEntry) {
  const key = e.key as LinkKey;
  if (!SPLIT_KEYS.has(key)) return linkText(t, key, linkedTitle(key, String(e.params.id)));
  const { title } = timelineLink(e);
  if (key === "promotedFrom") {
    const name = linkedName(t, key, title);
    const entity = e.params.entity || ownEntity.value;
    return entity
      ? t("siem.cases.event.movedFrom", { name, entity })
      : t("siem.cases.event.movedFromUnnamed", { name });
  }
  return title
    ? t("siem.cases.event.movedOut", { entity: title })
    : t("siem.cases.event.movedOutUnnamed");
}

/** A run line also counts the digests it folded, in its own plural. */
function eventTitle(e: TimelineEntry) {
  if (e.kind === "link") return linkEventTitle(e);
  if (e.response || e.fullKey) return t(e.key, e.params);
  const n = Number(e.params.n ?? 1);
  const digests = Number(e.params.digests ?? 0);
  const params = {
    ...e.params,
    ...(e.params.name ? { name: detectionTitle(String(e.params.name), e.alertId) } : {}),
    ...(e.alertNames
      ? {
          names: shortList(
            e.alertNames.map((name) => detectionTitle(name)),
            3,
            String(locale.value),
            (more) => t("siem.cases.event.moreAlerts", { n: more }),
          ),
        }
      : {}),
    ...(digests ? { digestsText: t("siem.cases.event.digestsSent", { n: digests }, digests) } : {}),
  };
  return t(`siem.cases.event.${e.key}`, params, n);
}

/** Split-out cases past the header's few, counted rather than listed; a lone extra is listed. */
const splitShown = computed(() => {
  const all = links.value.promotedTo;
  return all.length <= MAX_SPLIT_LINKS + 1 ? all : all.slice(0, MAX_SPLIT_LINKS);
});
const splitMore = computed(() => links.value.promotedTo.length - splitShown.value.length);
/** The case's continuation, recurrence and split links, newest relation first. */
const linkChips = computed<LinkChip[]>(() => [
  ...(["continuedIn", "continues", "recurredAs", "recurrenceOf", "promotedFrom"] as const).flatMap(
    (key) => {
      const id = links.value[key];
      return id ? [linkChip(key, id)] : [];
    },
  ),
  // Split-out titles differ only in their trailing entity, so the chip names the entity.
  ...splitShown.value.map((s) => linkChip("promotedTo", s.id, s.entity)),
]);
const linkedIncidents = computed(() => detail.value?.linked_ids ?? []);
/** Opens another case in this drawer, keeping the list's filters, as the link chips do. */
const caseRoute = (id: string) => ({ name: "securityCases", query: { ...route.query, case: id } });
/** Arrives with the detail and timeline together, so the blocks under it never move. */
const why = computed(() => {
  if (detailLoading.value || !summary.value) return null;
  const moved = links.value.promotedTo.map((p) => {
    const chip = linkChip("promotedTo", p.id, p.entity);
    return { id: p.id, name: chip.title, title: chip.tip ?? chip.title };
  });
  const box =
    caseWhy(t, String(locale.value), summary.value, moved) ??
    (whyIncomplete.value ? { sections: [], links: [] } : null);
  return (
    box && {
      ...box,
      links: box.links.map((l) => ({
        ...l,
        name: l.title.trim() || t("siem.overview.untitledCase"),
        to: caseRoute(l.id),
      })),
    }
  );
});
const relatedCases = computed(() =>
  (detail.value?.related_cases ?? []).slice(0, MAX_RELATED_CASES).map((c) => ({
    ...c,
    name: c.title?.trim() || t("siem.overview.untitledCase"),
    shares: sharedEntitiesText(t, String(locale.value), c.shared ?? [], c.shared_count),
    to: caseRoute(c.id),
  })),
);
const relatedMore = computed(() => {
  const listed = detail.value?.related_cases?.length ?? 0;
  return (detail.value?.related_more ?? 0) + Math.max(0, listed - MAX_RELATED_CASES);
});
function onEscalated() {
  if (selectedId.value) void loadDetail(selectedId.value);
  refresh();
}

// Server-confirmed: the row only changes after the server agrees.
const updating = ref(false);

async function setStatus(status: CaseStatus) {
  const c = summary.value;
  if (!c) return;
  updating.value = true;
  const id = c.id;
  try {
    await incidentsService.updateStatus(orgId.value, id, status);
    toast({
      variant: "success",
      message: t("siem.cases.statusChanged", { status: t(`siem.caseStatus.${status}`) }),
    });
    // The server filters by status, so re-ask rather than patch: a closed case must leave "New".
    refetchCases();
    fetchTotals();
    if (stillOpen(id)) void loadDetail(id);
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message ?? t("siem.cases.updateError") });
  } finally {
    updating.value = false;
  }
}

const closeOpen = ref(false);
/** The close dialog was opened as "close as benign and suppress". */
const closeSuppressPreset = ref(false);
const settingsOpen = ref(false);
/** Triage can read what is suppressed, so a recurring case can be checked against it. */
const suppressionsOpen = ref(false);
const detectionNames = computed<Record<string, string>>(() =>
  Object.fromEntries(
    [...byId.value.entries()].map(([id, row]) => [id, row.meta.title || String(row.alert.name)]),
  ),
);

function onTransition(next: CaseStatus) {
  if (next === "resolved") openClose(false);
  else void setStatus(next);
}
function openClose(suppress: boolean) {
  closeSuppressPreset.value = suppress;
  closeOpen.value = true;
}

async function closeCase(form: CaseCloseForm): Promise<boolean> {
  const c = summary.value;
  if (!c) return false;
  const id = c.id;
  const minutes = suppressOf(form);
  try {
    // One call closes as benign and suppresses, so a failed suppression never leaves a half-done close.
    if (minutes) {
      await suppressMutation.mutateAsync({
        case_id: id,
        duration_minutes: minutes,
        reason: form.reason,
        close_case: true,
      });
    } else {
      await securityCases.close(orgId.value, id, form.verdict, form.reason);
    }
    toast({
      variant: "success",
      message: minutes
        ? t("siem.cases.close.closedSuppressed")
        : t("siem.cases.statusChanged", { status: t("siem.caseStatus.resolved") }),
    });
    refetchCases();
    fetchTotals();
    if (stillOpen(id)) void loadDetail(id);
    return true;
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message ?? t("siem.cases.updateError") });
    return false;
  }
}

// OSelect reads "" as no selection and renders a blank trigger, so "nobody" is the null option.
const assigneeOptions = computed(() => [
  { label: t("siem.cases.unassigned"), value: null },
  ...assigneeList.value.map(assigneeOption),
]);
const bulkAssignees = computed<BulkAssignee[]>(() => [
  { label: t("siem.cases.unassigned"), value: "" },
  ...assigneeList.value.map((u) => {
    const o = assigneeOption(u);
    // The bulk menu shows one line, so a name keeps its email to tell namesakes apart.
    const label = o.subLabel
      ? t("oncall.personNameWithEmail", { name: o.label, email: o.subLabel })
      : o.label;
    return { label, value: o.value };
  }),
]);
async function setAssignee(value: unknown) {
  const c = summary.value;
  const assignee = String(value ?? "");
  if (!c || assignee === (c.assigned_to ?? "")) return;
  // A move from one analyst to another is a handoff, which records its note.
  if (c.assigned_to && assignee) {
    openHandoff(assignee);
    return;
  }
  updating.value = true;
  const id = c.id;
  try {
    await securityCases.assign(orgId.value, id, assignee);
    refetchCases();
    toast({
      variant: "success",
      message: assignee
        ? t("siem.cases.assignedTo", { to: assignee })
        : t("siem.cases.unassignedToast"),
    });
    if (stillOpen(id)) void loadDetail(id);
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message ?? t("siem.cases.updateError") });
  } finally {
    updating.value = false;
  }
}

// SOC queue: teams, saved views and handoff.
const teamsQuery = useQuery(() => ({
  ...securityTeamsQuery(orgId.value),
  enabled: !!orgId.value,
}));
const teamList = computed(() => teamsQuery.data.value ?? []);
const teamOf = (id?: string | null) => teamLabel(teamList.value, id);
const teamsOpen = ref(false);
const viewsQuery = useQuery(() => ({
  ...queueViewsQuery(orgId.value),
  enabled: !!orgId.value,
}));
const views = computed(() => viewsQuery.data.value ?? []);
const queueFilters = computed<QueueFilters>(() => ({
  status: statusesOf(statusFilter.value) ?? [],
  priority: [...priorityFilter.value],
  team: [...teamFilter.value],
  assignee: assigneeFilter.value,
  sla: [...slaFilter.value],
  sort: sortOrder.value,
}));
const pickedViewId = ref<string | null>(null);
const currentView = computed(() => activeView(views.value, queueFilters.value, pickedViewId.value));
// A pick holds only while its filters do, so filters matching two views later name neither.
watch(queueFilters, (filters) => {
  const picked = views.value.find((v) => v.id === pickedViewId.value);
  if (picked && !sameFilters(picked.filters, filters)) pickedViewId.value = null;
});
watch(orgId, () => {
  pickedViewId.value = null;
});
/** The page's status filter for a view's statuses: one status, the working queue, or all. */
function statusOfView(statuses: CaseStatus[]): StatusFilter {
  if (statuses.length === 1) return statuses[0];
  const working =
    statuses.length === WORKING_STATUSES.length &&
    WORKING_STATUSES.every((s) => statuses.includes(s));
  return working ? null : ALL_STATUSES;
}
function applyView(view: QueueView) {
  const f = view.filters;
  pickedViewId.value = view.id;
  batched(() => {
    statusFilter.value = statusOfView(f.status);
    priorityFilter.value = [...f.priority];
    assigneeFilter.value = f.assignee ?? null;
    teamFilter.value = [...f.team];
    slaFilter.value = [...f.sla];
    sortOrder.value = f.sort ?? "activity";
    detectionFilter.value = [];
    responseFilter.value = null;
    // A view names no search or entity, so text left from a deep link would hide its cases.
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
    search.value = "";
    entityFilter.value = "";
    debouncedSearch.value = "";
    debouncedEntity.value = "";
  }, true);
}
const saveView = useMutation(() => saveQueueViewMutation(orgId.value));
const viewError = ref<I18nText | null>(null);
async function onSaveView(values: { name: string; shared: boolean }) {
  viewError.value = null;
  try {
    await saveView.mutateAsync({ body: { ...values, filters: queueFilters.value } });
  } catch (e: any) {
    viewError.value = raw(e?.response?.data?.message) || t("siem.queue.views.saveFailed");
    return false;
  }
  analytics.track("security_queue_view_saved", { shared: values.shared });
  toast({ variant: "success", message: t("siem.queue.views.saved") });
  return true;
}
const removeView = useMutation(() => deleteQueueViewMutation(orgId.value));
async function onRemoveView(view: QueueView) {
  try {
    await removeView.mutateAsync(view.id);
    toast({ variant: "success", message: t("siem.queue.views.deleted") });
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.queue.views.deleteFailed"),
    });
  }
}
const handoffOpen = ref(false);
const handoffPreset = ref<string | null>(null);
const handoffError = ref<I18nText | null>(null);
const handoff = useMutation(() => handoffCaseMutation(orgId.value));
const handoffCurrent = computed(() => ({
  assigned_to: summary.value?.assigned_to ?? null,
  team: selectedId.value ? (seenCases.get(selectedId.value)?.team ?? null) : null,
}));
function openHandoff(preset: string | null = null) {
  handoffPreset.value = preset;
  handoffError.value = null;
  handoffOpen.value = true;
}
async function onHandOff(body: CaseHandoff) {
  const c = summary.value;
  if (!c) return false;
  handoffError.value = null;
  try {
    const res = await handoff.mutateAsync({ caseId: c.id, body });
    // The incident read does not carry the team, so the reply is its only source off this page.
    if (res)
      seenCases.set(c.id, { ...(seenCases.get(c.id) ?? (c as CaseRow)), team: res.team ?? null });
    analytics.track("security_case_handed_off", { team: body.team !== undefined });
    toast({
      variant: "success",
      message: res?.ack_moved ? t("siem.queue.handoff.doneAck") : t("siem.queue.handoff.done"),
    });
  } catch (e: any) {
    handoffError.value = raw(e?.response?.data?.message) || t("siem.queue.handoff.failed");
    // A failed note follows a committed ownership change, so the owners shown are reread.
    refetchCases();
    if (stillOpen(c.id)) void loadDetail(c.id);
    return false;
  }
  refetchCases();
  if (stillOpen(c.id)) void loadDetail(c.id);
  return true;
}
/** When this analyst last opened Cases, per browser, so a handoff since then is news. */
const handoffSeenAt = ref(0);
const handoffSeenKey = (org: string, user: string) => `security.cases.handoffSeen.${org}.${user}`;
/** Bumped per visit, org or user; a read begun for an earlier one says nothing about this one. */
let handoffVisit = 0;
// A direct read, never the cache: a cached or shared in-flight read can predate this visit.
async function noticeHandoffs(org: string, user: string) {
  const visit = ++handoffVisit;
  const startedAt = Date.now();
  let incidents: CaseRow[];
  try {
    const res = await securityCases.searchCases(org, {
      assignee: "me",
      status: [...WORKING_STATUSES],
      limit: 100,
    });
    incidents = res.data.incidents;
  } catch {
    return;
  }
  if (visit !== handoffVisit) return;
  const n = handedToSince(incidents, user, handoffSeenAt.value);
  const seen = Number(localStorage.getItem(handoffSeenKey(org, user)) ?? 0);
  localStorage.setItem(handoffSeenKey(org, user), String(Math.max(seen, startedAt)));
  const mine = views.value.find((v) => v.id === "builtin:my_open");
  if (n > 0) {
    toast({
      variant: "info",
      message: t("siem.queue.handoff.arrived", { n }, n),
      ...(mine
        ? { action: { label: t("siem.queue.handoff.showMine"), handler: () => applyView(mine) } }
        : {}),
    });
  }
}
watch(
  [orgId, userEmail],
  ([org, user]) => {
    handoffVisit++;
    handoffSeenAt.value =
      org && user ? Number(localStorage.getItem(handoffSeenKey(org, user)) ?? 0) : 0;
    if (org && user) void noticeHandoffs(org, user);
  },
  { immediate: true },
);
const handedToMe = (c: CaseRow) =>
  !!c.handed_off_at &&
  (c.assigned_to ?? "").toLowerCase() === userEmail.value.toLowerCase() &&
  c.handed_off_at / 1000 > handoffSeenAt.value;

const priorityOptions = computed(() =>
  PRIORITIES.map((p) => ({
    label: t("siem.cases.priorityOption", { p, level: t(toneLabelKey(toneOfPriority(p))) }),
    value: p,
  })),
);
async function setPriority(value: unknown) {
  const c = summary.value;
  const severity = String(value ?? "");
  if (!c || !PRIORITIES.includes(severity as CasePriority) || severity === c.severity) return;
  updating.value = true;
  const id = c.id;
  try {
    await incidentsService.updateIncident(orgId.value, id, { severity });
    refetchCases();
    toast({ variant: "success", message: t("siem.cases.priorityChanged", { p: severity }) });
    if (stillOpen(id)) void loadDetail(id);
  } catch (e: any) {
    toast({ variant: "error", message: e?.response?.data?.message ?? t("siem.cases.updateError") });
  } finally {
    updating.value = false;
  }
}

// Drafts are per case, so a half-written note never follows the analyst to the next case.
const drafts = ref<Record<string, string>>({});
const postingId = ref<string | null>(null);
const comment = computed({
  get: () => (selectedId.value ? (drafts.value[selectedId.value] ?? "") : ""),
  set: (text: string) => {
    if (selectedId.value) drafts.value = { ...drafts.value, [selectedId.value]: text };
  },
});
const posting = computed(() => !!postingId.value && postingId.value === selectedId.value);
async function postComment() {
  const c = summary.value;
  const text = comment.value.trim();
  if (!c || !text || postingId.value) return;
  const id = c.id;
  const mine = detailSeq;
  postingId.value = id;
  try {
    await incidentsService.postComment(orgId.value, id, text);
    statsChanged();
    const { [id]: _posted, ...rest } = drafts.value;
    drafts.value = rest;
  } catch (e: any) {
    toast({
      variant: "error",
      message: e?.response?.data?.message ?? t("siem.cases.commentError"),
    });
    return;
  } finally {
    postingId.value = null;
  }
  // Another case opened meanwhile owns the timeline now.
  if (stillOpen(id) && mine === detailSeq) await reloadTimeline({ quiet: true });
}

// Analysis runs in the background, so the incident is polled until the run ends.
const RCA_POLL_MS = 5_000;
const { requestRca } = useRcaTrigger();
/** Report of the incident's newest completed run. */
const rca = ref("");
/** The shown run's proposed actions and paging advice, for the verdict card. */
const rcaVerdict = shallowRef<RcaVerdictView | null>(null);
let rcaLoaded: { incidentId: string; runId: string } | null = null;
let rcaPoll: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
const triggering = ref(false);
const cancelling = ref(false);
/** The run whose report the Analysis tab shows: the newest completed one, or one picked below it. */
const shownRcaRunId = ref<string | null>(null);

function stopRcaPoll() {
  clearTimeout(rcaPoll);
  rcaPoll = undefined;
}

async function loadRcaReport(id: string, picked?: string) {
  const runId = picked ?? detail.value?.rca?.report_run?.run_id;
  if (!runId || (rcaLoaded?.incidentId === id && rcaLoaded.runId === runId)) return;
  try {
    const res = await incidentsService.getRcaRun(orgId.value, id, runId);
    if (!stillOpen(id)) return;
    rca.value = res.data.report ?? "";
    const details = rcaVerdictDetails(res.data.result);
    rcaVerdict.value = details
      ? { ...details, pageRecommendation: rcaPageRecommendation(res.data.result) }
      : null;
    rcaLoaded = { incidentId: id, runId };
    shownRcaRunId.value = runId;
  } catch (e: any) {
    if (stillOpen(id)) {
      toast({
        variant: "error",
        message: e?.response?.data?.message ?? t("siem.cases.analysisError"),
      });
    }
  }
}

function syncRca(id: string) {
  if (disposed) return;
  stopRcaPoll();
  if (detail.value?.id !== id) return;
  void loadRcaReport(id);
  if (isLiveRca(detail.value.rca)) rcaPoll = setTimeout(() => void refreshRca(id), RCA_POLL_MS);
}

async function refreshRca(id: string) {
  if (disposed) return;
  try {
    const res = await incidentsService.get(orgId.value, id);
    if (!stillOpen(id) || detail.value?.id !== id) return;
    // A failed run is said in the Analysis tab and the header chip, where it stays.
    detail.value = { ...detail.value, rca: res.data.rca ?? null };
  } catch (e) {
    // A failed read says nothing about the run; keep polling on the last known state.
    console.error("Failed to refresh case analysis:", e);
  }
  syncRca(id);
}

async function runAnalysis() {
  const c = summary.value;
  if (!c) return;
  const id = c.id;
  triggering.value = true;
  try {
    const res = await requestRca(orgId.value, id, {}, { isStillActive: () => stillOpen(id) });
    if (res.status === "exhausted") toast({ variant: "error", message: res.notice });
    else if (res.status === "unavailable") toast({ variant: "error", message: res.message });
    else if (res.status === "started" && stillOpen(id)) await refreshRca(id);
  } catch (e: any) {
    toast({
      variant: "error",
      message: e?.response?.data?.message ?? t("siem.cases.analysisError"),
    });
  } finally {
    triggering.value = false;
  }
}

async function cancelAnalysis() {
  const id = selectedId.value;
  if (!id) return;
  cancelling.value = true;
  try {
    await incidentsService.cancelRca(orgId.value, id);
    if (stillOpen(id)) await refreshRca(id);
  } catch (e: any) {
    toast({
      variant: "error",
      message: e?.response?.data?.message ?? t("siem.cases.analysisError"),
    });
  } finally {
    cancelling.value = false;
  }
}

function viewRcaRun(runId: string) {
  if (selectedId.value) void loadRcaReport(selectedId.value, runId);
}

onBeforeUnmount(() => {
  disposed = true;
  handoffVisit++;
  clearTimeout(debounceTimer);
  stopRcaPoll();
});

function openDetection(alertId: string) {
  const id = byId.value.get(alertId)?.alert.id;
  router.push({
    path: "/security/detections",
    query: { org_identifier: orgId.value, ...(id ? { detection: String(id) } : {}) },
  });
}
// Searched by raw alert name, which is what history rows carry.
function openAlerts() {
  const c = selectedId.value ? summary.value : null;
  const top = c ? detections.value[0]?.alertName : undefined;
  const SLACK_US = 5 * 60_000_000;
  const window = (c && firingRange(siemTriggers.value, c, SLACK_US)) ?? { period: "7d" };
  router.push({
    path: "/security/alerts",
    query: { org_identifier: orgId.value, ...window, ...(top ? { q: top } : {}) },
  });
}

const suppressOpen = ref(false);
async function suppressSimilar(values: CaseSuppressForm): Promise<boolean> {
  const c = summary.value;
  if (!c) return false;
  const id = c.id;
  try {
    await suppressMutation.mutateAsync({
      case_id: id,
      duration_minutes: values.duration,
      reason: values.reason,
      close_case: values.closeCase,
    });
    toast({
      variant: "success",
      message: t("siem.cases.suppress.done", {
        duration: t(`siem.cases.suppress.duration_${values.duration as SuppressDuration}`),
      }),
    });
    if (values.closeCase) fetchTotals();
    if (stillOpen(id)) void loadDetail(id);
    return true;
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.cases.suppress.error"),
    });
    return false;
  }
}

onMounted(() => {
  void loadDetections(orgId.value);
  if (selectedId.value) void loadDetail(selectedId.value);
  syncUrl();
});
</script>

<template>
  <OPageLayout
    :title="t('siem.cases.title')"
    :subtitle="t('siem.cases.subtitle')"
    icon="assignment"
    bleed
    title-data-test="security-cases-title"
  >
    <template v-if="canTriage || canAdmin" #actions>
      <OButton
        v-if="canAdmin"
        variant="outline"
        size="sm"
        icon-left="groups"
        data-test="security-cases-teams"
        @click="teamsOpen = true"
        >{{ t("siem.queue.teams.open") }}</OButton
      >
      <OButton
        v-if="canTriage"
        variant="outline"
        size="sm"
        icon-left="notifications-paused"
        data-test="security-cases-suppressions"
        @click="suppressionsOpen = true"
        >{{ t("siem.cases.activeSuppressions") }}</OButton
      >
      <OButton
        variant="outline"
        size="icon-sm"
        icon-left="settings"
        :aria-label="t('siem.cases.settings.open')"
        data-test="security-cases-settings"
        @click="settingsOpen = true"
      >
        <OTooltip side="bottom" :content="t('siem.cases.settings.open')" />
      </OButton>
    </template>
    <div class="flex min-h-0 flex-1 flex-col">
      <SecurityNotices
        :notices="notices"
        class="mx-page-edge my-3 shrink-0"
        data-test="security-cases-notices"
      />

      <OTable
        :data="cases"
        :columns="columns"
        row-key="id"
        :selection="canTriage ? 'multiple' : 'none'"
        v-model:selected-ids="selectedIds"
        :loading="loading"
        pagination="server"
        :total-count="total"
        v-model:current-page="currentPage"
        v-model:page-size="pageSize"
        :page-size-options="[50, 100, 250]"
        sorting="none"
        :show-global-filter="false"
        :persist-columns="true"
        table-id="security-cases"
        :column-visibility="{ first_alert_at: false }"
        :row-class="rowClass"
        :get-row-status-color="rowRail"
        class="min-h-0 flex-1"
        data-test="security-cases-table"
        @row-click="open"
      >
        <template v-if="canTriage" #selection-actions>
          <SecurityCaseBulkBar
            :assignees="bulkAssignees"
            :priorities="priorityOptions"
            :busy="bulkBusy"
            :merge-blocked="mergeBlocked"
            @close="openBulkClose(false)"
            @close-suppress="openBulkClose(true)"
            @assign="bulkAssign"
            @priority="bulkPriority"
            @merge="openMerge"
            @clear="clearSelection"
          />
        </template>
        <template #toolbar>
          <div class="contents">
            <div class="min-w-0 flex-1 max-md:min-w-32 md:min-w-48">
              <OSearchInput
                v-model="search"
                class="w-full"
                :placeholder="t('siem.cases.searchAll')"
                size="sm"
                data-test="security-cases-search"
              />
            </div>
            <SecurityCaseQueueBar
              v-model:team="teamFilter"
              v-model:sla="slaFilter"
              v-model:sort="sortOrder"
              :views="views"
              :teams="teamList"
              :active-id="currentView?.id ?? null"
              :user="userEmail"
              :can-save="canTriage"
              :can-admin="canAdmin"
              :save-view="onSaveView"
              :save-error="viewError"
              @apply="applyView"
              @remove="onRemoveView"
            />
            <div class="w-40 shrink-0 max-md:order-1 max-md:w-[calc(50%-0.25rem)]">
              <OSelect
                :aria-label="t('siem.cases.filter.priority')"
                :model-value="priorityFilter"
                :options="priorityFilterOptions"
                :placeholder="t('siem.cases.filter.anyPriority')"
                multiple
                clearable
                size="sm"
                data-test="security-cases-filter-priority"
                @update:model-value="
                  (v: unknown) => (priorityFilter = Array.isArray(v) ? (v as CasePriority[]) : [])
                "
              />
            </div>
            <div class="w-56 shrink-0 max-md:order-1 max-md:w-[calc(50%-0.25rem)]">
              <OSelect
                :aria-label="t('siem.cases.filter.detection')"
                :model-value="detectionFilter"
                :options="detectionOptions"
                :placeholder="t('siem.cases.filter.anyDetection')"
                multiple
                searchable
                clearable
                size="sm"
                data-test="security-cases-filter-detection"
                @update:model-value="
                  (v: unknown) => (detectionFilter = Array.isArray(v) ? v.map(String) : [])
                "
              />
            </div>
            <div class="w-48 shrink-0 max-md:order-1 max-md:w-[calc(50%-0.25rem)]">
              <OSelect
                :aria-label="t('siem.cases.filter.assignee')"
                :model-value="assigneeFilter"
                :options="assigneeFilterOptions"
                :placeholder="t('siem.cases.filter.anyAssignee')"
                searchable
                clearable
                size="sm"
                data-test="security-cases-filter-assignee"
                @update:model-value="(v: unknown) => (assigneeFilter = v ? String(v) : null)"
              />
            </div>
            <OSwitch
              :model-value="showingClosed"
              :label="t('siem.cases.filter.showClosed')"
              size="sm"
              class="shrink-0 max-md:order-2"
              data-test="security-cases-show-closed"
              @update:model-value="toggleClosed"
            />
            <div class="w-48 shrink-0 max-md:order-1 max-md:w-[calc(50%-0.25rem)]">
              <OSearchInput
                v-model="entityFilter"
                class="w-full"
                :placeholder="t('siem.cases.filter.entity')"
                size="sm"
                data-test="security-cases-filter-entity"
              />
            </div>
            <div
              class="flex min-w-0 items-center gap-2 max-lg:max-w-full max-lg:flex-wrap max-md:contents"
            >
              <OStatStrip
                compact-values
                :items="stats"
                :loading="totals.open === null && loading"
                selectable
                :row="false"
                :selected-key="statusFilter"
                data-test="security-cases-stats"
                @select="onStatusTile"
              />
              <OStatStrip
                v-if="autoresolveOn"
                compact-values
                :items="responseStats"
                :loading="responseTotal.isPending.value"
                selectable
                :row="false"
                class="border-border-default border-s ps-2 max-md:order-2! max-md:basis-auto! max-md:border-s-0 max-md:ps-0"
                :selected-key="responseFilter"
                data-test="security-cases-response-stats"
                @select="onResponseTile"
              />
              <OStatStrip
                :items="metricStats"
                :loading="caseStats.isPending.value"
                :row="false"
                class="border-border-default border-s ps-2"
                data-test="security-cases-metric-stats"
              />
            </div>
          </div>
        </template>
        <template #toolbar-trailing>
          <OButton
            :variant="settingsFailed ? 'outline-destructive' : 'outline'"
            size="icon-sm"
            :icon-left="settingsFailed ? 'error-outline' : 'refresh'"
            :loading="loading || caseSettings.isFetching.value"
            :aria-label="
              settingsFailed ? t('siem.cases.quietUnavailable') : t('siem.cases.refresh')
            "
            :data-test="
              settingsFailed ? 'security-cases-quiet-unavailable' : 'security-cases-refresh'
            "
            @click="refresh"
          >
            <OTooltip
              side="bottom"
              :content="settingsFailed ? t('siem.cases.quietUnavailable') : t('siem.cases.refresh')"
            />
          </OButton>
        </template>

        <template #cell-severity="{ row }">
          <OTag type="severity" :value="row.severity.toLowerCase()" size="xs" />
        </template>
        <template #cell-title="{ row }">
          <div class="flex min-w-0 flex-col">
            <span class="flex min-w-0 items-center gap-1.5">
              <span
                class="text-text-heading line-clamp-2 min-w-0 font-medium break-words whitespace-normal"
                :data-test="`security-cases-title-${row.id}`"
                >{{ row.title || t("siem.overview.untitledCase") }}</span
              >
              <LinkedRecordTag
                v-if="row.linked_ids?.length"
                kind="incident"
                :ids="row.linked_ids"
              />
              <OTag
                v-if="unread(row)"
                variant="primary-soft"
                icon="data-info-alert"
                size="xs"
                class="shrink-0"
                :data-test="`security-cases-updated-${row.id}`"
                >{{ t("siem.cases.updated")
                }}<OTooltip
                  :content="
                    t('siem.cases.updatedHint', {
                      at: securityTime(Number(row.last_detection_at) / 1000),
                    })
                  "
              /></OTag>
              <OTag
                v-if="handedToMe(row)"
                variant="primary-soft"
                icon="person"
                size="xs"
                class="shrink-0"
                :data-test="`security-cases-handed-${row.id}`"
                >{{ t("siem.queue.handoff.handedToYou") }}</OTag
              >
              <OTag
                v-if="row.historical"
                variant="default-soft"
                icon="history"
                size="xs"
                class="shrink-0"
                :data-test="`security-cases-historical-${row.id}`"
                >{{ t("siem.cases.historical")
                }}<OTooltip :content="t('siem.cases.historicalHint')"
              /></OTag>
            </span>
            <span
              class="flex h-5 min-w-0 items-center gap-1.5 text-xs"
              :title="reasons.get(row.id)?.full"
              :data-test="reasons.get(row.id) ? `security-cases-reason-${row.id}` : undefined"
            >
              <template v-if="reasons.get(row.id)">
                <OTag
                  v-if="reasons.get(row.id)!.tag"
                  variant="default-soft"
                  size="xs"
                  class="shrink-0"
                  :data-test="`security-cases-reason-tag-${row.id}`"
                  >{{ reasons.get(row.id)!.tag }}</OTag
                >
                <!-- Only its 12rem width counts toward the column: a long reason keeps a readable start but cannot push the link off-screen. -->
                <span class="text-text-secondary w-48 min-w-0 basis-[max-content] truncate">{{
                  reasons.get(row.id)!.text
                }}</span>
                <RouterLink
                  v-if="reasons.get(row.id)!.link"
                  :to="caseRoute(reasons.get(row.id)!.link!.id)"
                  class="text-text-link focus-visible:ring-accent rounded-default shrink-0 font-medium whitespace-nowrap outline-none hover:underline focus-visible:ring-2"
                  :data-test="`security-cases-reason-link-${row.id}`"
                  @click.stop
                  @keydown.space.prevent.stop="
                    router.push(caseRoute(reasons.get(row.id)!.link!.id))
                  "
                  >{{ reasons.get(row.id)!.link!.label }}</RouterLink
                >
              </template>
            </span>
          </div>
        </template>
        <template #cell-entity="{ row }">
          <span
            v-if="entitiesOf(row).count"
            class="flex min-w-0 flex-col"
            :data-test="`security-cases-entity-${row.id}`"
          >
            <span v-if="entitiesOf(row).count > 1" class="text-text-secondary text-xs">{{
              entityCountText(entitiesOf(row))
            }}</span>
            <span class="flex min-w-0 items-center gap-1.5">
              <OIcon
                v-if="entitiesOf(row).count === 1"
                :name="ENTITY_ICON[entitiesOf(row).shown[0].kind]"
                size="sm"
                class="text-text-secondary shrink-0"
                :aria-label="t(`siem.entities.kind.${entitiesOf(row).shown[0].kind}`)"
              />
              <OTruncatedText class="text-text-heading min-w-0 font-mono text-xs"
                ><template v-for="(e, i) in entitiesOf(row).shown" :key="e.value"
                  >{{ i ? ", " : ""
                  }}<span :class="{ 'font-bold': e.match }">{{ e.value }}</span></template
                ></OTruncatedText
              >
            </span>
          </span>
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #cell-status="{ row }">
          <span class="flex flex-col items-start gap-0.5">
            <OTag :variant="STATUS_VARIANT[row.status as CaseStatus]" size="xs">{{
              t(`siem.caseStatus.${row.status}`)
            }}</OTag>
            <OTag
              v-if="rowStateChips.get(row.id)"
              type="caseState"
              :value="rowStateChips.get(row.id)"
              size="xs"
              :data-test="`security-cases-row-state-${rowStateChips.get(row.id)}`"
            />
          </span>
        </template>
        <template #cell-sla="{ row }">
          <SecurityCaseSlaBadge :sla="row.sla" :now="now" />
        </template>
        <template #cell-team="{ row }">
          <span v-if="teamOf(row.team).name" class="text-text-heading truncate">{{
            teamOf(row.team).name
          }}</span>
          <span v-else-if="teamOf(row.team).removed" class="text-text-secondary">{{
            t("siem.queue.removedTeam")
          }}</span>
          <span v-else class="text-text-secondary">{{ raw("—") }}</span>
        </template>
        <template #cell-alert_count="{ row }">
          <span class="tabular-nums">{{ formatEventCount(row.alert_count) }}</span>
        </template>
        <template #cell-assigned_to="{ row }">
          <span v-if="row.assigned_to" class="truncate text-xs">{{ row.assigned_to }}</span>
          <span v-else class="text-text-secondary">{{ t("siem.cases.unassigned") }}</span>
        </template>
        <template #cell-first_alert_at="{ row }">
          <OTimeCell :value="row.first_alert_at" unit="us" />
        </template>
        <template #cell-last_alert_at="{ row }">
          <span
            v-if="quietLabel(row)"
            class="text-text-secondary text-xs"
            :data-test="`security-cases-quiet-${row.id}`"
            >{{ quietLabel(row)
            }}<OTooltip
              :content="
                t('siem.cases.lastAlertAt', { at: securityTime(row.last_alert_at / 1000) })
              "
          /></span>
          <OTimeCell v-else :value="row.last_alert_at" unit="us" :now="now" />
        </template>

        <template #empty>
          <SecurityAccessLock
            v-if="caseDenials.length"
            :denials="caseDenials"
            data-test="security-cases-access-lock"
          />
          <OEmptyState
            v-else-if="!loading"
            size="block"
            icon="task-alt"
            :title="t('siem.cases.empty')"
            :description="t('siem.cases.emptyHint')"
            :filtered="filtersActive"
            @action="onEmptyAction"
          />
        </template>
      </OTable>
    </div>

    <SecurityRecordDrawer
      v-if="selectedId"
      :open="!!selectedId"
      v-model:tab="tab"
      :title="
        summary
          ? summary.title || t('siem.overview.untitledCase')
          : detailError
            ? t('siem.cases.notFound')
            : ''
      "
      :eyebrow="t('siem.cases.eyebrow')"
      :subtitle="summary?.id ?? selectedId"
      icon="assignment"
      :tone="tone"
      :facts="facts"
      :tabs="tabs"
      :index="globalIndex"
      :total="globalTotal"
      :share-url="shareUrl"
      :loading="detailLoading"
      data-test="security-cases-drawer"
      @close="close"
      @prev="step(-1)"
      @next="step(1)"
    >
      <template
        v-if="
          canTriage &&
          canEscalate &&
          summary &&
          summary.status !== 'resolved' &&
          !linkedIncidents.length
        "
        #actions
      >
        <OButton
          variant="outline"
          size="sm"
          icon-left="campaign"
          :disabled="!detail"
          data-test="security-cases-drawer-escalate"
          @click="escalateOpen = true"
          >{{ t("siem.cases.escalate.action") }}</OButton
        >
      </template>
      <template v-if="summary" #chips>
        <OTag type="severity" :value="summary.severity.toLowerCase()" size="sm" />
        <OTag :variant="STATUS_VARIANT[summary.status as CaseStatus]" size="sm">{{
          t(`siem.caseStatus.${summary.status}`)
        }}</OTag>
        <OTag
          v-if="stateChip"
          type="caseState"
          :value="stateChip"
          size="sm"
          clickable
          data-test="security-cases-drawer-state"
          @click="openStateChip"
          >{{ stateChipLabel ?? t(`siem.cases.response.${stateChip}`)
          }}<OIcon name="chevron-right" size="xs" class="-me-0.5"
        /></OTag>
        <OTag
          v-if="drawerUpdatedAt"
          variant="primary-soft"
          icon="data-info-alert"
          size="sm"
          data-test="security-cases-drawer-updated"
          >{{ t("siem.cases.updated")
          }}<OTooltip
            :content="t('siem.cases.updatedHint', { at: securityTime(drawerUpdatedAt / 1000) })"
        /></OTag>
        <OTag
          v-if="summary.historical"
          variant="default-soft"
          icon="history"
          size="sm"
          data-test="security-cases-drawer-historical"
          >{{ t("siem.cases.historical") }}<OTooltip :content="t('siem.cases.historicalHint')"
        /></OTag>
        <OTag v-if="summary.assigned_to" variant="default-soft" icon="person" size="sm">{{
          summary.assigned_to
        }}</OTag>
        <OTag v-else variant="default-soft" icon="person" size="sm">{{
          t("siem.cases.unassigned")
        }}</OTag>
        <LinkedRecordTag
          v-if="linkedIncidents.length"
          kind="incident"
          size="sm"
          :ids="linkedIncidents"
        />
        <LinkedRecordTag
          v-for="link in linkChips"
          :key="`${link.key}-${link.id}`"
          kind="case"
          size="sm"
          :ids="[link.id]"
          :relation="link.key"
          :title="link.title"
          :tip="link.tip"
        />
        <OButton
          v-if="splitMore"
          variant="ghost-primary"
          size="xs"
          data-test="security-cases-drawer-split-more"
          @click="tab = 'timeline'"
          >{{ t("siem.cases.links.movedOutMore", { n: splitMore }, splitMore) }}</OButton
        >
        <span
          v-if="eventsError && !eventsLoading"
          class="text-status-error-text flex items-center gap-1 text-xs"
          role="alert"
          data-test="security-cases-drawer-links-error"
        >
          <OIcon name="error-outline" size="xs" />
          {{ t("siem.cases.linksUnavailable") }}
          <OButton variant="ghost-primary" size="xs" @click="reloadTimeline()">{{
            t("common.retry")
          }}</OButton>
        </span>
      </template>

      <template #tab-overview>
        <OBanner v-if="detailError" variant="error-soft" icon="error-outline" dense>{{
          detailError
        }}</OBanner>
        <OBanner
          v-else-if="detail && !detailLoading && hiddenTriggers > 0"
          variant="info"
          icon="info-outline"
          dense
          data-test="security-cases-hidden-alerts"
          >{{
            siemTriggers.length
              ? t("siem.cases.hiddenAlerts", { n: hiddenTriggers }, hiddenTriggers)
              : t("siem.cases.noSecurityAlerts")
          }}</OBanner
        >
        <section v-if="why" class="flex flex-col gap-2" data-test="security-cases-drawer-why">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.cases.why.title") }}
          </h3>
          <div class="border-border-default rounded-surface overflow-hidden border">
            <div v-if="why.sections.length" class="flex flex-col gap-2 px-3 py-2">
              <p v-for="(part, i) in why.sections" :key="i" class="flex flex-col gap-0.5">
                <span class="text-text-heading text-sm">{{ part.lead }}</span>
                <span v-if="part.rest.length" class="text-text-secondary text-xs">{{
                  part.rest.join(" ")
                }}</span>
              </p>
            </div>
            <span
              v-if="whyIncomplete"
              class="text-status-error-text border-border-subtle flex items-center gap-1 px-3 py-2 text-xs"
              :class="{ 'border-t': why.sections.length }"
              role="alert"
              data-test="security-cases-drawer-why-error"
            >
              <OIcon name="error-outline" size="xs" />
              {{ t("siem.cases.why.movedOutUnavailable") }}
              <OButton
                variant="ghost-primary"
                size="xs"
                :loading="eventsLoading"
                @click="reloadTimeline()"
                >{{ t("common.retry") }}</OButton
              >
            </span>
            <RouterLink
              v-for="(l, i) in why.links"
              :key="`${i}-${l.id}`"
              :to="l.to"
              class="border-border-subtle hover:bg-surface-subtle focus-visible:ring-accent flex items-center gap-2 border-t px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-inset"
              data-test="security-cases-drawer-why-link"
            >
              <OIcon name="link" size="sm" class="text-text-secondary shrink-0" />
              <span
                class="text-text-link min-w-0 flex-1 truncate text-sm font-medium"
                :title="l.name"
                >{{ l.name }}</span
              >
              <span v-if="l.meta" class="text-text-secondary shrink-0 text-xs">{{ l.meta }}</span>
            </RouterLink>
          </div>
        </section>
        <SecurityCaseRiskReasons :entries="events" />
        <SecurityIntelMatchPanel :org="orgId" :values="shownEntities.map((e) => e.value)" />
        <section class="flex flex-col gap-2">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.cases.detections") }}
          </h3>
          <div v-if="detailLoading" class="flex justify-center py-4"><OSpinner size="sm" /></div>
          <OEmptyState
            v-else-if="!detections.length"
            size="inline"
            icon="rule"
            :title="t('siem.cases.noDetections')"
          />
          <div v-else class="border-border-default rounded-surface overflow-hidden border">
            <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- role and tabindex are bound only while the row opens a detection, with Enter and Space -->
            <div
              v-for="d in detections"
              :key="d.alertId || d.alertName"
              class="border-border-subtle focus-visible:ring-accent flex items-center gap-2 border-b px-3 py-2 outline-none last:border-b-0 focus-visible:ring-2 focus-visible:ring-inset"
              :class="{ 'hover:bg-surface-subtle cursor-pointer': d.detection }"
              :role="d.detection ? 'button' : undefined"
              :tabindex="d.detection ? 0 : undefined"
              :data-test="`security-cases-drawer-detection-${d.alertName}`"
              @click="d.detection && openDetection(d.alertId)"
              @keydown.enter="d.detection && openDetection(d.alertId)"
              @keydown.space.prevent="d.detection && openDetection(d.alertId)"
            >
              <OTag
                v-if="d.detection"
                type="severity"
                :value="severityTagValue(toneOfSigmaLevel(d.detection.meta.level))"
                :label="t(toneLabelKey(toneOfSigmaLevel(d.detection.meta.level)))"
                size="xs"
              />
              <OTag
                v-else-if="d.gone"
                variant="default-soft"
                size="xs"
                data-test="security-cases-drawer-detection-gone"
                >{{ t("siem.cases.detectionGone") }}</OTag
              >
              <OTag v-else-if="d.unavailable" variant="default-soft" size="xs"
                >{{ t("siem.cases.detectionUnavailable")
                }}<OTooltip :content="t('siem.cases.detectionUnavailableHint')"
              /></OTag>
              <span class="text-text-heading min-w-0 flex-1 truncate text-sm font-medium">{{
                d.name
              }}</span>
              <OTag
                v-for="tech in (d.detection?.meta.techniques ?? []).slice(0, 2)"
                :key="tech"
                variant="purple-soft"
                shape="rounded"
                size="xs"
                >{{ tech }}</OTag
              >
              <span class="text-text-secondary text-xs tabular-nums">{{
                t("siem.cases.firedTimes", d.count)
              }}</span>
            </div>
          </div>
        </section>
        <section class="flex flex-col gap-2">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.cases.entities") }}
          </h3>
          <SecurityKeyValues
            v-if="entityRows.length"
            :rows="visibleEntityRows"
            :narrow-label="autoresolveOn"
            data-test="security-cases-drawer-entities"
          >
            <template #extra="{ row }">
              <AutoResolveEntityStatus
                v-if="entityStatusOf(row)"
                :entity="entityStatusOf(row)!"
                show-run
                class="shrink-0 justify-end"
                @unblock="unblocking = $event"
              />
            </template>
          </SecurityKeyValues>
          <p
            v-if="responseFailed && entityRows.length"
            class="text-status-error-text m-0 flex items-center gap-1 text-xs"
            role="alert"
            data-test="security-cases-drawer-entities-response-error"
          >
            <OIcon name="error-outline" size="xs" class="shrink-0" />
            {{ t("siem.cases.response.statusFailed") }}
            <OButton variant="ghost-primary" size="xs" @click="caseResponse.refetch()">{{
              t("common.retry")
            }}</OButton>
          </p>
          <div
            v-if="hiddenEntities || allEntities.capped"
            class="text-text-secondary mt-2 flex items-center justify-between gap-2 text-xs"
          >
            <span
              v-if="allEntities.capped"
              class="flex flex-wrap items-center gap-1"
              data-test="security-cases-drawer-entities-capped"
            >
              {{ t("siem.cases.entitiesCapped", { n: MAX_LISTED_ENTITIES }) }}
              <OButton variant="ghost-primary" size="xs" @click="tab = 'alerts'">{{
                t("siem.cases.entitiesCappedAlerts")
              }}</OButton>
            </span>
            <span v-else>{{
              showAllEntities ? "" : t("siem.cases.moreEntitiesHidden", { n: hiddenEntities })
            }}</span>
            <OButton
              v-if="hiddenEntities"
              variant="ghost-primary"
              size="xs"
              data-test="security-cases-drawer-all-entities"
              @click="showAllEntities = !showAllEntities"
              >{{
                showAllEntities
                  ? t("siem.cases.showFewerEntities")
                  : allEntities.capped
                    ? t("siem.cases.showListedEntities", { n: allEntities.count })
                    : t("siem.cases.showAllEntities", { label: entityCountText(allEntities) })
              }}</OButton
            >
          </div>
          <span
            v-else-if="!entityRows.length"
            class="text-text-secondary text-xs"
            data-test="security-cases-drawer-no-entities"
            >{{ t("siem.cases.noEntitiesNamed") }}</span
          >
        </section>
        <section
          v-if="relatedCases.length"
          class="flex flex-col gap-2"
          data-test="security-cases-drawer-related"
        >
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.cases.related.title") }}
          </h3>
          <div class="border-border-default rounded-surface overflow-hidden border">
            <RouterLink
              v-for="r in relatedCases"
              :key="r.id"
              :to="r.to"
              class="border-border-subtle hover:bg-surface-subtle focus-visible:ring-accent flex items-center gap-2 border-b px-3 py-2 outline-none last:border-b-0 focus-visible:ring-2 focus-visible:ring-inset"
              data-test="security-cases-drawer-related-case"
            >
              <OTag type="severity" :value="r.severity.toLowerCase()" size="xs" />
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="text-text-heading truncate text-sm font-medium" :title="r.name">{{
                  r.name
                }}</span>
                <span class="text-text-secondary text-xs break-words">{{ r.shares }}</span>
              </span>
              <span class="text-text-secondary shrink-0 text-xs">
                <template v-if="quietLabel(r)">{{ quietLabel(r) }}</template>
                <OTimeCell v-else :value="r.last_alert_at" unit="us" :now="now" />
              </span>
            </RouterLink>
          </div>
          <span
            v-if="relatedMore > 0"
            class="text-text-secondary text-xs"
            data-test="security-cases-drawer-related-more"
            >{{ t("siem.cases.related.moreCases", { n: relatedMore }, relatedMore) }}</span
          >
        </section>
      </template>

      <template #tab-alerts>
        <div v-if="detailLoading" class="flex justify-center py-6"><OSpinner size="sm" /></div>
        <OEmptyState
          v-else-if="!alertRows.length"
          size="inline"
          icon="notifications-active"
          :title="t('siem.cases.noAlerts')"
        />
        <div
          v-else
          class="border-border-default rounded-surface overflow-hidden border"
          data-test="security-cases-drawer-alerts"
        >
          <OCollapsible
            v-for="(a, i) in alertRows"
            :key="`${a.alert_id}-${a.alert_fired_at}`"
            :default-open="i === 0"
            class="border-border-subtle border-b last:border-b-0"
            trigger-class="!px-3 !py-2"
            :data-test="`security-cases-drawer-firing-${i}`"
          >
            <template #trigger>
              <div class="flex min-w-0 flex-1 items-center gap-3 text-start">
                <div class="flex min-w-0 flex-1 flex-col">
                  <OTruncatedText class="text-text-heading text-sm font-medium">{{
                    detectionTitle(a.alert_name, a.alert_id)
                  }}</OTruncatedText>
                  <span class="text-text-secondary text-2xs">{{
                    t(`siem.cases.reason.${a.correlation_reason}`)
                  }}</span>
                </div>
                <OTag v-if="isUnavailable(a.alert_id)" variant="default-soft" size="xs"
                  >{{ t("siem.cases.detectionUnavailable")
                  }}<OTooltip :content="t('siem.cases.detectionUnavailableHint')"
                /></OTag>
                <OTag v-if="a.alert_kind === 'external'" variant="cyan-soft" size="xs">{{
                  a.detected_source || t("siem.cases.external")
                }}</OTag>
                <OTimeCell :value="a.alert_fired_at" unit="us" class="shrink-0 text-xs" />
              </div>
            </template>
            <!-- A risk firing's events may predate the case it joined, so the case span cuts nothing. -->
            <SecurityCaseFiringEvidence
              v-if="a.alert_kind !== 'external' && byId.get(String(a.alert_id))"
              :org="orgId"
              :alert-id="String(a.alert_id)"
              :fired-at="a.alert_fired_at"
              :period-minutes="byId.get(String(a.alert_id))?.alert.trigger_condition?.period"
              :source-type="byId.get(String(a.alert_id))?.meta.sourceType"
              :entities="shownEntities"
              :case-span="String(a.correlation_reason) === 'risk' ? undefined : caseSpan"
              :data-test="`security-cases-drawer-evidence-${i}`"
            />
          </OCollapsible>
        </div>
      </template>

      <template #tab-timeline>
        <SecurityCaseHuntEvidence :events="events" :org-id="orgId" />
        <div v-if="canTriage" class="flex flex-col gap-2">
          <OTextarea
            v-model="comment"
            :placeholder="t('siem.cases.commentPlaceholder')"
            :rows="3"
            autogrow
            data-test="security-cases-drawer-comment"
          />
          <div class="flex justify-end">
            <OButton
              variant="primary"
              size="sm-action"
              icon-left="send"
              :loading="posting"
              :disabled="!comment.trim()"
              data-test="security-cases-drawer-post-comment"
              @click="postComment"
            >
              {{ t("siem.cases.postComment") }}
            </OButton>
          </div>
        </div>
        <OBanner
          v-if="eventsPartial && !eventsLoading"
          variant="warning"
          icon="warning-amber"
          dense
          data-test="security-cases-drawer-timeline-partial"
        >
          {{ t("siem.cases.timelinePartial") }}
        </OBanner>
        <div v-if="eventsLoading" class="flex justify-center py-6"><OSpinner size="sm" /></div>
        <OBanner
          v-else-if="eventsError"
          variant="error-soft"
          icon="error-outline"
          dense
          inline-actions
          data-test="security-cases-drawer-timeline-error"
        >
          {{ t("siem.cases.timelineError") }}
          <template #actions>
            <OButton variant="outline" size="xs" @click="reloadTimeline()">{{
              t("common.retry")
            }}</OButton>
          </template>
        </OBanner>
        <OEmptyState
          v-else-if="!events.length"
          size="inline"
          icon="history"
          :title="t('siem.cases.noEvents')"
        />
        <OTimeline v-else data-test="security-cases-drawer-timeline">
          <OTimelineItem
            v-for="(e, i) in events"
            :key="`${e.timestamp}-${i}`"
            :title="eventTitle(e)"
            :subtitle="eventSubtitle(e)"
            :icon="e.icon"
            :variant="TIMELINE_VARIANT[e.kind]"
          >
            <LinkedRecordTag
              v-if="SPLIT_KEYS.has(e.key)"
              class="mt-1"
              kind="case"
              :ids="[timelineLink(e).id]"
              :relation="timelineLink(e).key"
              :title="timelineLink(e).title"
              :tip="timelineLink(e).tip"
            />
            <p
              v-if="e.body"
              class="text-text-heading bg-surface-subtle rounded-surface mt-1 px-3 py-2 text-sm whitespace-pre-wrap"
            >
              {{ e.body }}
            </p>
          </OTimelineItem>
        </OTimeline>
      </template>

      <template #tab-analysis>
        <SecurityCaseAnalysis
          :org-id="orgId"
          :case-id="summary?.id ?? ''"
          :rca="detail?.rca ?? null"
          :report="rca"
          :verdict-details="rcaVerdict"
          :firing-scope="caseFiringScope"
          :shown-run-id="shownRcaRunId"
          :can-run="canTriage"
          :triggering="triggering"
          :cancelling="cancelling"
          :off-reason="detail?.rca_off_reason ?? null"
          @run="runAnalysis"
          @cancel="cancelAnalysis"
          @view-run="viewRcaRun"
        />
      </template>

      <template v-if="autoresolveOn && summary" #tab-response>
        <IncidentAutoResolve
          :org-id="orgId"
          :incident-id="summary.id"
          record="case"
          :entity-count="shownEntities.length"
          :entities="shownEntities"
          :detections="responseDetections"
          :can-set-up="canAuthor"
        />
      </template>

      <template v-if="summary" #footer>
        <div v-if="canTriage" class="w-44">
          <OSelect
            :aria-label="t('siem.aria.casePriority')"
            :model-value="summary.severity"
            :options="priorityOptions"
            :disabled="updating"
            size="sm"
            data-test="security-cases-drawer-priority"
            @update:model-value="setPriority"
          />
        </div>
        <div v-if="canTriage" class="w-56">
          <OSelect
            :aria-label="t('siem.aria.caseAssignee')"
            :model-value="summary.assigned_to || null"
            :options="assigneeOptions"
            :disabled="updating"
            searchable
            size="sm"
            data-test="security-cases-drawer-assignee"
            @update:model-value="setAssignee"
          />
        </div>
        <OButton
          v-if="canTriage && summary.status !== 'resolved'"
          variant="outline"
          size="sm-action"
          icon-left="swap-horiz"
          data-test="security-cases-drawer-handoff"
          @click="openHandoff()"
          >{{ t("siem.queue.handoff.open") }}</OButton
        >
        <div class="flex-1" />
        <ODropdown side="top" align="end">
          <template #trigger>
            <OButton
              variant="outline"
              size="icon-sm"
              icon-left="more-vert"
              :aria-label="t('siem.cases.moreActions')"
              data-test="security-cases-drawer-more"
            >
              <OTooltip side="top" :content="t('siem.cases.moreActions')" />
            </OButton>
          </template>
          <ODropdownItem
            v-if="canTriage && summary.status !== 'resolved'"
            icon-left="task-alt"
            data-test="security-cases-drawer-close-suppress"
            @select="openClose(true)"
            >{{ t("siem.cases.closeSuppress") }}</ODropdownItem
          >
          <ODropdownItem
            v-if="canTriage && shownEntities.length"
            icon-left="volume-off"
            data-test="security-cases-drawer-suppress"
            @select="suppressOpen = true"
            >{{ t("siem.cases.suppress.open") }}</ODropdownItem
          >
          <ODropdownItem
            v-else-if="canTriage"
            icon-left="volume-off"
            disabled
            data-test="security-cases-drawer-suppress-unavailable"
            >{{ t("siem.cases.suppress.noEntity") }}</ODropdownItem
          >
          <ODropdownItem
            icon-left="notifications-active"
            data-test="security-cases-drawer-open-alerts"
            @select="openAlerts"
            >{{ t("siem.cases.viewFirings") }}</ODropdownItem
          >
        </ODropdown>
        <template v-if="canTriage">
          <OButton
            v-for="next in TRANSITIONS[summary.status as CaseStatus]"
            :key="next"
            :variant="next === TRANSITIONS[summary.status as CaseStatus][0] ? 'primary' : 'outline'"
            size="sm-action"
            :loading="updating"
            :data-test="`security-cases-drawer-status-${next}`"
            @click="onTransition(next)"
          >
            {{ t(`siem.cases.transition.${next}`) }}
          </OButton>
        </template>
      </template>
    </SecurityRecordDrawer>
    <!-- Mounted on open: a dialog teleported before the drawer opened would stack under it. -->
    <SecurityCaseCloseDialog
      v-if="closeOpen"
      v-model:open="closeOpen"
      :close="closeCase"
      :suppress-preset="closeSuppressPreset"
      :no-entity="shownEntities.length ? 0 : 1"
      :response-note="closeResponseNote"
    />
    <AutoResolveUnblockDialog
      v-if="unblocking?.run_id"
      :open="!!unblocking"
      :org-id="orgId"
      :run-id="unblocking.run_id"
      :value="unblocking.value"
      @update:open="(open) => !open && (unblocking = null)"
      @started="tab = 'response'"
    />
    <SecurityCaseCloseDialog
      v-if="canTriage && bulkCloseOpen"
      v-model:open="bulkCloseOpen"
      :count="bulkCloseResults ? bulkCloseResults.length : selectedIds.length"
      :high="highSelected"
      :suppress-preset="bulkSuppressPreset"
      :results="bulkCloseResults"
      :no-entity="selectedWithoutEntity"
      :close="bulkClose"
      data-test="security-cases-bulk-close-dialog"
    />
    <SecurityCaseMergeDialog
      v-if="canTriage && mergeOpen"
      v-model:open="mergeOpen"
      :cases="mergeCandidates"
      :merge="mergeSelected"
    />
    <SecurityCaseSuppressDialog
      v-if="canTriage && suppressOpen"
      v-model:open="suppressOpen"
      :allow-long="canAuthor"
      :suppress="suppressSimilar"
    />
    <SecurityCaseSettingsDialog
      v-if="canTriage || canAdmin"
      v-model:open="settingsOpen"
      :read-only="!canAdmin"
    />
    <SecurityTeamsDialog v-if="canAdmin" v-model:open="teamsOpen" :assignees="assigneeList" />
    <SecurityCaseBulkHandoffDialog
      v-if="canTriage"
      v-model:open="bulkHandoffOpen"
      :count="selectedIds.length"
      :hand-off="bulkHandOff"
    />
    <SecurityCaseHandoffDialog
      v-if="canTriage && summary"
      v-model:open="handoffOpen"
      :current="handoffCurrent"
      :preset="handoffPreset"
      :assignees="assigneeList"
      :teams="teamList"
      :hand-off="onHandOff"
      :error="handoffError"
    />
    <SecurityCaseEscalateDialog
      v-if="canTriage && canEscalate && escalateOpen && summary"
      v-model:open="escalateOpen"
      :can-open-new="canOpenIncident"
      :can-link="canLinkIncident"
      :case-id="summary.id"
      :title="summary.title || t('siem.overview.untitledCase')"
      :priority="summary.severity"
      @escalated="onEscalated"
    />
    <ODrawer
      v-if="canTriage && suppressionsOpen"
      v-model:open="suppressionsOpen"
      size="lg"
      bleed
      :title="t('siem.cases.activeSuppressions')"
      :sub-title="t('siem.cases.activeSuppressionsHint')"
      data-test="security-cases-suppressions-drawer"
    >
      <OContent class="flex flex-col gap-4">
        <SecuritySuppressions
          :org-id="orgId"
          :can-admin="canAdmin"
          :detection-names="detectionNames"
        />
      </OContent>
    </ODrawer>
  </OPageLayout>
</template>
