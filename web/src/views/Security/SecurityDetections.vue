<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A detection is a scheduled alert carrying a Sigma rule in its context_attributes. -->
<script setup lang="ts">
import { securityTime } from "@/utils/security/time";
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { watchPaletteAdd } from "@/utils/paletteIntent";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import SecurityAccessLock from "@/components/security/SecurityAccessLock.vue";
import { failedRequests, viewDenial } from "@/composables/useAccessStore";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import SecurityRecordDrawer, {
  type RecordFact,
  type RecordTab,
} from "@/components/security/SecurityRecordDrawer.vue";
import SecurityKeyValues, { type KeyValueRow } from "@/components/security/SecurityKeyValues.vue";
import SecurityDetectionCaseGrouping from "@/components/security/SecurityDetectionCaseGrouping.vue";
import { caseOptionsOf, spanField } from "@/utils/security/caseGrouping";
import SecurityNewDetectionDialog, {
  type DetectionEditTarget,
  type NewDetectionPreset,
} from "@/components/security/SecurityNewDetectionDialog.vue";
import SecurityDetectionExceptions from "@/components/security/SecurityDetectionExceptions.vue";
import SecurityDetectionAutoResolve from "@/components/security/SecurityDetectionAutoResolve.vue";
import AlertListAutoResolveChip from "@/components/alerts/AlertListAutoResolveChip.vue";
import { useDetectionAutoResolve } from "@/composables/security/useDetectionAutoResolve";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import SecurityTuningDrawer from "@/components/security/SecurityTuningDrawer.vue";
import alertsService from "@/services/alerts";
import {
  countsByAlert,
  useAlertHistorySummary,
} from "@/composables/security/useAlertHistorySummary";
import { STATUS_VARIANT, firingStatus, type FiringStatus } from "@/utils/security/firings";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { usePruneSelection } from "@/composables/security/usePruneSelection";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";
import { useSiemDetections, type DetectionRow } from "@/composables/security/useSiemDetections";
import { whereOfDetectionSql } from "@/utils/security/detection";
import { isFiring, type HistoryRow } from "@/utils/security/history";
import { normalizeTactic, techniqueUrl } from "@/utils/security/mitre";
import { detectionState, toMicros, type DetectionState } from "@/utils/security/content";
import {
  SEVERITY_TONES,
  severityRailColor,
  severityTagValue,
  toneLabelKey,
  toneOfSigmaLevel,
  type SeverityTone,
} from "@/utils/security/severity";
import { b64EncodeUnicode, formatEventCount, uiIntlLocale } from "@/utils/formatters";
import { displayOrder, positionOf, stepRow, type NavTable } from "@/utils/security/recordNav";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { matchesAnyKey } from "@/utils/filterKeys";
import { useQuery } from "@tanstack/vue-query";
import { caseStatsQuery } from "@/services/securityCases.queries";
import type { DetectionVerdicts, StatsWindow } from "@/services/securityCases";
import { MIN_FP_SAMPLE, fpRateOf, fpRateSortValue } from "@/utils/security/cases";

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");
const { confirm } = useConfirmDialog();
// Creating, editing and running detections is authoring (POST); deleting one is admin (DELETE).
const { loaded: accessLoaded, canEnter, canAuthor, canAdmin } = useSecurityAccess();
const {
  shown: autoResolveShown,
  savedFor: autoResolvesOf,
  confirmDelete: confirmAutoResolveDelete,
} = useDetectionAutoResolve(canAuthor);
/** The detection drawer is wider than the other Security drawers, so its seven tabs fit at 1440 px. */
const DRAWER_WIDTH = 56;

const {
  rows,
  siemRows,
  loading,
  error,
  forbidden: rulesForbidden,
  failure: rulesFailure,
  load: loadRules,
  loadFull: loadFullRule,
  patch: patchRule,
  remove: removeRule,
} = useSiemDetections();
// last_triggered_at is the alert's last evaluation, not its last firing, so firings come from history.
const summary24h = useAlertHistorySummary();
const firings = computed(() => countsByAlert(summary24h.rows.value));
const firingsPartial = summary24h.partial;
const firingsLoading = summary24h.loading;
const firingsError = summary24h.error;
// Without the alerts read the list is empty for lack of a grant, not for lack of detections.
const denials = computed(() =>
  rulesForbidden.value || summary24h.forbidden.value
    ? [viewDenial("alerts", "list", failedRequests(rulesFailure.value, summary24h.failure.value))]
    : [],
);
/** Bucket width of the 24 h summary; a firing's time is known to this precision. */
const FIRINGS_BUCKET_MS = 5 * 60_000;

const notices = computed<SecurityNotice[]>(() => {
  const out: SecurityNotice[] = [];
  if (firingsError.value) {
    out.push({
      key: "firings-error",
      tone: "error",
      text: t("siem.detections.firingsErrorBanner", { reason: firingsError.value }),
      dataTest: "security-detections-firings-error",
    });
  }
  if (firingsPartial.value) {
    out.push({
      key: "firings-partial",
      tone: "warning",
      text: t("siem.detections.firingsPartial"),
      dataTest: "security-detections-firings-partial",
    });
  }
  if (summary24h.effectiveStartMs.value) {
    out.push({
      key: "firings-narrowed",
      tone: "warning",
      text: t("siem.detections.firingsNarrowed", {
        from: securityTime(summary24h.effectiveStartMs.value),
      }),
      dataTest: "security-detections-firings-narrowed",
    });
  }
  return out;
});

function loadFirings() {
  const end = Date.now();
  const alertIds = siemRows.value.map(({ alert }) => String(alert.id ?? "")).filter(Boolean);
  return summary24h.load(orgId.value, end - 86_400_000, end, {
    alertIds,
    bucketMs: FIRINGS_BUCKET_MS,
  });
}

async function refresh() {
  // Firings are read for the listed detections, so the rule list has to be known first.
  await loadRules(orgId.value);
  await loadFirings();
}

const search = ref("");
const severity = ref<string | null>(null);
type Facet = "fired" | DetectionState;
const facets = ref<Facet[]>([]);

interface Row {
  id: string;
  name: string;
  /** The Sigma rule's own title; the alert name is a sanitised copy of it. */
  title: string;
  tone: SeverityTone;
  stream: string;
  techniques: string[];
  enabled: boolean;
  state: DetectionState;
  fired: boolean;
  firings: number;
  lastFiredUs: number | null;
  lastRunUs: number | null;
  lastOutcome: string;
  schedule: string;
  isSiem: boolean;
  /** Verdicts on its cases closed in the FP window; absent when none closed. */
  verdicts: DetectionVerdicts | null;
  entry: DetectionRow;
}

/** "Whole detection · 7 days": the row's grouping, in the Case grouping tab's words, and its span. */
function caseGroupingText(row: Row): string {
  if (!row.isSiem) return "";
  const options = caseOptionsOf(row.entry.alert.context_attributes);
  const span = spanField(options.span_minutes);
  return t("siem.detections.caseGrouping.summary", {
    mode: t(`siem.detections.caseGrouping.${options.grouping ?? "default"}`),
    span: t(`siem.detections.caseGrouping.spanShort.${span.unit}`, { n: span.value }, span.value),
  });
}

function scheduleOf(alert: Record<string, any>): string {
  const tc = alert.trigger_condition;
  if (!tc?.frequency || !tc?.period) return "—";
  return t("siem.detections.scheduleValue", { every: tc.frequency, over: tc.period });
}

// A month, so most detections have the five verdicts their rate needs.
const FP_WINDOW: StatsWindow = "30d";
const verdictStats = useQuery(() => ({
  ...caseStatsQuery(orgId.value, FP_WINDOW, true),
  enabled: !!orgId.value && canEnter.value,
}));
const percent = computed(
  () => new Intl.NumberFormat(uiIntlLocale(), { style: "percent", maximumFractionDigits: 0 }),
);
// Only the button re-reads the verdicts: mount and org changes already start the query.
function refreshAll() {
  void verdictStats.refetch();
  void refresh();
}

const scoped = computed<Row[]>(() =>
  siemRows.value.map((entry) => {
    const alert = entry.alert;
    const name = String(alert.name ?? "");
    const fired = alert.id ? firings.value.get(String(alert.id)) : undefined;
    return {
      id: String(alert.id ?? alert.name),
      name,
      title: entry.meta.title || name,
      tone: entry.meta.isSiem ? toneOfSigmaLevel(entry.meta.level) : "unknown",
      stream: String(alert.stream_name ?? ""),
      techniques: entry.meta.techniques,
      enabled: !!alert.enabled,
      state: detectionState(alert),
      fired: !!fired?.firings,
      firings: fired?.firings ?? 0,
      lastFiredUs: fired?.lastFiringMs ? fired.lastFiringMs * 1000 : null,
      lastRunUs: toMicros(alert.last_outcome_at ?? alert.last_triggered_at),
      lastOutcome: String(alert.last_outcome ?? ""),
      schedule: scheduleOf(alert),
      isSiem: entry.meta.isSiem,
      verdicts: (alert.id && verdictStats.data.value?.by_detection?.[String(alert.id)]) || null,
      entry,
    };
  }),
);

const counts = computed(() => ({
  fired: scoped.value.filter((r) => r.fired).length,
  erroring: scoped.value.filter((r) => r.state === "erroring").length,
  notifyFailing: scoped.value.filter((r) => r.state === "notifyFailing").length,
  enabled: scoped.value.filter((r) => r.state === "enabled").length,
  disabled: scoped.value.filter((r) => r.state === "disabled").length,
}));

const filtered = computed(() => {
  const needle = search.value.trim().toLowerCase();
  return scoped.value.filter((r) => {
    const inFacet = (row: Row, key: Facet) => (key === "fired" ? row.fired : row.state === key);
    if (!matchesAnyKey(facets.value, r, inFacet)) return false;
    if (severity.value && r.tone !== severity.value) return false;
    if (!needle) return true;
    return (
      r.name.toLowerCase().includes(needle) ||
      r.title.toLowerCase().includes(needle) ||
      r.stream.toLowerCase().includes(needle) ||
      r.techniques.some((tech) => tech.toLowerCase().includes(needle))
    );
  });
});

const filtersActive = computed(() => !!search.value || !!severity.value || facets.value.length > 0);
function clearFilters() {
  search.value = "";
  severity.value = null;
  facets.value = [];
}

const stats = computed<StatItem[]>(() => [
  {
    key: "fired",
    label: t("siem.detections.stat.fired"),
    value:
      firingsError.value || (firingsLoading.value && !firings.value.size)
        ? "—"
        : counts.value.fired,
    icon: "local-fire-department",
    tone: "orange",
    max: scoped.value.length || undefined,
    dataTest: "security-detections-stat-fired",
  },
  {
    key: "erroring",
    label: t("siem.detections.stat.erroring"),
    value: counts.value.erroring,
    icon: "error-outline",
    tone: "error",
    max: scoped.value.length || undefined,
    dataTest: "security-detections-stat-erroring",
  },
  {
    key: "notifyFailing",
    label: t("siem.detections.stat.notifyFailing"),
    value: counts.value.notifyFailing,
    icon: "warning-amber",
    tone: "warning",
    max: scoped.value.length || undefined,
    dataTest: "security-detections-stat-notify-failing",
  },
  {
    key: "enabled",
    label: t("siem.detections.stat.enabled"),
    value: counts.value.enabled,
    icon: "verified-user",
    tone: "success",
    max: scoped.value.length || undefined,
    dataTest: "security-detections-stat-enabled",
  },
  {
    key: "disabled",
    label: t("siem.detections.stat.disabled"),
    value: counts.value.disabled,
    icon: "pause-circle-filled",
    tone: "neutral",
    max: scoped.value.length || undefined,
    dataTest: "security-detections-stat-disabled",
  },
  {
    key: "all",
    label: t("siem.detections.stat.all"),
    value: scoped.value.length,
    icon: "shield-alert-outline",
    tone: "primary",
    dataTest: "security-detections-stat-all",
  },
]);

const severityOptions = computed(() =>
  SEVERITY_TONES.map((tone) => ({ label: t(toneLabelKey(tone)), value: tone })),
);

const columns = computed<OTableColumnDef<Row>[]>(() => [
  { id: "severity", header: t("siem.common.severity"), accessorKey: "tone", size: 110 },
  {
    id: "title",
    header: t("siem.detections.column.name"),
    accessorKey: "title",
    meta: { isName: true },
    sortable: true,
  },
  {
    id: "stream",
    header: t("siem.detections.column.stream"),
    accessorKey: "stream",
    size: 170,
    hideable: true,
    sortable: true,
  },
  {
    id: "techniques",
    header: t("siem.common.mitre"),
    accessorKey: "techniques",
    size: 180,
    hideable: true,
  },
  {
    id: "schedule",
    header: t("siem.detections.column.schedule"),
    accessorKey: "schedule",
    size: 150,
    hideable: true,
  },
  {
    id: "caseGrouping",
    header: t("siem.detections.caseGrouping.column"),
    accessorFn: (r) => caseGroupingText(r),
    size: 190,
    hideable: true,
    meta: { headerTooltip: t("siem.detections.caseGrouping.columnHint") },
  },
  {
    id: "firings",
    header: t("siem.detections.column.fired24h"),
    accessorKey: "firings",
    size: 150,
    sortable: true,
  },
  {
    id: "fpRate",
    header: t("siem.detections.column.fpRate"),
    accessorFn: (r) => fpRateSortValue(r.verdicts),
    size: 150,
    hideable: true,
    sortable: true,
    meta: {
      align: "right",
      headerTooltip: t("siem.detections.fpRate.hint", { min: MIN_FP_SAMPLE }),
    },
  },
  {
    id: "lastRun",
    header: t("siem.detections.column.lastRun"),
    accessorKey: "lastRunUs",
    size: 150,
    hideable: true,
    sortable: true,
  },
  { id: "enabled", header: t("siem.detections.column.enabled"), accessorKey: "enabled", size: 90 },
]);
const columnVisibility = { schedule: false };

// The open record wins over state tints, so the row beside the drawer is findable.
const rowClass = (row: Row) =>
  row.id === selectedId.value
    ? "!bg-table-row-selected-bg"
    : row.state === "erroring"
      ? "!bg-status-error-bg"
      : row.state === "notifyFailing"
        ? "!bg-status-warning-bg"
        : row.state === "disabled"
          ? "!bg-surface-panel"
          : "";

const toggling = ref<string | null>(null);

/** Waits for the server before flipping the row so the UI never shows "enabled" over a rule that is off. */
async function toggleRule(row: Row) {
  if (!canAuthor.value) return;
  const alert = row.entry.alert;
  if (!alert.id) {
    toast({ variant: "error", message: t("siem.detections.noId", { name: alert.name }) });
    return;
  }
  const next = !alert.enabled;
  toggling.value = row.id;
  try {
    // `folder` is required by the API when RBAC is on (EnableAlertQuery).
    await alertsService.toggle_state_by_alert_id(orgId.value, alert.id, next, alert.folder_id);
    patchRule(alert.id, { enabled: next });
    toast({
      variant: "success",
      message: next
        ? t("siem.detections.enabledToast", { name: alert.name })
        : t("siem.detections.disabledToast", { name: alert.name }),
    });
  } catch (e: any) {
    toast({
      variant: "error",
      message: e?.response?.data?.message ?? t("siem.detections.toggleFailed"),
    });
  } finally {
    toggling.value = null;
  }
}

async function deleteRule(row: Row) {
  const alert = row.entry.alert;
  if (!alert.id || !canAdmin.value) return;
  const ok = await confirmAutoResolveDelete(
    [{ alertId: String(alert.id), title: row.title }],
    (warning) =>
      confirm({
        title: t("siem.detections.deleteTitle"),
        message: t("siem.detections.deleteMessage", { name: alert.name }),
        confirmLabel: t("siem.detections.delete"),
        warning,
      }),
  );
  if (!ok) return;
  try {
    await alertsService.delete_by_alert_id(orgId.value, alert.id, alert.folder_id);
    removeRule(alert.id);
    closeDrawer();
    toast({ variant: "success", message: t("siem.detections.deleted", { name: alert.name }) });
  } catch (e: any) {
    toast({
      variant: "error",
      message: e?.response?.data?.message ?? t("siem.detections.deleteFailed"),
    });
  }
}

// ── Bulk: enable, disable and delete what the table has selected ─────────────
const selectedIds = ref<string[]>([]);
const bulkBusy = ref(false);
const selectedRows = computed(() => filtered.value.filter((r) => selectedIds.value.includes(r.id)));
// Rows the table stops showing leave the selection, so a bulk action never reaches them.
usePruneSelection(
  selectedIds,
  () => (error.value ? [] : filtered.value.map((r) => r.id)),
  () => !loading.value && !firingsLoading.value,
);

/** The bulk alert routes take one folder each, so the selection is sent per folder. */
function byFolder(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const folder = String(row.entry.alert.folder_id ?? "default");
    groups.set(folder, [...(groups.get(folder) ?? []), row]);
  }
  return groups;
}

async function runBulk(
  rows: Row[],
  call: (ids: string[], names: string[], folder: string) => Promise<{ data?: any }>,
): Promise<{ done: string[]; failed: number }> {
  const done: string[] = [];
  let failed = 0;
  for (const [folder, group] of byFolder(rows)) {
    const ids = group.map((r) => String(r.entry.alert.id));
    try {
      const res = await call(
        ids,
        group.map((r) => r.name),
        folder,
      );
      const ok: string[] = (res.data?.successful ?? ids).map(String);
      done.push(...ok);
      failed += ids.length - ok.length;
    } catch (error: any) {
      // A 503 mid-batch still lists the alerts it deleted.
      const partial = error?.response?.data?.successful;
      const ok: string[] = Array.isArray(partial) ? partial.map(String) : [];
      done.push(...ok);
      failed += ids.length - ok.length;
    }
  }
  return { done, failed };
}

async function bulkToggle(enable: boolean) {
  if (!canAuthor.value) return;
  const rows = selectedRows.value.filter((r) => r.enabled !== enable && r.entry.alert.id);
  if (!rows.length) return;
  bulkBusy.value = true;
  try {
    const { done, failed } = await runBulk(rows, (ids, names, folder) =>
      alertsService.bulkToggleState(orgId.value, enable, { ids, names }, folder),
    );
    for (const id of done) patchRule(id, { enabled: enable });
    toast({
      variant: failed ? "warning" : "success",
      message: t(
        enable ? "siem.detections.bulk.enabled" : "siem.detections.bulk.disabled",
        { n: done.length, failed },
        done.length,
      ),
    });
    selectedIds.value = [];
  } finally {
    bulkBusy.value = false;
  }
}

async function bulkDelete() {
  const rows = selectedRows.value.filter((r) => r.entry.alert.id);
  if (!canAdmin.value || !rows.length) return;
  // The lookup and confirm can outlast a filter edit; a changed selection deletes nothing.
  const stillSelected = () => rows.every((r) => selectedRows.value.some((s) => s.id === r.id));
  const ok = await confirmAutoResolveDelete(
    rows.map((r) => ({ alertId: String(r.entry.alert.id), title: r.title })),
    async (warning) => {
      if (!stillSelected()) return false;
      return confirm({
        title: t("siem.detections.bulk.deleteTitle", { n: rows.length }, rows.length),
        message: t("siem.detections.bulk.deleteMessage", { n: rows.length }, rows.length),
        confirmLabel: t("siem.detections.delete"),
        warning,
      });
    },
  );
  if (!ok) return;
  if (!stillSelected()) return;
  bulkBusy.value = true;
  try {
    const { done, failed } = await runBulk(rows, (ids, _names, folder) =>
      alertsService.bulkDelete(orgId.value, { ids }, folder),
    );
    for (const id of done) removeRule(id);
    if (selectedId.value && done.includes(selectedId.value)) closeDrawer();
    toast({
      variant: failed ? "warning" : "success",
      message: t("siem.detections.bulk.deleted", { n: done.length, failed }, done.length),
    });
    selectedIds.value = [];
  } finally {
    bulkBusy.value = false;
  }
}

const selectedId = ref<string | null>(null);
const drawerTab = ref("overview");
const selected = computed(() => scoped.value.find((r) => r.id === selectedId.value) ?? null);
// Drawer position is resynced on open, step, sort and data changes: table sort state is not reactive.
const tableRef = ref<{ table: NavTable<Row> } | null>(null);
const selectedIndex = ref<number | null>(null);
function syncIndex() {
  const rows = displayOrder(tableRef.value?.table, filtered.value);
  selectedIndex.value = positionOf(rows, (r) => r.id === selectedId.value);
}
watch([filtered, selectedId], () => void nextTick(syncIndex));

function openDrawer(row: Row) {
  if (!selectedId.value) analytics.track("security_detail_opened", { view: "detections" });
  selectedId.value = row.id;
  router.replace({ query: { ...route.query, detection: row.id } });
}
/** The list's AutoResolve chip opens the drawer on what it counts. */
function openResponse(row: Row) {
  drawerTab.value = "response";
  openDrawer(row);
}
function closeDrawer() {
  selectedId.value = null;
  const { detection: _drop, ...rest } = route.query;
  router.replace({ query: rest });
}
function step(delta: number) {
  const next = stepRow(
    tableRef.value?.table,
    filtered.value,
    (r) => r.id === selectedId.value,
    delta,
  );
  if (next) openDrawer(next.row);
}

const shareUrl = computed(() => {
  if (!selected.value || typeof window === "undefined") return "";
  const url = new URL(window.location.href);
  url.search = "";
  url.searchParams.set("org_identifier", orgId.value);
  url.searchParams.set("detection", selected.value.id);
  return url.toString();
});

// A link to an ordinary alert is ignored rather than widening the page to every alert.
function openFromDetectionParam() {
  const wanted = route.query.detection ? String(route.query.detection) : null;
  if (!wanted || selectedId.value === wanted) return;
  const row = rows.value.find((r) => String(r.alert.id) === wanted);
  if (!row?.meta.isSiem) return;
  selectedId.value = wanted;
}
watch(() => [rows.value, loading.value, route.query.detection] as const, openFromDetectionParam);

// Keep drawer and URL in step: back navigation closes the drawer; a deleted record drops the param.
watch(
  () => route.query.detection,
  (param) => {
    if (!param && selectedId.value) selectedId.value = null;
  },
);
watch(selected, (row) => {
  if (!row && selectedId.value && !loading.value) closeDrawer();
});

const HISTORY_DAYS = 7;
const HISTORY_SIZE = 200;
const history = ref<HistoryRow[]>([]);
const historyTotal = ref(0);
const historyLoading = ref(false);
const historyError = ref("");
let historySeq = 0;

async function loadHistory(alertId: string) {
  const seq = ++historySeq;
  history.value = [];
  historyError.value = "";
  historyLoading.value = true;
  const end = Date.now() * 1000;
  try {
    const res = await alertsService.getHistory(orgId.value, {
      siem: true,
      alert_id: alertId,
      start_time: String(end - HISTORY_DAYS * 86_400_000_000),
      end_time: String(end),
      from: "0",
      size: String(HISTORY_SIZE),
      sort_by: "timestamp",
      sort_order: "desc",
    });
    if (seq !== historySeq) return;
    history.value = res.data?.hits ?? [];
    historyTotal.value = Number(res.data?.total ?? history.value.length);
  } catch (e: any) {
    if (seq !== historySeq) return;
    historyError.value =
      e?.response?.data?.message ?? e?.message ?? t("siem.detections.historyError");
  } finally {
    if (seq === historySeq) historyLoading.value = false;
  }
}

watch(
  () => selected.value?.entry.alert.id,
  (id) => {
    if (!id) return;
    void loadHistory(String(id));
    void loadFullRule(orgId.value, String(id));
  },
);

const historyFirings = computed(() => history.value.filter(isFiring).length);

const drawerTabs = computed<RecordTab[]>(() => [
  { name: "overview", label: t("siem.detections.tab.overview"), icon: "dashboard" },
  {
    name: "history",
    label: t("siem.detections.tab.history"),
    icon: "history",
    count: historyFirings.value || null,
  },
  { name: "sigma", label: t("siem.detections.tab.sigma"), icon: "rule" },
  { name: "sql", label: t("siem.detections.tab.sql"), icon: "code" },
  { name: "exceptions", label: t("siem.detections.tab.exceptions"), icon: "do-not-disturb-on" },
  ...(selected.value?.isSiem
    ? [
        {
          name: "caseGrouping",
          label: t("siem.detections.tab.caseGrouping"),
          icon: "assignment" as const,
        },
      ]
    : []),
  ...(autoResolveShown.value
    ? [{ name: "response", label: t("siem.cases.tab.response"), icon: "auto-fix-high" as const }]
    : []),
]);

// A detection opens cases unless its alert says otherwise; the list row may not carry the flag.
const autoResolveTarget = computed<AlertAutoResolveTarget | null>(() => {
  const alert = selected.value?.entry.alert;
  if (!alert?.id) return null;
  return {
    id: String(alert.id),
    name: String(alert.name ?? ""),
    creates_incident: alert.creates_incident !== false,
    unsupported: !!alert.is_real_time || alert.alert_type === "Composite",
  };
});

const drawerFacts = computed<RecordFact[]>(() => {
  const row = selected.value;
  if (!row) return [];
  // Compact ("35m ago") so a fact fits its tile; the History tab has exact times.
  const when = (us: number | null) => {
    if (!us) return "";
    const mins = Math.max(0, Math.round((Date.now() - us / 1000) / 60_000));
    if (mins < 1) return t("siem.detections.ago.now");
    if (mins < 60) return t("siem.detections.ago.minutes", { n: mins });
    if (mins < 1440) return t("siem.detections.ago.hours", { n: Math.round(mins / 60) });
    return t("siem.detections.ago.days", { n: Math.round(mins / 1440) });
  };
  return [
    { label: t("siem.detections.column.stream"), value: row.stream, mono: true },
    { label: t("siem.detections.column.schedule"), value: row.schedule },
    {
      label: t("siem.detections.column.fired24h"),
      value: row.firings
        ? t(
            "siem.detections.firedTimes",
            { n: row.firings, when: when(row.lastFiredUs) },
            row.firings,
          )
        : t("siem.detections.notFired"),
    },
    {
      label: t("siem.detections.column.lastRun"),
      value: row.lastRunUs
        ? `${t(`siem.detections.outcome.${outcomeKey(row.lastOutcome)}`)} · ${when(row.lastRunUs)}`
        : t("siem.detections.neverRun"),
    },
  ];
});

const detailRows = computed<KeyValueRow[]>(() => {
  const row = selected.value;
  if (!row) return [];
  const alert = row.entry.alert;
  const meta = row.entry.meta;
  const list: KeyValueRow[] = [
    {
      key: "logsource",
      label: t("siem.detections.field.logsource"),
      value: meta.logsource,
      mono: true,
    },
    {
      key: "source_type",
      label: t("siem.detections.field.sourceType"),
      value: meta.sourceType,
      mono: true,
    },
    { key: "sigma_id", label: t("siem.detections.field.sigmaId"), value: meta.sigmaId, mono: true },
    {
      key: "destinations",
      label: t("siem.detections.field.destinations"),
      value: (alert.destinations ?? []).join(", "),
    },
    {
      key: "silence",
      label: t("siem.detections.field.silence"),
      value:
        alert.trigger_condition?.silence != null
          ? t("siem.detections.minutes", alert.trigger_condition.silence)
          : "",
    },
    { key: "owner", label: t("siem.detections.field.owner"), value: String(alert.owner ?? "") },
    {
      key: "last_error",
      label: t("siem.detections.field.lastError"),
      value: String(alert.last_error ?? ""),
    },
  ];
  return list.filter((r) => r.value);
});

const tactics = computed(() =>
  (selected.value?.entry.meta.tactics ?? [])
    .map((x) => normalizeTactic(x))
    .filter((x): x is NonNullable<typeof x> => !!x),
);

/** SIEM detections only: their SQL is always `SELECT … WHERE <predicate>`, so the predicate splices safely. */
function matchPredicate(row: Row): string {
  return row.isSiem ? whereOfDetectionSql(row.entry.alert.query_condition?.sql) : "";
}

/** Opens Events showing everything this rule matches, over its own look-back window. */
function viewMatches(row: Row) {
  const alert = row.entry.alert;
  const where = matchPredicate(row);
  if (!where || !alert.stream_name) return;
  const period = Math.max(1, Number(alert.trigger_condition?.period) || 15);
  const stream = String(alert.stream_name).replace(/"/g, '""');
  router.push({
    path: "/security/events",
    query: {
      org_identifier: orgId.value,
      stream: alert.stream_name,
      sql_mode: "true",
      query:
        b64EncodeUnicode(`SELECT * FROM "${stream}" WHERE ${where} ORDER BY _timestamp DESC`) ?? "",
      period: `${period}m`,
    },
  });
}

const outcomeKey = (status: string): FiringStatus => firingStatus(status);
const outcomeVariant = (status: string): BadgeVariant => STATUS_VARIANT[firingStatus(status)];

/** Every alert name in the org — the create dialog refuses to reuse one. */
const existingNames = computed(() => rows.value.map((r) => String(r.alert.name ?? "")));

const showNew = ref(false);
// `?tuning=allowlists` comes from the bulk-install prompt, so the allowlists open on arrival.
const showTuning = ref(route.query.tuning === "allowlists");
const tuningAdd = ref(false);
const detectionNames = computed<Record<string, string>>(() =>
  Object.fromEntries(
    rows.value
      .filter((r) => r.alert.id)
      .map((r) => [String(r.alert.id), String(r.alert.name ?? r.alert.id)]),
  ),
);
const preset = ref<NewDetectionPreset | null>(null);
const editTarget = ref<DetectionEditTarget | null>(null);

function openNew(p: NewDetectionPreset | null = null) {
  if (!canAuthor.value) return;
  preset.value = p;
  editTarget.value = null;
  showNew.value = true;
}

/** The stored rule is the source of truth, so a detection without one cannot be edited here. */
function editTargetOf(row: Row): DetectionEditTarget | null {
  const alert = row.entry.alert;
  const yaml = row.entry.meta.sigmaYaml;
  if (!row.isSiem || !yaml || !alert.id) return null;
  const tc = alert.trigger_condition ?? {};
  return {
    alertId: String(alert.id),
    name: String(alert.name ?? ""),
    yaml,
    stream: String(alert.stream_name ?? ""),
    sourceType: row.entry.meta.sourceType,
    period: Number(tc.period) || 15,
    frequency: Number(tc.frequency) || 15,
    silence: Number(tc.silence ?? 0),
    destinations: (alert.destinations ?? []).map(String),
  };
}

function openEdit(row: Row) {
  const target = editTargetOf(row);
  if (!canAuthor.value || !target) return;
  preset.value = null;
  editTarget.value = target;
  showNew.value = true;
}

async function onUpdated() {
  await refresh();
  const id = selected.value?.entry.alert.id;
  // The list keeps the drawer's YAML and SQL, which came from the old rule.
  if (id) await loadFullRule(orgId.value, String(id), true);
}

async function onCreated() {
  await refresh();
}

/** Arriving from Events or Content with a rule already chosen. */
function openFromQuery() {
  const { sigma_id: sigmaId, stream, source } = route.query;
  if (!sigmaId) return;
  openNew({
    sigmaId: String(sigmaId),
    stream: stream ? String(stream) : undefined,
    source: source ? String(source) : undefined,
  });
  // Consumed so a reload does not reopen the dialog.
  const { sigma_id: _a, stream: _b, source: _c, ...rest } = route.query;
  void router.replace({ query: rest });
}

onMounted(() => {
  void refresh();
});
// A deep link opens the dialog only once the grant is known, so an author is not refused while it loads.
watch(accessLoaded, (ready) => ready && openFromQuery(), { immediate: true });

// A Command K pick waits for the grant, as a deep link does; a reader gets what the disabled buttons give.
const palettePick = ref<"detection" | "allowlist" | null>(null);
const palette = { routeName: () => route.name };
watchPaletteAdd(
  router,
  () => route.query,
  () => (palettePick.value = "detection"),
  palette,
);
watchPaletteAdd(
  router,
  () => route.query,
  () => (palettePick.value = "allowlist"),
  {
    ...palette,
    action: "addAllowlist",
  },
);
watch(
  [palettePick, accessLoaded],
  ([wanted, ready]) => {
    if (!wanted || !ready) return;
    palettePick.value = null;
    if (wanted === "detection") openNew();
    else if (canAuthor.value) {
      tuningAdd.value = true;
      showTuning.value = true;
    }
  },
  { immediate: true },
);
watch(showTuning, (open) => {
  if (!open) tuningAdd.value = false;
});
watch(orgId, () => void refresh());
</script>

<template>
  <OPageLayout
    :title="t('siem.detections.title')"
    :subtitle="t('siem.detections.subtitle')"
    icon="shield-alert-outline"
    bleed
    title-data-test="security-detections-title"
  >
    <template #actions>
      <OButton
        variant="outline"
        size="sm"
        icon-left="tune"
        data-test="security-detections-tuning"
        @click="showTuning = true"
      >
        {{ t("siem.tuning.open") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm"
        icon-left="add"
        :disabled="!canAuthor"
        data-test="security-detections-new"
        @click="openNew()"
      >
        {{ t("siem.detections.new") }}
        <OTooltip v-if="!canAuthor" :content="t('siem.access.needsAuthor')" />
      </OButton>
    </template>

    <div class="flex min-h-0 flex-1 flex-col">
      <SecurityNotices
        :notices="notices"
        class="mx-page-edge mt-2"
        data-test="security-detections-notices"
      />

      <OTable
        ref="tableRef"
        :data="filtered"
        :columns="columns"
        row-key="id"
        :loading="loading"
        :error="error || null"
        :page-size="50"
        :page-size-options="[50, 100, 250]"
        :show-global-filter="false"
        :column-visibility="columnVisibility"
        :persist-columns="true"
        table-id="security-detections"
        :enable-column-resize="true"
        :row-class="rowClass"
        :selection="canAuthor ? 'multiple' : 'none'"
        v-model:selected-ids="selectedIds"
        :get-row-status-color="(row: Row) => severityRailColor(row.tone)"
        class="min-h-0 flex-1"
        data-test="security-detections-table"
        @row-click="openDrawer"
        @sort-change="() => nextTick(syncIndex)"
      >
        <template #toolbar>
          <div class="contents">
            <div class="w-40 shrink-0 max-md:w-28">
              <OSelect
                :aria-label="t('siem.aria.severityFilter')"
                :model-value="severity"
                :options="severityOptions"
                :placeholder="t('siem.detections.anySeverity')"
                clearable
                data-test="security-detections-severity"
                @update:model-value="(v: unknown) => (severity = v ? String(v) : null)"
              />
            </div>
            <OSearchInput
              v-model="search"
              class="min-w-0 flex-1 md:min-w-48"
              :placeholder="t('siem.detections.search')"
              data-test="security-detections-search"
            />
            <OStatStrip
              compact-values
              :items="stats"
              :loading="loading && !rows.length"
              selectable
              :row="false"
              class="max-md:order-last"
              multiple
              :selected-keys="facets"
              default-key="all"
              data-test="security-detections-stats"
              @update:selected-keys="facets = $event as Facet[]"
            />
          </div>
        </template>

        <template #toolbar-trailing>
          <OButton
            variant="outline"
            size="icon-sm"
            icon-left="refresh"
            :loading="loading"
            data-test="security-detections-refresh"
            @click="refreshAll"
          >
            <OTooltip side="bottom" :content="t('siem.detections.refresh')" />
          </OButton>
        </template>

        <template #selection-actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="play-arrow"
            :loading="bulkBusy"
            data-test="security-detections-bulk-enable"
            @click="bulkToggle(true)"
            >{{ t("siem.detections.enable") }}</OButton
          >
          <OButton
            variant="outline"
            size="sm"
            icon-left="pause"
            :loading="bulkBusy"
            data-test="security-detections-bulk-disable"
            @click="bulkToggle(false)"
            >{{ t("siem.detections.disable") }}</OButton
          >
          <OButton
            v-if="canAdmin"
            variant="outline-destructive"
            size="sm"
            icon-left="delete"
            :loading="bulkBusy"
            data-test="security-detections-bulk-delete"
            @click="bulkDelete"
            >{{ t("siem.detections.delete") }}</OButton
          >
        </template>
        <template #cell-severity="{ row }">
          <OTag
            v-if="row.isSiem"
            type="severity"
            :value="severityTagValue(row.tone)"
            :label="t(toneLabelKey(row.tone))"
            size="xs"
          />
          <OTag v-else variant="default-soft" size="xs">{{ t("siem.detections.notSiem") }}</OTag>
        </template>
        <template #cell-title="{ row }">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="text-text-heading truncate font-medium"
              >{{ row.title }}<OTooltip :content="raw(row.name)"
            /></span>
            <OIcon
              v-if="row.state === 'erroring'"
              name="error-outline"
              size="xs"
              class="text-status-error-text shrink-0"
            >
              <OTooltip
                :content="row.entry.alert.last_error || t('siem.detections.stat.erroring')"
              />
            </OIcon>
            <OIcon
              v-else-if="row.state === 'notifyFailing'"
              name="warning-amber"
              size="xs"
              class="text-status-warning-text shrink-0"
              data-test="security-detections-notify-failing-icon"
            >
              <OTooltip :content="t('siem.detections.notifyFailingHint')" />
            </OIcon>
            <AlertListAutoResolveChip
              v-if="autoResolveShown"
              detection
              :saved="autoResolvesOf(row.entry.alert)"
              data-test="security-detections-autoresolve-chip"
              @open="openResponse(row)"
            />
          </div>
        </template>
        <template #cell-stream="{ row }">
          <span class="truncate font-mono text-xs">{{ row.stream || "—" }}</span>
        </template>
        <template #cell-techniques="{ row }">
          <div class="flex min-w-0 gap-1 overflow-hidden">
            <OTag
              v-for="tech in row.techniques.slice(0, 2)"
              :key="tech"
              variant="purple-soft"
              shape="rounded"
              size="xs"
              >{{ tech }}</OTag
            >
            <span v-if="row.techniques.length > 2" class="text-text-secondary text-xs">
              +{{ row.techniques.length - 2 }}
            </span>
            <span v-if="!row.techniques.length" class="text-text-secondary">—</span>
          </div>
        </template>
        <template #cell-firings="{ row }">
          <div v-if="row.firings" class="flex min-w-0 items-center gap-2">
            <OTag
              variant="orange-soft"
              icon="local-fire-department"
              size="xs"
              class="tabular-nums"
              >{{ formatEventCount(row.firings) }}</OTag
            >
            <OTimeCell :value="row.lastFiredUs" unit="us" class="text-xs" />
          </div>
          <span v-else class="text-text-secondary">{{ firingsLoading ? "…" : "—" }}</span>
        </template>
        <template #cell-fpRate="{ row }">
          <span
            v-if="fpRateOf(row.verdicts) !== null"
            class="tabular-nums"
            :data-test="`security-detections-fp-rate-${row.id}`"
            >{{ percent.format(fpRateOf(row.verdicts) ?? 0)
            }}<OTooltip
              :content="
                t('siem.detections.fpRate.detail', {
                  fp: row.verdicts?.fp ?? 0,
                  total: row.verdicts?.total ?? 0,
                })
              "
          /></span>
          <span
            v-else-if="row.verdicts?.total"
            class="text-text-secondary text-xs"
            :data-test="`security-detections-fp-rate-${row.id}`"
            >{{ t("siem.detections.fpRate.tooFew")
            }}<OTooltip
              :content="
                t(
                  'siem.detections.fpRate.tooFewHint',
                  { n: row.verdicts.total, min: MIN_FP_SAMPLE },
                  row.verdicts.total,
                )
              "
          /></span>
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #cell-lastRun="{ row }">
          <div v-if="row.lastRunUs" class="flex min-w-0 items-center gap-2">
            <OTag :variant="outcomeVariant(row.lastOutcome)" size="xs">{{
              t(`siem.detections.outcome.${outcomeKey(row.lastOutcome)}`)
            }}</OTag>
            <OTimeCell :value="row.lastRunUs" unit="us" class="text-xs" />
          </div>
          <span v-else class="text-text-secondary">{{ t("siem.detections.neverRun") }}</span>
        </template>
        <template #cell-enabled="{ row }">
          <div @click.stop>
            <OSwitch
              :model-value="row.enabled"
              :disabled="!canAuthor || toggling === row.id"
              :data-test="`security-detections-toggle-${row.id}`"
              @update:model-value="toggleRule(row)"
            />
            <OTooltip v-if="!canAuthor" :content="t('siem.access.needsAuthor')" />
          </div>
        </template>

        <template #empty>
          <SecurityAccessLock
            v-if="denials.length"
            :denials="denials"
            data-test="security-detections-access-lock"
          />
          <OEmptyState
            v-else-if="!loading"
            size="block"
            icon="shield-alert-outline"
            :title="t('siem.detections.emptyTitle')"
            :description="t('siem.detections.emptyHint')"
            :action-label="
              filtersActive || !canAuthor ? undefined : t('siem.detections.createFirst')
            "
            action-icon="add"
            :filtered="filtersActive"
            @action="(id?: string) => (id === 'clear-filters' ? clearFilters() : openNew())"
          />
        </template>
      </OTable>
    </div>

    <SecurityRecordDrawer
      v-if="selected"
      :open="!!selected"
      v-model:tab="drawerTab"
      :title="selected.title"
      :eyebrow="t('siem.detections.eyebrow')"
      :subtitle="selected.title !== selected.name ? selected.name : undefined"
      icon="shield-alert-outline"
      :tone="selected.isSiem ? selected.tone : 'neutral'"
      :facts="drawerFacts"
      :tabs="drawerTabs"
      :index="selectedIndex"
      :total="filtered.length"
      :share-url="shareUrl"
      :width="DRAWER_WIDTH"
      data-test="security-detection-drawer"
      @close="closeDrawer"
      @prev="step(-1)"
      @next="step(1)"
    >
      <template #chips>
        <OTag
          v-if="selected.isSiem"
          type="severity"
          :value="severityTagValue(selected.tone)"
          :label="t(toneLabelKey(selected.tone))"
          size="sm"
        />
        <OTag
          :variant="
            selected.state === 'enabled'
              ? 'success-soft'
              : selected.state === 'erroring'
                ? 'error-soft'
                : selected.state === 'notifyFailing'
                  ? 'warning-soft'
                  : 'default-soft'
          "
          :icon="
            selected.state === 'enabled'
              ? 'check-circle'
              : selected.state === 'erroring'
                ? 'error-outline'
                : selected.state === 'notifyFailing'
                  ? 'warning-amber'
                  : 'pause-circle-filled'
          "
          size="sm"
          >{{ t(`siem.detections.state.${selected.state}`) }}</OTag
        >
        <OTag v-if="selected.fired" variant="orange-soft" icon="local-fire-department" size="sm">
          {{ t("siem.detections.firedCount", selected.firings) }}
        </OTag>
        <OTag
          v-if="selected.entry.meta.logsource"
          variant="default-soft"
          size="sm"
          class="font-mono"
        >
          {{ selected.entry.meta.logsource }}
        </OTag>
      </template>

      <template #tab-overview>
        <p
          v-if="selected.entry.alert.description"
          class="text-text-heading text-sm leading-relaxed"
          data-test="security-detection-drawer-description"
        >
          {{ selected.entry.alert.description }}
        </p>
        <OBanner
          v-if="selected.state === 'erroring'"
          variant="error-soft"
          icon="error-outline"
          data-test="security-detection-drawer-error"
        >
          {{ selected.entry.alert.last_error || t("siem.detections.erroringHint") }}
        </OBanner>
        <OBanner
          v-else-if="selected.state === 'notifyFailing'"
          variant="warning"
          icon="warning-amber"
          data-test="security-detection-drawer-notify-failing"
        >
          {{ t("siem.detections.notifyFailingHint") }}
        </OBanner>

        <div v-if="selected.techniques.length || tactics.length" class="flex flex-col gap-2">
          <span class="text-text-secondary text-xs font-semibold tracking-wide uppercase">{{
            t("siem.common.mitre")
          }}</span>
          <div class="flex flex-wrap gap-1.5">
            <OTag v-for="tac in tactics" :key="tac" variant="primary-soft" size="sm">{{
              t(`siem.mitre.tactics.${tac}`)
            }}</OTag>
          </div>
          <div class="flex flex-wrap gap-1">
            <OButton
              v-for="tech in selected.techniques"
              :key="tech"
              as="a"
              :href="techniqueUrl(tech)"
              target="_blank"
              rel="noopener"
              variant="ghost-primary"
              size="xs"
              icon-right="open-in-new"
              :data-test="`security-detection-drawer-technique-${tech}`"
              >{{ tech }}</OButton
            >
          </div>
        </div>

        <SecurityKeyValues
          v-if="detailRows.length"
          :rows="detailRows"
          data-test="security-detection-drawer-details"
        />
      </template>

      <template #tab-history>
        <div v-if="historyLoading" class="flex items-center justify-center gap-2 py-10">
          <OSpinner size="sm" />
          <span class="text-text-secondary text-sm">{{ t("siem.detections.historyLoading") }}</span>
        </div>
        <OEmptyState
          v-else-if="historyError"
          size="inline"
          icon="error-outline"
          :title="t('siem.detections.historyError')"
          :description="raw(historyError)"
        />
        <OEmptyState
          v-else-if="!history.length"
          size="inline"
          icon="history"
          :title="t('siem.detections.historyEmpty')"
          :description="t('siem.detections.historyEmptyHint', { days: HISTORY_DAYS })"
        />
        <template v-else>
          <p class="text-text-secondary text-xs">
            {{
              t(
                "siem.detections.historySummary",
                {
                  firings: historyFirings,
                  runs: formatEventCount(history.length),
                  days: HISTORY_DAYS,
                },
                historyFirings,
              )
            }}
            <template v-if="historyTotal > history.length">
              {{ t("siem.detections.historyCapped", { total: formatEventCount(historyTotal) }) }}
            </template>
          </p>
          <ul
            class="border-border-default rounded-surface overflow-hidden border"
            data-test="security-detection-drawer-history"
          >
            <li
              v-for="(h, i) in history"
              :key="`${h.timestamp}-${i}`"
              class="border-border-subtle flex items-center gap-3 border-b px-3 py-2 text-xs last:border-b-0"
            >
              <OTag :variant="outcomeVariant(h.status)" size="xs" class="shrink-0">
                {{ t(`siem.detections.outcome.${outcomeKey(h.status)}`) }}
              </OTag>
              <span class="text-text-secondary shrink-0 tabular-nums">{{
                securityTime(h.timestamp / 1000)
              }}</span>
              <span class="text-text-secondary min-w-0 flex-1 truncate">
                <template v-if="h.error">{{ h.error }}</template>
                <template v-else-if="h.actual_value != null">
                  {{
                    t("siem.detections.matched", { n: formatEventCount(Number(h.actual_value)) })
                  }}
                </template>
              </span>
              <span
                v-if="h.evaluation_took_in_secs != null"
                class="text-text-secondary shrink-0 tabular-nums"
              >
                {{ t("siem.detections.took", { s: Number(h.evaluation_took_in_secs).toFixed(2) }) }}
              </span>
            </li>
          </ul>
        </template>
      </template>

      <template #tab-sigma>
        <OCodeBlock
          v-if="selected.entry.meta.sigmaYaml"
          :code="selected.entry.meta.sigmaYaml"
          lang="yaml"
          data-test="security-detection-drawer-sigma"
        />
        <OEmptyState
          v-else
          size="inline"
          icon="info-outline"
          :title="t('siem.detections.noSigma')"
          :description="t('siem.detections.noSigmaHint')"
        />
      </template>

      <template #tab-sql>
        <OCodeBlock
          :code="selected.entry.alert.query_condition?.sql || t('siem.detections.noSql')"
          lang="sql"
          data-test="security-detection-drawer-sql"
        />
      </template>

      <template #tab-exceptions>
        <SecurityDetectionExceptions
          v-if="selected.entry.alert.id"
          :org-id="orgId"
          :alert-id="String(selected.entry.alert.id)"
          :stream="selected.stream"
          :can-author="canAuthor"
          :can-admin="canAdmin"
        />
      </template>

      <template #tab-caseGrouping>
        <SecurityDetectionCaseGrouping
          :org-id="orgId"
          :target="editTargetOf(selected)"
          :attributes="selected.entry.alert.context_attributes"
          :can-author="canAuthor"
          @saved="onUpdated"
        />
      </template>

      <template #tab-response>
        <SecurityDetectionAutoResolve
          v-if="autoResolveTarget"
          :alert="autoResolveTarget"
          :can-act="canAuthor"
        />
      </template>

      <template #footer>
        <OButton
          v-if="canAdmin"
          variant="outline-destructive"
          size="sm-action"
          icon-left="delete"
          data-test="security-detection-drawer-delete"
          @click="deleteRule(selected)"
        >
          {{ t("siem.detections.delete") }}
        </OButton>
        <div class="flex-1" />
        <OButton
          v-if="canAuthor"
          variant="outline"
          size="sm-action"
          icon-left="edit"
          :disabled="!editTargetOf(selected)"
          data-test="security-detection-drawer-edit"
          @click="openEdit(selected)"
        >
          {{ t("siem.detections.edit.action") }}
        </OButton>
        <OButton
          variant="outline"
          size="sm-action"
          icon-left="manage-search"
          :disabled="!matchPredicate(selected)"
          data-test="security-detection-drawer-view-matches"
          @click="viewMatches(selected)"
        >
          {{ t("siem.detections.viewMatches") }}
        </OButton>
        <OButton
          v-if="canAuthor"
          variant="primary"
          size="sm-action"
          :icon-left="selected.enabled ? 'pause' : 'play-arrow'"
          :loading="toggling === selected.id"
          data-test="security-detection-drawer-toggle"
          @click="toggleRule(selected)"
        >
          {{ selected.enabled ? t("siem.detections.disable") : t("siem.detections.enable") }}
        </OButton>
      </template>
    </SecurityRecordDrawer>

    <SecurityTuningDrawer
      v-if="showTuning"
      v-model:open="showTuning"
      :add-allowlist="tuningAdd"
      :org-id="orgId"
      :can-author="canAuthor"
      :can-admin="canAdmin"
      :detection-names="detectionNames"
    />

    <!-- Mounted on open so it stacks above the detection drawer it is edited from. -->
    <SecurityNewDetectionDialog
      v-if="showNew"
      v-model:open="showNew"
      :org-id="orgId"
      :preset="preset"
      :edit="editTarget"
      :existing-names="existingNames"
      @created="onCreated"
      @updated="onUpdated"
    />
  </OPageLayout>
</template>
