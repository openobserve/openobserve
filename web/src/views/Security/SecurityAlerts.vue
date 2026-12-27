<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- Triage state lives on the case, not here: a firing is a fact about one evaluation. -->
<script setup lang="ts">
import { securityTime } from "@/utils/security/time";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import SecuritySeverityChart from "@/components/security/SecuritySeverityChart.vue";
import SecurityRecordDrawer, {
  type RecordFact,
  type RecordTab,
} from "@/components/security/SecurityRecordDrawer.vue";
import SecurityKeyValues, { type KeyValueRow } from "@/components/security/SecurityKeyValues.vue";
import SecurityIntelMatchPanel from "@/components/security/SecurityIntelMatchPanel.vue";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import SecurityAccessLock from "@/components/security/SecurityAccessLock.vue";
import { failedRequests, viewDenial, type AccessDenial } from "@/composables/useAccessStore";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useAlertHistoryWindow } from "@/composables/security/useAlertHistoryWindow";
import { useAlertTriage } from "@/composables/security/useAlertTriage";
import { isForbiddenError, useSecurityAccess } from "@/composables/security/useSecurityAccess";
import { useAlertHistorySummary } from "@/composables/security/useAlertHistorySummary";
import { isErrorOutcome, isFiringOutcome } from "@/utils/alerts/runOutcome";
import { runSql } from "@/composables/security/useSecurityStreamPlans";
import { displayOrder, stepRow, type NavTable } from "@/utils/security/recordNav";
import { useSiemDetections, type DetectionRow } from "@/composables/security/useSiemDetections";
import { sigmaMetadata, whereOfDetectionSql } from "@/utils/security/detection";
import { bucketMsFor, bucketize } from "@/utils/security/history";
import {
  summarizeError,
  STATUS_VARIANT,
  evidenceValueField,
  firingKey,
  firingStatus,
  toneOfHistoryLevel,
  valueVsThreshold,
  windowMinutes,
  type FiringRow,
  type FiringStatus,
} from "@/utils/security/firings";
import {
  SEVERITY_TONES,
  TONE_ICON,
  TONE_STAT,
  TONE_TOKEN,
  severityRailColor,
  severityTagValue,
  toneLabelKey,
  toneOfSigmaLevel,
  type SeverityTone,
} from "@/utils/security/severity";
import { normalizeTactic, techniqueUrl } from "@/utils/security/mitre";
import { fetchSourceMatch, sourceTypesQuery } from "@/services/securitySources.queries";
import type { SourceType } from "@/services/securitySources";
import SecurityEvidenceEvent from "@/components/security/SecurityEvidenceEvent.vue";
import AlertAutoResolveDrawer from "@/components/alerts/AlertAutoResolveDrawer.vue";
import { useDetectionAutoResolve } from "@/composables/security/useDetectionAutoResolve";
import { andList } from "@/utils/autoresolve/autoresolveText";
import { detectionEvidenceQuery } from "@/services/securitySigma.queries";
import type { EvidenceGroup } from "@/services/securitySigma";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import config from "@/aws-exports";
import { autoresolveIncidentQuery } from "@/services/autoresolve.queries";
import { isForbidden } from "@/services/autoresolve";
import { normalizeEvents } from "@/utils/security/normalize";
import { b64EncodeUnicode, formatEventCount } from "@/utils/formatters";
import { matchesAnyKey, readFilterKeys } from "@/utils/filterKeys";

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");

const RANGES = [
  { value: "1h", minutes: 60 },
  { value: "6h", minutes: 360 },
  { value: "24h", minutes: 1440 },
  { value: "7d", minutes: 10080 },
  { value: "30d", minutes: 43200 },
] as const;
type RangeKey = (typeof RANGES)[number]["value"];
type Facet = SeverityTone | "error" | "silenced";

const FACETS: Facet[] = ["critical", "high", "medium", "low", "error", "silenced"];
/** Tones each severity facet covers: low also carries info and unknown, so every firing lands in a tile. */
const FACET_TONES: Partial<Record<Facet, SeverityTone[]>> = {
  critical: ["critical"],
  high: ["high"],
  medium: ["medium"],
  low: ["low", "info", "unknown"],
};

const q = route.query as Record<string, string | undefined>;
const range = ref<RangeKey>(
  RANGES.some((r) => r.value === q.period) ? (q.period as RangeKey) : "24h",
);
// A fixed window (µs) from a link does not slide on refresh; picking a range replaces it.
const parsedFrom = Number(q.from);
const parsedTo = Number(q.to);
const customWindow = ref<{ startMs: number; endMs: number } | null>(
  Number.isFinite(parsedFrom) && Number.isFinite(parsedTo) && parsedTo > parsedFrom
    ? { startMs: Math.floor(parsedFrom / 1000), endMs: Math.ceil(parsedTo / 1000) }
    : null,
);
const showEvaluations = ref(q.evals === "1");
const isFacet = (key: string): key is Facet => FACETS.includes(key as Facet);
const facets = ref<Facet[]>(readFilterKeys(q.facet, isFacet));
const search = ref(q.q ?? "");
const selectedKey = ref<string | null>(q.firing ?? null);

function syncUrl() {
  const query: Record<string, string> = { org_identifier: orgId.value };
  if (customWindow.value) {
    query.from = String(customWindow.value.startMs * 1000);
    query.to = String(customWindow.value.endMs * 1000);
  } else {
    query.period = range.value;
  }
  if (showEvaluations.value) query.evals = "1";
  if (facets.value.length) query.facet = facets.value.join(",");
  if (search.value.trim()) query.q = search.value.trim();
  if (selectedKey.value) query.firing = selectedKey.value;
  router.replace({ query });
}
watch([showEvaluations, facets, search, selectedKey], syncUrl);

const windowEndMs = ref(customWindow.value?.endMs ?? Date.now());
const windowMs = computed(() =>
  customWindow.value
    ? customWindow.value.endMs - customWindow.value.startMs
    : RANGES.find((r) => r.value === range.value)!.minutes * 60_000,
);
const windowStartMs = computed(() => windowEndMs.value - windowMs.value);

function onRange(value: unknown) {
  if (!value || (value === range.value && !customWindow.value)) return;
  range.value = value as RangeKey;
  analytics.track("security_time_range_changed", { view: "alerts", range: range.value });
  customWindow.value = null;
  syncUrl();
  void fetchAll();
}

const {
  byName,
  byId,
  siemRows,
  loading: rulesLoading,
  error: rulesError,
  forbidden: rulesForbidden,
  failure: rulesFailure,
  load: loadDetections,
  loadFull: loadFullDetection,
} = useSiemDetections();

const historyWindow = useAlertHistoryWindow();
const summary = useAlertHistorySummary();
const history = computed(() => historyWindow.rows.value as FiringRow[]);
const historyTotal = computed(() => historyWindow.total.value);
const loading = computed(() => historyWindow.loading.value);
const error = computed(() => rulesError.value || historyWindow.error.value || summary.error.value);
// Without the alerts read an empty table would claim there are no detections or firings.
const denials = computed(() =>
  rulesForbidden.value || historyWindow.forbidden.value || summary.forbidden.value
    ? [
        viewDenial(
          "alerts",
          "list",
          failedRequests(rulesFailure.value, historyWindow.failure.value, summary.failure.value),
        ),
      ]
    : [],
);
const lastRunAt = ref<number | null>(null);
const summaryAt = ref<number | null>(null);

// Silenced runs are mostly "normal", so the Silenced facet needs every outcome.
const SIGNAL_OUTCOMES = ["firing", "notify_failed", "error"];
const outcomeFilter = computed(() =>
  showEvaluations.value || facets.value.includes("silenced") ? undefined : SIGNAL_OUTCOMES,
);
const siemIds = computed(() => siemRows.value.map((d) => String(d.alert.id ?? "")).filter(Boolean));

async function fetchRows() {
  if (!orgId.value) return;
  await historyWindow.load(orgId.value, windowStartMs.value, windowEndMs.value, {
    alertIds: siemIds.value,
    outcomes: outcomeFilter.value,
  });
  if (!historyWindow.error.value) lastRunAt.value = Date.now();
}

async function fetchSummary() {
  if (!orgId.value) return;
  await summary.load(orgId.value, windowStartMs.value, windowEndMs.value, {
    alertIds: siemIds.value,
    bucketMs: bucketMsFor(windowMs.value),
  });
  // Stamped on failure too, or the tiles would stay skeletons; a superseded load leaves it to the newer one.
  if (!summary.loading.value) summaryAt.value = Date.now();
}

const inFlight = ref(0);
async function fetchAll() {
  if (!orgId.value) return;
  inFlight.value += 1;
  try {
    windowEndMs.value = customWindow.value?.endMs ?? Date.now();
    // Both fetches filter on detection ids, so they need the list first.
    await loadDetections(orgId.value);
    await Promise.all([fetchRows(), fetchSummary()]);
  } finally {
    inFlight.value -= 1;
  }
}
watch(
  () => outcomeFilter.value?.join(",") ?? "",
  () => void fetchRows(),
);

const capped = computed(() => historyWindow.capped.value);
const cappedFromMs = computed(() => {
  const last = history.value[history.value.length - 1];
  return last ? Math.floor(last.timestamp / 1000) : windowStartMs.value;
});

interface Firing {
  id: string;
  row: FiringRow;
  detection: DetectionRow | null;
  name: string;
  tone: SeverityTone;
  status: FiringStatus;
  techniques: string[];
  timeMs: number;
}

const joined = computed<Firing[]>(() =>
  history.value.map((row) => {
    // An id, when the server sends one, is authoritative: a same-named ordinary alert must not match.
    const detection =
      (row.alert_id ? byId.value.get(row.alert_id) : byName.value.get(row.alert_name)) ?? null;
    return {
      id: firingKey(row),
      row,
      detection,
      name: detection?.meta.title ?? row.alert_name,
      tone: detection ? toneOfSigmaLevel(detection.meta.level) : toneOfHistoryLevel(row.level),
      status: firingStatus(row.status),
      techniques: detection?.meta.techniques ?? [],
      timeMs: Math.floor(row.timestamp / 1000),
    };
  }),
);

const isSignal = (f: Firing) =>
  f.status === "firing" || f.status === "notify_failed" || f.status === "error";

const siemScoped = computed(() => joined.value.filter((f) => f.detection));
// What the facet tiles count over, so the facet itself is not applied.
const base = computed(() =>
  siemScoped.value.filter(
    (f) =>
      showEvaluations.value ||
      isSignal(f) ||
      (facets.value.includes("silenced") && f.row.is_silenced),
  ),
);
const emptyCounts = (): Record<Facet, number> => ({
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  info: 0,
  unknown: 0,
  error: 0,
  silenced: 0,
});
const facetOfTone = (tone: SeverityTone) =>
  (Object.keys(FACET_TONES) as Facet[]).find((k) => FACET_TONES[k]!.includes(tone));

/** Exact firing and error totals for SIEM detections, mapped to a severity through the rule's Sigma level. */
const summaryCounts = computed(() => {
  const c = emptyCounts();
  for (const row of summary.rows.value) {
    const detection = byId.value.get(row.alertId);
    if (!detection) continue;
    if (isFiringOutcome(row.outcome)) {
      const facetKey = facetOfTone(toneOfSigmaLevel(detection.meta.level));
      if (facetKey) c[facetKey] += row.n;
    } else if (isErrorOutcome(row.outcome)) {
      c.error += row.n;
    }
  }
  return c;
});

const counts = computed(() => ({
  ...summaryCounts.value,
  silenced: summary.rows.value.reduce((sum, row) => sum + row.silenced, 0),
}));
const statsLoading = computed(() => summaryAt.value === null);

function matchesFacet(f: Firing, key: Facet): boolean {
  if (key === "error") return f.status === "error";
  if (key === "silenced") return !!f.row.is_silenced;
  const tones = FACET_TONES[key] ?? [];
  return tones.includes(f.tone) && (f.status === "firing" || f.status === "notify_failed");
}

const filtered = computed(() => {
  const needle = search.value.trim().toLowerCase();
  return base.value.filter((f) => {
    if (!matchesAnyKey(facets.value, f, matchesFacet)) return false;
    if (!needle) return true;
    return (
      f.name.toLowerCase().includes(needle) ||
      f.row.alert_name.toLowerCase().includes(needle) ||
      f.techniques.some((tech) => tech.toLowerCase().includes(needle))
    );
  });
});

const FACET_TILES: { key: Facet; icon: StatItem["icon"]; tone: StatItem["tone"] }[] = [
  { key: "critical", icon: TONE_ICON.critical, tone: TONE_STAT.critical },
  { key: "high", icon: TONE_ICON.high, tone: TONE_STAT.high },
  { key: "medium", icon: TONE_ICON.medium, tone: TONE_STAT.medium },
  { key: "low", icon: TONE_ICON.low, tone: TONE_STAT.low },
  { key: "error", icon: "error-outline", tone: "warning" },
  { key: "silenced", icon: "volume-off", tone: "neutral" },
];
const stats = computed<StatItem[]>(() =>
  FACET_TILES.map((tile) => ({
    key: tile.key,
    label:
      tile.key === "error" || tile.key === "silenced" || tile.key === "low"
        ? t(`siem.alerts.stat.${tile.key}`)
        : t("siem.alerts.stat.firings", { severity: t(toneLabelKey(tile.key as SeverityTone)) }),
    value: counts.value[tile.key],
    icon: tile.icon,
    tone: tile.tone,
    dataTest: `security-alerts-stat-${tile.key}`,
  })),
);
// The chart can point at one severity band only.
const chartHighlight = computed(() => {
  const tones = facets.value.filter((key) => key !== "error" && key !== "silenced");
  return facets.value.length === 1 && tones.length === 1 ? tones[0] : null;
});

const chartSeries = computed(() =>
  [...SEVERITY_TONES].reverse().map((tone) => ({
    key: tone,
    label: t(toneLabelKey(tone)),
    token: TONE_TOKEN[tone],
  })),
);
type ChartTone = (typeof SEVERITY_TONES)[number];
const chartBuckets = computed(() => {
  // The server may widen the bucket for long windows, so its width wins.
  const width = summary.bucketMs.value || bucketMsFor(windowMs.value);
  const buckets = bucketize<ChartTone>(
    [],
    windowStartMs.value,
    windowEndMs.value,
    width,
    SEVERITY_TONES,
  );
  const first = buckets[0]?.ts ?? 0;
  for (const row of summary.rows.value) {
    const detection = byId.value.get(row.alertId);
    if (!detection || !isFiringOutcome(row.outcome)) continue;
    const tone = toneOfSigmaLevel(detection.meta.level);
    const bucket = buckets[Math.floor((row.bucketMs - first) / width)];
    if (bucket && tone !== "unknown") bucket.counts[tone] += row.n;
  }
  return buckets;
});
const chartLoading = computed(() => rulesLoading.value || summary.loading.value);

const SEVERITY_RANK: Record<SeverityTone, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
  unknown: 0,
};
const columns = computed<OTableColumnDef<Firing>[]>(() => [
  {
    id: "severity",
    header: t("siem.common.severity"),
    // Ranked, so a sort reads critical → info rather than alphabetically.
    accessorFn: (f) => SEVERITY_RANK[f.tone],
    size: 110,
    sortable: true,
  },
  {
    id: "name",
    header: t("siem.alerts.column.detection"),
    accessorKey: "name",
    sortable: true,
    meta: { isName: true },
  },
  {
    id: "techniques",
    header: t("siem.common.mitre"),
    accessorKey: "techniques",
    size: 170,
    hideable: true,
  },
  {
    id: "status",
    header: t("siem.alerts.column.status"),
    accessorKey: "status",
    size: 130,
    sortable: true,
  },
  {
    id: "value",
    header: t("siem.alerts.column.value"),
    accessorFn: (f) => valueVsThreshold(f.row),
    size: 130,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "window",
    header: t("siem.alerts.column.window"),
    accessorFn: (f) => windowMinutes(f.row),
    size: 100,
    hideable: true,
  },
  {
    id: "timestamp",
    // With every evaluation shown most rows did not fire, so the column is a time.
    header: showEvaluations.value
      ? t("siem.alerts.column.evaluated")
      : t("siem.alerts.column.fired"),
    accessorFn: (f) => f.row.timestamp,
    sortable: true,
    size: 120,
  },
]);

const rowRail = (f: Firing) => severityRailColor(f.tone);
const rowClass = (f: Firing) => (f.id === selectedKey.value ? "!bg-table-row-selected-bg" : "");

const filtersActive = computed(() => facets.value.length > 0 || !!search.value.trim());
function onEmptyAction(id?: string) {
  if (id === "clear-filters") {
    facets.value = [];
    search.value = "";
  }
}

// Pinned, so a refresh that slides it out of the window or past the cap cannot close the drawer.
const pinned = ref<Firing | null>(null);
const selected = computed<Firing | null>(() => {
  // A link or pinned drawer must not surface an ordinary alert.
  const inScope = (f: Firing | null) => !!f && !!f.detection;
  const live = siemScoped.value.find((f) => f.id === selectedKey.value) ?? null;
  if (live) return live;
  const kept = pinned.value && pinned.value.id === selectedKey.value ? pinned.value : null;
  return inScope(kept) ? kept : null;
});
watch(selected, (f) => {
  if (f) pinned.value = f;
});
watch(
  () => selected.value?.detection?.alert.id,
  (id) => {
    if (id) void loadFullDetection(orgId.value, String(id));
  },
);
/** A linked record that is not in the loaded window — said, not silently ignored. */
const selectedMissing = computed(
  () => !!selectedKey.value && !selected.value && !loading.value && lastRunAt.value !== null,
);
const notices = computed<SecurityNotice[]>(() => {
  const out: SecurityNotice[] = [];
  if (error.value) {
    out.push({ key: "error", tone: "error", text: error.value, dataTest: "security-alerts-error" });
  }
  const narrowedFrom = historyWindow.effectiveStartMs.value;
  if (narrowedFrom) {
    out.push({
      key: "narrowed",
      tone: "warning",
      text: t("siem.mitrePage.historyNarrowed", { from: securityTime(narrowedFrom) }),
      dataTest: "security-alerts-narrowed",
    });
  }
  if (capped.value) {
    out.push({
      key: "capped",
      tone: "warning",
      text: t("siem.alerts.cappedRows", {
        n: formatEventCount(history.value.length),
        total: formatEventCount(historyTotal.value),
        from: securityTime(cappedFromMs.value),
      }),
      dataTest: "security-alerts-capped",
    });
  }
  if (summary.partial.value) {
    out.push({
      key: "summary-partial",
      tone: "warning",
      text: t("siem.alerts.summaryPartial"),
      dataTest: "security-alerts-summary-partial",
    });
  }
  const custom = customWindow.value;
  if (custom) {
    out.push({
      key: "custom-window",
      tone: "info",
      text: t("siem.alerts.customWindow", {
        from: securityTime(custom.startMs),
        to: securityTime(custom.endMs),
      }),
      actionLabel: t("siem.alerts.backToRange", { range: t(`siem.alerts.range.${range.value}`) }),
      onAction: () => onRange(range.value),
      dataTest: "security-alerts-custom-window",
    });
  }
  if (selectedMissing.value) {
    out.push({
      key: "missing",
      tone: "warning",
      text: t("siem.alerts.missing"),
      actionLabel: t("siem.alerts.dismiss"),
      onAction: close,
      dataTest: "security-alerts-missing",
    });
  }
  return out;
});
const isFiringStatus = computed(
  () => selected.value?.status === "firing" || selected.value?.status === "notify_failed",
);
// Prev/next follows the table as the analyst sees it: its sort, across pages.
const tableRef = ref<{ table?: NavTable<Firing> } | null>(null);
const sortTick = ref(0);
function sortedRows(): Firing[] {
  void sortTick.value;
  return displayOrder(tableRef.value?.table, filtered.value);
}
const selectedIndex = computed(() => {
  const i = sortedRows().findIndex((f) => f.id === selectedKey.value);
  return i === -1 ? null : i;
});
const sortedTotal = computed(() => sortedRows().length);
const tab = ref("overview");

function open(f: Firing) {
  if (!selectedKey.value) analytics.track("security_detail_opened", { view: "alerts" });
  selectedKey.value = f.id;
}
function close() {
  selectedKey.value = null;
  pinned.value = null;
}
function step(delta: number) {
  const next = stepRow(
    tableRef.value?.table,
    filtered.value,
    (f) => f.id === selectedKey.value,
    delta,
  );
  if (next) selectedKey.value = next.row.id;
}

// A fixed window, not the sliding `period`, so the link still opens this firing tomorrow.
const shareUrl = computed(() => {
  const f = selected.value;
  if (!f || typeof window === "undefined") return "";
  const SLACK_US = 5 * 60_000_000;
  const from = Math.min(f.row.start_time || f.row.timestamp, f.row.timestamp) - SLACK_US;
  const to = f.row.timestamp + SLACK_US;
  const query: Record<string, string> = {
    org_identifier: orgId.value,
    from: String(from),
    to: String(to),
    firing: f.id,
  };
  if (!isSignal(f)) query.evals = "1";
  return new URL(
    router.resolve({ path: route.path, query }).href,
    window.location.origin,
  ).toString();
});

const sigma = computed(() => {
  const yaml = selected.value?.detection?.meta.sigmaYaml;
  return yaml ? sigmaMetadata(yaml) : null;
});

const whereSql = computed(() =>
  whereOfDetectionSql(selected.value?.detection?.alert.query_condition?.sql),
);
const detectionStream = computed(() => selected.value?.detection?.alert.stream_name ?? "");
const evidenceSql = computed(() =>
  whereSql.value && detectionStream.value
    ? `SELECT * FROM "${detectionStream.value.replace(/"/g, '""')}" WHERE ${whereSql.value} ORDER BY _timestamp DESC`
    : "",
);

const facts = computed<RecordFact[]>(() => {
  const f = selected.value;
  if (!f) return [];
  const mins = windowMinutes(f.row);
  return [
    {
      label: isFiringStatus.value
        ? t("siem.alerts.fact.firedAt")
        : t("siem.alerts.fact.evaluatedAt"),
      value: securityTime(f.timeMs),
    },
    { label: t("siem.alerts.fact.value"), value: valueVsThreshold(f.row) || "—", mono: true },
    { label: t("siem.alerts.fact.window"), value: mins ? t("siem.alerts.minutes", mins) : "—" },
    {
      label: t("siem.alerts.fact.evaluation"),
      value:
        f.row.evaluation_took_in_secs == null
          ? "—"
          : t("siem.alerts.seconds", { n: f.row.evaluation_took_in_secs.toFixed(2) }),
    },
  ];
});

const tabs = computed<RecordTab[]>(() => [
  { name: "overview", label: t("siem.alerts.tab.overview"), icon: "dashboard" },
  {
    name: "evidence",
    label: t("siem.alerts.tab.evidence"),
    icon: "manage-search",
    count: evidenceCount.value,
  },
  { name: "detection", label: t("siem.alerts.tab.detection"), icon: "rule" },
  { name: "raw", label: t("siem.alerts.tab.raw"), icon: "data-object" },
]);

const rowFields = computed<KeyValueRow[]>(() => {
  const f = selected.value;
  if (!f) return [];
  const rows: KeyValueRow[] = [
    {
      key: "status",
      label: t("siem.alerts.column.status"),
      value: t(`siem.alerts.status.${f.status}`),
    },
    { key: "evaluated", label: t("siem.alerts.fact.windowRange"), value: windowText(f.row) },
  ];
  if (f.row.group_label)
    rows.push({
      key: "group",
      label: t("siem.alerts.fact.group"),
      value: f.row.group_label,
      mono: true,
    });
  if (f.row.is_silenced)
    rows.push({
      key: "silenced",
      label: t("siem.alerts.stat.silenced"),
      value: t("siem.alerts.yes"),
    });
  // The error itself is the banner above; the full text is on the Raw tab.
  return rows;
});

function windowText(row: FiringRow): string {
  if (!row.start_time || !row.end_time) return "—";
  const fmt = (us: number) => securityTime(us / 1000);
  return `${fmt(row.start_time)} → ${fmt(row.end_time)}`;
}

const detectionFields = computed<KeyValueRow[]>(() => {
  const d = selected.value?.detection;
  if (!d) return [];
  const a = d.alert;
  const rows: KeyValueRow[] = [
    { key: "name", label: t("siem.alerts.rule.name"), value: String(a.name ?? "") },
    {
      key: "enabled",
      label: t("siem.alerts.rule.state"),
      value: a.enabled ? t("siem.alerts.rule.enabled") : t("siem.alerts.rule.disabled"),
    },
    {
      key: "stream",
      label: t("siem.alerts.rule.stream"),
      value: String(a.stream_name ?? "—"),
      mono: true,
    },
    {
      key: "level",
      label: t("siem.common.severity"),
      value: t(toneLabelKey(toneOfSigmaLevel(d.meta.level))),
    },
  ];
  const freq = a.trigger_condition?.frequency;
  if (freq)
    rows.push({
      key: "frequency",
      label: t("siem.alerts.rule.frequency"),
      value: t("siem.alerts.minutes", Number(freq)),
    });
  if (d.meta.logsource)
    rows.push({
      key: "logsource",
      label: t("siem.alerts.rule.logsource"),
      value: d.meta.logsource,
      mono: true,
    });
  if (d.meta.sigmaId)
    rows.push({
      key: "sigma",
      label: t("siem.alerts.rule.sigmaId"),
      value: d.meta.sigmaId,
      mono: true,
    });
  return rows;
});

const tactics = computed(() =>
  (selected.value?.detection?.meta.tactics ?? [])
    .map((x) => normalizeTactic(x))
    .filter((x): x is NonNullable<typeof x> => !!x),
);

type EvidenceEvent = ReturnType<typeof normalizeEvents>[number];
interface ShownGroup {
  key: string;
  label: string;
  range: string;
  events: EvidenceEvent[];
  /** The column a value-count rule counted, so each row says which value it contributed. */
  valueField: string | null;
}
/** What the server stored for a firing, applied only while that firing is still the one shown. */
interface FiredEvidence {
  attribution: I18nText | "";
  shown: { groups: ShownGroup[]; sql: string; count: number } | null;
}
const evidence = ref<ReturnType<typeof normalizeEvents>>([]);
/** Set when the server returned the firing's own groups; each lists only the rows that fired it. */
const evidenceGroups = ref<ShownGroup[]>([]);
const evidenceGroupSql = ref("");
const evidenceCount = ref<number | null>(null);
/** The rule author's credit the server sent with the evidence; DRL 1.1 asks for it beside matches. */
const evidenceAttribution = ref<I18nText | "">("");
const evidenceLoading = ref(false);
const evidenceError = ref("");
const evidenceDenials = ref<AccessDenial[]>([]);
let evidenceSeq = 0;
const queryClient = useQueryClient();
const shownEvidenceSql = computed(() => evidenceGroupSql.value || evidenceSql.value);

/** The detection's own source type maps its rows; a projection of a few columns rarely classifies. */
async function evidenceSource(
  f: NonNullable<typeof selected.value>,
  sample: Record<string, unknown> | undefined,
): Promise<SourceType | null> {
  const id = f.detection?.meta.sourceType;
  if (id) {
    const types = await queryClient.fetchQuery(sourceTypesQuery(orgId.value)).catch(() => []);
    const known = types.find((s) => s.id === id);
    if (known) return known;
  }
  if (!sample) return null;
  const match = await fetchSourceMatch(orgId.value, Object.keys(sample), sample).catch(() => null);
  return match?.classification?.source ?? null;
}

function groupLabel(group: EvidenceGroup): string {
  return Object.entries(group.values ?? {})
    .map(([k, v]) => `${k}=${v ?? "—"}`)
    .join(" · ");
}

/** The firing's stored evidence; `shown` is null when it has none, so the window query runs. */
async function loadFiredGroups(f: NonNullable<typeof selected.value>): Promise<FiredEvidence> {
  const alertId = f.detection?.alert.id;
  if (!alertId || !f.row.timestamp) return { attribution: "", shown: null };
  const evidenceResult = await queryClient
    .fetchQuery(
      detectionEvidenceQuery(orgId.value, String(alertId), {
        firing_time: f.row.timestamp,
        start_time: f.row.start_time,
        end_time: f.row.end_time,
      }),
    )
    .catch(() => null);
  if (!evidenceResult) return { attribution: "", shown: null };
  // The credit names the rule's author, so it stands beside fallback rows as much as stored ones.
  const credit = evidenceResult.attribution;
  const attribution = !credit?.author
    ? ""
    : credit.license
      ? t("siem.content.version.attributionLicensed", {
          author: credit.author,
          license: credit.license,
        })
      : t("siem.content.version.attribution", { author: credit.author });
  if (evidenceResult.error || !evidenceResult.groups.length) return { attribution, shown: null };
  const first = evidenceResult.groups.find((g) => g.rows.length)?.rows[0];
  const source = await evidenceSource(f, first);
  const fmt = (us: number) => securityTime(us / 1000);
  const groups = evidenceResult.groups.map((g, i) => ({
    key: `${i}`,
    label: groupLabel(g),
    range: `${fmt(g.first_seen)} → ${fmt(g.last_seen)}`,
    events: normalizeEvents(g.rows, source),
    valueField: evidenceValueField(g.sql),
  }));
  const count = evidenceResult.correlation
    ? evidenceResult.groups.reduce((n, g) => n + g.rows.length, 0)
    : evidenceResult.groups.reduce((n, g) => n + (g.event_count || g.rows.length), 0);
  return { attribution, shown: { groups, sql: evidenceResult.groups[0]?.sql ?? "", count } };
}

async function loadEvidence() {
  // Bumped before any early return, so a previous firing's response never lands in this one.
  const mine = ++evidenceSeq;
  const f = selected.value;
  evidence.value = [];
  evidenceGroups.value = [];
  evidenceGroupSql.value = "";
  evidenceCount.value = null;
  evidenceAttribution.value = "";
  evidenceError.value = "";
  evidenceDenials.value = [];
  evidenceLoading.value = false;
  if (!f || !evidenceSql.value || !f.row.start_time || !f.row.end_time) return;
  evidenceLoading.value = true;
  const run = (sql: string, size: number) =>
    runSql(orgId.value, sql, f.row.start_time, f.row.end_time, size);
  try {
    const fired = await loadFiredGroups(f);
    if (mine !== evidenceSeq) return;
    evidenceAttribution.value = fired.attribution;
    if (fired.shown) {
      evidenceGroups.value = fired.shown.groups;
      evidenceGroupSql.value = fired.shown.sql;
      evidenceCount.value = fired.shown.count;
      return;
    }
    // A separate COUNT: the rows query's `total` is capped at its own page size.
    const [rows, count] = await Promise.all([
      run(evidenceSql.value, 10),
      run(
        `SELECT COUNT(*) AS zo_n FROM "${detectionStream.value.replace(/"/g, '""')}" WHERE ${whereSql.value}`,
        1,
      ),
    ]);
    if (mine !== evidenceSeq) return;
    const hits = rows.hits;
    const source = await evidenceSource(f, hits[0]);
    if (mine !== evidenceSeq) return;
    evidence.value = normalizeEvents(hits, source);
    evidenceCount.value = Number(count.hits[0]?.zo_n ?? hits.length);
  } catch (e: any) {
    if (mine !== evidenceSeq) return;
    if (isForbiddenError(e)) {
      evidenceDenials.value = [
        viewDenial("streams", "list", [`POST /api/${orgId.value}/_search_stream`]),
      ];
      return;
    }
    evidenceError.value =
      e?.response?.data?.message ??
      e?.response?.data?.error ??
      e?.message ??
      t("siem.alerts.evidenceError");
  } finally {
    if (mine === evidenceSeq) evidenceLoading.value = false;
  }
}
// The SQL exists only once rules are identified, so a deep link must load when it arrives.
watch(
  () => [selected.value?.id, evidenceSql.value] as const,
  () => void loadEvidence(),
  { immediate: true },
);

const evidenceField = computed(() => evidenceValueField(evidenceSql.value));

/** Opens the Events page on this detection's matches over the firing window. */
function investigate() {
  const f = selected.value;
  if (!f || !evidenceSql.value) return;
  router.push({
    path: "/security/events",
    query: {
      org_identifier: orgId.value,
      stream: detectionStream.value,
      sql_mode: "true",
      query: b64EncodeUnicode(shownEvidenceSql.value) ?? "",
      from: String(f.row.start_time),
      to: String(f.row.end_time),
    },
  });
}

// ── Triage: every action lands on the case the firing belongs to ─────────────
const { canTriage, canAuthor } = useSecurityAccess();
const triageIds = computed(() => [
  ...new Set(
    filtered.value
      .filter((f) => isSignal(f) && f.detection?.alert.id)
      .map((f) => String(f.detection!.alert.id)),
  ),
]);
const triage = useAlertTriage(orgId, triageIds, canTriage);
const selectedCase = computed(() => {
  const id = selected.value?.detection?.alert.id;
  return id ? (triage.caseByAlert.value[String(id)] ?? null) : null;
});
// The firing's case response, read once per opened case; the firing keeps no copy of its own.
const autoresolveOn = computed(
  () => config.isEnterprise == "true" && store.state.zoConfig?.autoresolve_enabled === true,
);
const caseResponse = useQuery(() => ({
  ...autoresolveIncidentQuery(orgId.value, selectedCase.value?.id ?? ""),
  enabled: autoresolveOn.value && !!selectedCase.value,
}));
const caseResponseLive = computed(() =>
  (caseResponse.data.value?.runs ?? []).filter((r) => r.live),
);
const caseResponseWaiting = computed(
  () => caseResponseLive.value.filter((r) => r.state === "waiting_approval").length,
);
/** The chip's registry value and label; a failed read says so instead of showing nothing. */
const caseResponseChip = computed(() => {
  if (caseResponse.isError.value && !isForbidden(caseResponse.error.value)) {
    return { value: "unavailable", label: undefined };
  }
  const waiting = caseResponseWaiting.value;
  if (waiting) {
    return { value: "waiting", label: t("siem.alerts.response.waiting", { n: waiting }, waiting) };
  }
  return caseResponseLive.value.length
    ? { value: "running", label: t("siem.alerts.response.running") }
    : null;
});
// The detection's AutoResolve, from the page's one read of every saved one; not this firing's run.
const {
  shown: autoResolveShown,
  failed: autoResolveFailed,
  reload: reloadAutoResolve,
  savedFor: autoResolvesOf,
  drawer: autoResolveDrawer,
  open: openAutoResolve,
  setOpen: setAutoResolveOpen,
} = useDetectionAutoResolve(canAuthor);
const selectedAutoResolveNames = computed(() =>
  autoResolvesOf(selected.value?.detection?.alert).map((saved) => saved.name),
);
const autoResolveLineShown = computed(
  () => autoResolveShown.value && !!selected.value?.detection?.alert.id,
);
function openCaseResponse() {
  const c = selectedCase.value;
  if (!c) return;
  router.push({
    path: "/security/cases",
    query: { org_identifier: orgId.value, case: c.id, tab: "response" },
  });
}
const canTriageSelected = computed(
  () => canTriage.value && !!selected.value?.detection && isSignal(selected.value),
);
const attachOptions = computed(() =>
  triage.openCases.value
    .filter((c) => c.id !== selectedCase.value?.id)
    .map((c) => ({ label: raw(c.title || c.id), value: c.id })),
);
const triaging = ref(false);
const note = ref("");
const selectedIds = ref<string[]>([]);
const isRowSelectable = (f: Firing) => canTriage.value && !!f.detection && isSignal(f);

function firingOf(f: Firing) {
  return { alert_id: String(f.detection!.alert.id), fired_at: f.row.timestamp };
}

async function runTriage(action: () => Promise<unknown>, done: I18nText) {
  triaging.value = true;
  try {
    await action();
    toast({ variant: "success", message: done });
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.alerts.triage.failed"),
    });
  } finally {
    triaging.value = false;
  }
}

function acknowledgeCase() {
  const c = selectedCase.value;
  if (c) void runTriage(() => triage.acknowledge(c.id), t("siem.alerts.triage.acknowledged"));
}

function addNote() {
  const c = selectedCase.value;
  const f = selected.value;
  const text = note.value.trim();
  if (!c || !f || !text) return;
  void runTriage(async () => {
    await triage.addNote(c.id, f.name, text);
    note.value = "";
  }, t("siem.alerts.triage.noted"));
}

function promoteSelected() {
  const f = selected.value;
  if (f?.detection)
    void runTriage(() => triage.promote([firingOf(f)]), t("siem.alerts.triage.caseOpened"));
}

function attachTo(caseId: unknown) {
  const f = selected.value;
  if (f?.detection && caseId)
    void runTriage(
      () => triage.promote([firingOf(f)], String(caseId)),
      t("siem.alerts.triage.attached"),
    );
}

function promoteChecked() {
  const rows = filtered.value.filter((f) => selectedIds.value.includes(f.id) && isRowSelectable(f));
  if (!rows.length) return;
  void runTriage(async () => {
    await triage.promote(rows.map(firingOf));
    selectedIds.value = [];
  }, t("siem.alerts.triage.caseOpened"));
}

function openCase() {
  const c = selectedCase.value;
  if (!c) return;
  router.push({ path: "/security/cases", query: { org_identifier: orgId.value, case: c.id } });
}

function openDetection() {
  const id = selected.value?.detection?.alert.id;
  router.push({
    path: "/security/detections",
    query: { org_identifier: orgId.value, ...(id ? { detection: String(id) } : {}) },
  });
}

function refresh() {
  void fetchAll();
}
function autoRefresh() {
  if (inFlight.value > 0 || document.visibilityState === "hidden") return;
  refresh();
}
let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void fetchAll();
  timer = setInterval(autoRefresh, 60_000);
  syncUrl();
});
onUnmounted(() => {
  if (timer) clearInterval(timer);
});
</script>

<template>
  <OPageLayout
    :title="t('siem.alerts.title')"
    :subtitle="t('siem.alerts.subtitle')"
    icon="notifications-active"
    bleed
    title-data-test="security-alerts-title"
  >
    <template #actions>
      <OToggleGroup
        :model-value="customWindow ? null : range"
        data-test="security-alerts-range"
        @update:model-value="onRange"
      >
        <OToggleGroupItem
          v-for="r in RANGES"
          :key="r.value"
          :value="r.value"
          size="sm"
          :data-test="`security-alerts-range-${r.value}`"
        >
          {{ t(`siem.alerts.range.${r.value}`) }}
        </OToggleGroupItem>
      </OToggleGroup>
    </template>

    <div class="flex min-h-0 flex-1 flex-col">
      <SecurityNotices
        :notices="notices"
        class="mx-page-edge mt-3 shrink-0"
        data-test="security-alerts-notices"
      />

      <div class="border-border-default px-page-edge shrink-0 border-b py-3">
        <div class="h-28">
          <SecuritySeverityChart
            :buckets="chartBuckets"
            :series="chartSeries"
            :loading="chartLoading"
            :min="windowStartMs"
            :max="windowEndMs"
            :highlight="chartHighlight"
            data-test="security-alerts-chart"
          />
        </div>
      </div>

      <OTable
        ref="tableRef"
        :data="filtered"
        :columns="columns"
        row-key="id"
        :selection="canTriage ? 'multiple' : undefined"
        v-model:selected-ids="selectedIds"
        :is-row-selectable="isRowSelectable"
        :loading="(loading || rulesLoading) && !history.length"
        :page-size="50"
        :page-size-options="[50, 100, 250]"
        :show-global-filter="false"
        :persist-columns="true"
        table-id="security-alerts"
        :column-visibility="{ window: false }"
        :row-class="rowClass"
        :get-row-status-color="rowRail"
        class="min-h-0 flex-1"
        data-test="security-alerts-table"
        @row-click="open"
        @sort-change="sortTick++"
      >
        <template v-if="canTriage" #selection-actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="library-add"
            :loading="triaging"
            data-test="security-alerts-promote-selected"
            @click="promoteChecked"
          >
            {{ t("siem.alerts.triage.createCase") }}
          </OButton>
        </template>
        <template #toolbar>
          <div class="contents">
            <div class="min-w-0 flex-1 max-md:min-w-32 md:min-w-48">
              <OSearchInput
                v-model="search"
                :placeholder="t('siem.alerts.search')"
                size="sm"
                data-test="security-alerts-search"
              />
            </div>
            <OSwitch
              v-model="showEvaluations"
              :label="t('siem.alerts.showEvaluations')"
              size="sm"
              class="max-md:order-1"
              data-test="security-alerts-evaluations"
            />
            <OStatStrip
              compact-values
              :items="stats"
              :loading="statsLoading"
              selectable
              :row="false"
              class="max-md:order-last"
              multiple
              :selected-keys="facets"
              data-test="security-alerts-stats"
              @update:selected-keys="facets = $event as Facet[]"
            />
            <span
              class="text-text-secondary text-xs max-md:order-1"
              data-test="security-alerts-count"
            >
              {{
                t("siem.alerts.count", { n: formatEventCount(filtered.length) }, filtered.length)
              }}
            </span>
          </div>
        </template>
        <template #toolbar-trailing>
          <OButton
            variant="outline"
            size="icon-sm"
            icon-left="refresh"
            :loading="inFlight > 0"
            data-test="security-alerts-refresh"
            @click="refresh"
          >
            <OTooltip side="bottom" :content="t('siem.alerts.refresh')" />
          </OButton>
        </template>

        <template #cell-severity="{ row }">
          <OTag
            type="severity"
            :value="severityTagValue(row.tone)"
            :label="t(toneLabelKey(row.tone))"
            size="xs"
          />
        </template>
        <template #cell-name="{ row }">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="text-text-heading truncate font-medium">{{ row.name }}</span>
            <OIcon
              v-if="row.row.is_silenced"
              name="volume-off"
              size="xs"
              class="text-text-secondary shrink-0"
            >
              <OTooltip :content="t('siem.alerts.stat.silenced')" />
            </OIcon>
            <OTag v-if="!row.detection" variant="default-soft" size="xs">{{
              t("siem.alerts.notSiem")
            }}</OTag>
          </div>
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
        <template #cell-status="{ row }">
          <OTag :variant="STATUS_VARIANT[row.status]" size="xs">{{
            t(`siem.alerts.status.${row.status}`)
          }}</OTag>
        </template>
        <template #cell-value="{ row }">
          <span class="font-mono text-xs tabular-nums">{{ valueVsThreshold(row.row) || "—" }}</span>
        </template>
        <template #cell-window="{ row }">
          <span class="text-text-secondary text-xs">{{
            windowMinutes(row.row) ? t("siem.alerts.minutes", windowMinutes(row.row)!) : "—"
          }}</span>
        </template>
        <template #cell-timestamp="{ row }">
          <OTimeCell :value="row.row.timestamp" unit="us" />
        </template>

        <template #empty>
          <SecurityAccessLock
            v-if="denials.length"
            :denials="denials"
            data-test="security-alerts-access-lock"
          />
          <OEmptyState
            v-else-if="!loading"
            size="block"
            icon="task-alt"
            :title="
              !siemRows.length && !rulesLoading && !rulesError
                ? t('siem.alerts.noDetections')
                : t('siem.alerts.empty')
            "
            :description="
              !siemRows.length && !rulesLoading && !rulesError
                ? t('siem.alerts.noDetectionsHint')
                : t('siem.alerts.emptyHint')
            "
            :filtered="filtersActive"
            @action="onEmptyAction"
          />
        </template>
      </OTable>
    </div>

    <SecurityRecordDrawer
      v-if="selected"
      :open="!!selected"
      v-model:tab="tab"
      :title="selected.name"
      :eyebrow="isFiringStatus ? t('siem.alerts.eyebrow') : t('siem.alerts.eyebrowEvaluation')"
      :subtitle="detectionStream || undefined"
      icon="notifications-active"
      :tone="selected.tone"
      :facts="facts"
      :tabs="tabs"
      :index="selectedIndex"
      :total="sortedTotal"
      :share-url="shareUrl"
      data-test="security-alerts-drawer"
      @close="close"
      @prev="step(-1)"
      @next="step(1)"
    >
      <template #chips>
        <OTag
          type="severity"
          :value="severityTagValue(selected.tone)"
          :label="t(toneLabelKey(selected.tone))"
          size="sm"
        />
        <OTag :variant="STATUS_VARIANT[selected.status]" size="sm">{{
          t(`siem.alerts.status.${selected.status}`)
        }}</OTag>
        <OTag
          v-for="tech in selected.techniques"
          :key="tech"
          variant="purple-soft"
          shape="rounded"
          size="sm"
          >{{ tech }}</OTag
        >
        <OTag v-if="selected.row.is_silenced" variant="default-soft" icon="volume-off" size="sm">
          {{ t("siem.alerts.stat.silenced") }}
        </OTag>
      </template>

      <template #tab-overview>
        <div
          v-if="(autoresolveOn && selectedCase) || autoResolveLineShown"
          class="rounded-surface border-border-default divide-border-subtle flex flex-col divide-y border"
        >
          <div
            v-if="autoresolveOn && selectedCase"
            class="flex min-w-0 items-center gap-2 px-3 py-2"
            data-test="security-alerts-drawer-case-response"
          >
            <OIcon name="folder-open" size="sm" class="text-text-secondary shrink-0" />
            <span class="text-text-secondary shrink-0 text-xs">{{
              t("siem.alerts.response.inCase")
            }}</span>
            <span class="text-text-heading min-w-0 truncate text-sm font-medium">{{
              selectedCase.title || t("alerts.incidents.rcaRun.fromCase.theCase")
            }}</span>
            <OTag
              v-if="caseResponseChip"
              type="caseResponse"
              :value="caseResponseChip.value"
              :label="caseResponseChip.label"
              size="xs"
              class="shrink-0"
              data-test="security-alerts-drawer-case-response-state"
            />
            <OButton
              variant="ghost-primary"
              size="sm"
              icon-right="chevron-right"
              class="ms-auto shrink-0"
              data-test="security-alerts-drawer-case-response-open"
              @click="openCaseResponse"
              >{{ t("siem.alerts.response.open") }}</OButton
            >
          </div>
          <div
            v-if="autoResolveLineShown"
            class="flex min-w-0 items-center gap-2 px-3 py-2"
            data-test="security-alerts-drawer-autoresolve"
          >
            <OIcon name="auto-fix-high" size="sm" class="text-text-secondary shrink-0" />
            <span class="text-text-secondary shrink-0 text-xs">{{
              t("alerts.autoresolve.label")
            }}</span>
            <span
              v-if="autoResolveFailed"
              class="text-status-error-text text-sm"
              data-test="security-alerts-drawer-autoresolve-failed"
              >{{ t("alerts.autoresolve.detection.lineLoadFailed") }}</span
            >
            <span
              v-else-if="selectedAutoResolveNames.length"
              class="text-text-heading min-w-0 truncate text-sm font-medium"
              data-test="security-alerts-drawer-autoresolve-name"
              >{{ andList(selectedAutoResolveNames, t) }}</span
            >
            <span
              v-else
              class="text-text-secondary text-sm"
              data-test="security-alerts-drawer-autoresolve-none"
              >{{ t("common.none") }}</span
            >
            <OButton
              v-if="autoResolveFailed"
              variant="ghost-primary"
              size="sm"
              class="ms-auto shrink-0"
              data-test="security-alerts-drawer-autoresolve-retry"
              @click="reloadAutoResolve"
              >{{ t("common.retry") }}</OButton
            >
            <OButton
              v-else-if="canAuthor"
              variant="ghost-primary"
              size="sm"
              :icon-left="selectedAutoResolveNames.length ? undefined : 'add'"
              class="ms-auto shrink-0"
              data-test="security-alerts-drawer-autoresolve-open"
              @click="selected.detection && openAutoResolve(selected.detection.alert)"
              >{{
                selectedAutoResolveNames.length
                  ? t("alerts.form.change")
                  : t("autoresolve.response.attach")
              }}</OButton
            >
          </div>
        </div>
        <!-- Mounted inside the drawer, so it stacks above the firing it is opened from. -->
        <AlertAutoResolveDrawer
          v-if="autoResolveDrawer"
          :open="autoResolveDrawer.open"
          :alert="autoResolveDrawer.alert"
          :can-act="autoResolveDrawer.canAct"
          @update:open="setAutoResolveOpen"
        />
        <section
          v-if="canTriageSelected && selectedCase"
          class="flex flex-col gap-2"
          data-test="security-alerts-drawer-note"
        >
          <OTextarea
            v-model="note"
            :placeholder="t('siem.alerts.triage.notePlaceholder')"
            :rows="2"
            autogrow
            data-test="security-alerts-drawer-note-text"
          />
          <div class="flex justify-end">
            <OButton
              variant="outline"
              size="sm"
              icon-left="send"
              :loading="triaging"
              :disabled="!note.trim()"
              data-test="security-alerts-drawer-note-post"
              @click="addNote"
            >
              {{ t("siem.alerts.triage.addNote") }}
            </OButton>
          </div>
        </section>
        <OBanner v-if="selected.row.error" variant="error-soft" icon="error-outline" dense>
          {{ summarizeError(selected.row.error) }}
        </OBanner>
        <section v-if="sigma?.description" class="flex flex-col gap-1.5">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.alerts.whatItDetects") }}
          </h3>
          <p class="text-text-heading text-sm leading-relaxed">{{ sigma.description }}</p>
        </section>
        <section class="flex flex-col gap-1.5">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ isFiringStatus ? t("siem.alerts.whyItFired") : t("siem.alerts.evaluation") }}
          </h3>
          <SecurityKeyValues :rows="rowFields" data-test="security-alerts-drawer-why" />
        </section>
        <SecurityIntelMatchPanel :org="orgId" :row="selected.row" />
        <section v-if="selected.techniques.length" class="flex flex-col gap-1.5">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.drawer.attack") }}
          </h3>
          <div class="flex flex-wrap items-center gap-2">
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
              :data-test="`security-alerts-drawer-technique-${tech}`"
              >{{ tech }}</OButton
            >
            <span v-if="tactics.length" class="text-text-secondary text-xs">
              {{ tactics.map((x) => t(`siem.mitre.tactics.${x}`)).join(" · ") }}
            </span>
          </div>
        </section>
        <section v-if="sigma?.falsepositives?.length" class="flex flex-col gap-1.5">
          <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
            {{ t("siem.alerts.falsePositives") }}
          </h3>
          <ul class="text-text-heading flex list-disc flex-col gap-1 ps-5 text-sm">
            <li v-for="fp in sigma.falsepositives" :key="fp">{{ fp }}</li>
          </ul>
        </section>
      </template>

      <template #tab-evidence>
        <OEmptyState
          v-if="!evidenceSql"
          size="inline"
          icon="info-outline"
          :title="t('siem.alerts.noEvidence')"
          :description="t('siem.alerts.noEvidenceHint')"
        />
        <template v-else>
          <div class="flex items-center gap-2">
            <span class="text-text-heading text-sm font-semibold">
              <template v-if="evidenceCount !== null">{{
                t(
                  "siem.alerts.evidenceCount",
                  { n: formatEventCount(evidenceCount) },
                  evidenceCount,
                )
              }}</template>
            </span>
            <OSpinner v-if="evidenceLoading" size="xs" />
            <div class="flex-1" />
            <OButton
              variant="outline"
              size="sm"
              icon-left="manage-search"
              data-test="security-alerts-drawer-investigate-inline"
              @click="investigate"
            >
              {{ t("siem.alerts.investigate") }}
            </OButton>
          </div>
          <SecurityAccessLock
            v-if="evidenceDenials.length"
            :denials="evidenceDenials"
            data-test="security-alerts-evidence-access-lock"
          />
          <OBanner v-else-if="evidenceError" variant="error-soft" icon="error-outline" dense>
            {{ evidenceError }}
          </OBanner>
          <div
            v-if="evidenceGroups.length"
            class="flex flex-col gap-3"
            data-test="security-alerts-drawer-evidence-groups"
          >
            <section
              v-for="group in evidenceGroups"
              :key="group.key"
              class="border-border-default rounded-surface overflow-hidden border"
              data-test="security-alerts-drawer-evidence-group"
            >
              <div
                class="border-border-subtle bg-surface-subtle flex flex-col gap-0.5 border-b px-3 py-2"
              >
                <span v-if="group.label" class="text-text-heading font-mono text-xs">{{
                  group.label
                }}</span>
                <span class="text-text-secondary text-2xs">{{ group.range }}</span>
              </div>
              <SecurityEvidenceEvent
                v-for="(ev, i) in group.events"
                :key="i"
                :event="ev"
                :value-field="group.valueField"
                class="border-border-subtle border-b last:border-b-0"
                data-test="security-alerts-drawer-evidence-event"
              />
              <span
                v-if="!group.events.length"
                class="text-text-secondary block px-3 py-2 text-xs"
                >{{ t("siem.alerts.evidenceAgedOut") }}</span
              >
            </section>
          </div>
          <div
            v-else-if="evidence.length"
            class="border-border-default rounded-surface overflow-hidden border"
            data-test="security-alerts-drawer-evidence"
          >
            <SecurityEvidenceEvent
              v-for="(ev, i) in evidence"
              :key="i"
              :event="ev"
              :value-field="evidenceField"
              class="border-border-subtle border-b last:border-b-0"
              data-test="security-alerts-drawer-evidence-event"
            />
          </div>
          <span
            v-else-if="!evidenceLoading && !evidenceError && !evidenceDenials.length"
            class="text-text-secondary text-xs"
          >
            {{ isFiringStatus ? t("siem.alerts.evidenceAgedOut") : t("siem.alerts.evidenceNone") }}
          </span>
          <span
            v-if="evidenceAttribution && (evidenceGroups.length || evidence.length)"
            class="text-text-secondary text-xs"
            data-test="security-alerts-drawer-evidence-attribution"
            >{{ evidenceAttribution }}</span
          >
          <section class="flex flex-col gap-1.5">
            <h3 class="text-text-secondary text-xs font-semibold tracking-wide uppercase">
              {{ t("siem.alerts.query") }}
            </h3>
            <OCodeBlock
              :code="shownEvidenceSql"
              lang="sql"
              data-test="security-alerts-drawer-sql"
            />
          </section>
        </template>
      </template>

      <template #tab-detection>
        <OEmptyState
          v-if="!selected.detection"
          size="inline"
          icon="info-outline"
          :title="t('siem.alerts.notSiemTitle')"
          :description="t('siem.alerts.notSiemHint')"
        />
        <SecurityKeyValues v-else :rows="detectionFields" data-test="security-alerts-drawer-rule" />
        <OCodeBlock
          v-if="selected.detection?.meta.sigmaYaml"
          :code="selected.detection.meta.sigmaYaml"
          lang="yaml"
          data-test="security-alerts-drawer-sigma"
        />
      </template>

      <template #tab-raw>
        <OCodeBlock
          :code="JSON.stringify(selected.row, null, 2)"
          lang="json"
          data-test="security-alerts-drawer-json"
        />
      </template>

      <template #footer>
        <template v-if="canTriageSelected">
          <div v-if="attachOptions.length" class="w-56">
            <OSelect
              :aria-label="t('siem.aria.addToCase')"
              :model-value="null"
              :options="attachOptions"
              :placeholder="t('siem.alerts.triage.addToCase')"
              :disabled="triaging"
              size="sm"
              data-test="security-alerts-drawer-attach"
              @update:model-value="attachTo"
            />
          </div>
          <OButton
            v-if="selectedCase"
            variant="outline"
            size="sm-action"
            icon-left="folder-open"
            data-test="security-alerts-drawer-open-case"
            @click="openCase"
          >
            {{ t("siem.alerts.triage.openCase") }}
          </OButton>
          <OButton
            v-if="selectedCase?.status === 'open'"
            variant="outline"
            size="sm-action"
            icon-left="visibility"
            :loading="triaging"
            data-test="security-alerts-drawer-acknowledge"
            @click="acknowledgeCase"
          >
            {{ t("siem.alerts.triage.acknowledge") }}
          </OButton>
          <OButton
            v-if="!selectedCase"
            variant="outline"
            size="sm-action"
            icon-left="library-add"
            :loading="triaging"
            data-test="security-alerts-drawer-create-case"
            @click="promoteSelected"
          >
            {{ t("siem.alerts.triage.createCase") }}
          </OButton>
        </template>
        <div class="flex-1" />
        <OButton
          variant="outline"
          size="sm-action"
          icon-left="rule"
          :disabled="!selected.detection"
          data-test="security-alerts-drawer-open-detection"
          @click="openDetection"
        >
          {{ t("siem.alerts.openDetection") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          icon-left="manage-search"
          :disabled="!evidenceSql"
          data-test="security-alerts-drawer-investigate"
          @click="investigate"
        >
          {{ t("siem.alerts.investigate") }}
        </OButton>
      </template>
    </SecurityRecordDrawer>
  </OPageLayout>
</template>
